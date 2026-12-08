// The node's own terminal core: an in-node `hc` Generation 1 wire protocol
// server (`InternalCoreServer`, run by backend.ts's `InternalCore`).
// Serves `<run>/hc.sock` (0600, same-UID peer-checked) in-process on top of
// detached per-PTY native `pty-holder` processes (`<run>/pty/<addr>.sock`) and
// a persistent SQLite WAL database (`<base>/termcore-<hostid>.db`), enabling
// hitless node restarts/upgrades with hot-adoption and ring-buffer replay.
import { existsSync, rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';
import type { Dirs } from '#shared/host/hostdirs.ts';
import { discard, type Logger } from '#shared/lib/log.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import type { AttachParams, Exit, Foreground, Terminal } from '#shared/proto/hc/types.ts';
import { GENERATION, Kind, encodeFrame } from '#shared/proto/hc/wire.ts';
import { defaultShell } from '../shell.ts';
import { inode, listenUnix } from '../sockets.ts';
import { peerCred, socketFd } from '../sys/proc.ts';
import * as wire from './events.ts';
import {
  attachPtyHolder,
  discoverAndAttachHolders,
  execInHolder,
  PTY_ALLOWED_SIGNALS,
  exitRecordPath,
  readExitRecord,
  removeExitRecords,
  spawnPtyHolder,
  stopHoldersAndOrphans,
  type PtyExit,
  type PtyHolderClient,
  type PtySignalName,
} from './holder.ts';
import { TERMINAL_VARS } from '#shared/proto/hc/isolate.ts';
import * as db from './store.ts';
import { VtTracker, processCwd, resolveForeground, sameForeground } from './vt.ts';

const DEFAULT_FG_POLL_MS = 1000;
/** A finished terminal's record is kept this long (a kept one that comes
 * back as a new shell when the core runs again stays until it is removed). */
export const FINISHED_RETENTION_MS = 24 * 60 * 60_000;
const PRUNE_FINISHED_MS = 60 * 60_000;
/** Waits between the tries to attach again to a holder that closed the
 * connection but still listens. */
const REATTACH_WAITS_MS = [0, 500, 2000];
/** Quiet retry interval when the socket is still live (connect succeeded)
 * but HELLO timed out (e.g. a SIGSTOPped holder). */
const REATTACH_LIVE_WAIT_MS = 10_000;
const ALLOWED_SIGNALS_SET: ReadonlySet<string> = new Set(PTY_ALLOWED_SIGNALS);

export interface InternalCoreServerOptions {
  dirs: Dirs;
  session: string;
  ptyHolderBin: string;
  socketPath?: string;
  ptyDir?: string;
  dbPath?: string;
  version?: string;
  logger?: Logger;
  peerCred?: (s: Socket) => { pid: number; uid: number };
  heartbeatMs?: number;
  foregroundPollMs?: number;
  exitGraceMs?: number;
  ringBytes?: number;
  /** Reattach HELLO timeout and live-socket retry waits (tests). */
  reattachTimeoutMs?: number;
  reattachWaitsMs?: readonly number[];
  reattachLiveWaitMs?: number;
  /** The time (tests). */
  now?: () => number;
}

interface ManagedTerminal {
  meta: db.PersistedTerminal;
  autoRm: boolean;
  foreground: Foreground | null;
  killRequested: boolean;
  /** The holder was told to stop: its closing is the terminal's end. */
  stopRequested: boolean;
  holder: PtyHolderClient | null;
  lastSeq: bigint;
  readonly vt: VtTracker;
  readonly rawRing: wire.BoundedRing;
  readonly streams: Set<wire.CreditStream>;
}

const makeManaged = (meta: db.PersistedTerminal, autoRm = false): ManagedTerminal => ({
  meta: { ...meta, argv: meta.argv ? [...meta.argv] : null, labels: { ...meta.labels } },
  autoRm,
  foreground: null,
  killRequested: false,
  stopRequested: false,
  holder: null,
  lastSeq: 0n,
  vt: new VtTracker(meta.cols, meta.rows, { title: meta.title, cwd: meta.cwd }),
  rawRing: new wire.BoundedRing(),
  streams: new Set(),
});

const toPersisted = (t: ManagedTerminal): db.PersistedTerminal => ({
  ...t.meta,
  argv: t.meta.argv ? [...t.meta.argv] : null,
  cwd: t.vt.cwd || t.meta.cwd,
  labels: { ...t.meta.labels },
  title: t.vt.title || t.meta.title,
});

const toRecord = (t: ManagedTerminal): Terminal => {
  const { sock_path: _sock, ...rest } = toPersisted(t);
  const fg = t.foreground ? { ...t.foreground, argv: t.foreground.argv ? [...t.foreground.argv] : null } : null;
  return { ...rest, ...t.vt.statusSnapshot(), foreground: fg, screen: t.vt.screenText() };
};

/** In-node `hc` Generation 1 terminal core backed by native `pty-holder`s and SQLite. */
/** An exit's code and signal as a terminal's record has them: a code only
 * without a signal, a signal only when one ended it. */
function exitFields(exit: PtyExit): { exit_code: number | null; signal: number | null } {
  return { exit_code: exit.signal > 0 ? null : exit.exit_code >= 0 ? exit.exit_code : null, signal: exit.signal > 0 ? exit.signal : null };
}

export class InternalCoreServer {
  readonly socketPath: string;
  readonly ptyDir: string;
  readonly dbPath: string;
  readonly session: string;
  readonly version: string;

  private readonly opts: InternalCoreServerOptions;
  private readonly logger: Logger;
  private readonly readPeerCred: (s: Socket) => { pid: number; uid: number };
  private readonly fgPollMs: number;
  private store: db.TermcoreStore | null = null;
  private coreId = '';
  private server: Server | null = null;
  private sockIno = 0n;
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly clients = new Set<wire.HcClientSession>();
  private readonly bus: wire.EventBus;
  private fgTimer: ReturnType<typeof setInterval> | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private stopping = false;

  constructor(opts: InternalCoreServerOptions) {
    this.opts = opts;
    this.session = opts.session;
    this.socketPath = opts.socketPath ?? join(opts.dirs.run, 'hc.sock');
    this.ptyDir = opts.ptyDir ?? join(opts.dirs.run, 'pty');
    this.dbPath = opts.dbPath ?? db.termcoreDbPath(opts.dirs.base);
    this.version = opts.version ?? `internal-${VERSION}`;
    this.logger = opts.logger ?? discard;
    this.readPeerCred = opts.peerCred ?? ((s) => peerCred(socketFd(s)));
    this.fgPollMs = opts.foregroundPollMs ?? DEFAULT_FG_POLL_MS;
    this.bus = new wire.EventBus({ heartbeatMs: opts.heartbeatMs, snapshot: () => this.allRecords() });
  }

  get running(): boolean {
    return this.started && !this.stopping;
  }
  get id(): string {
    return this.coreId;
  }

  /** Opens SQLite, hot-adopts all live `pty-holder` sockets, and listens on `hc.sock`. */
  async start(): Promise<void> {
    if (this.started) return;
    this.stopping = false;
    await mkdir(this.opts.dirs.run, { recursive: true, mode: 0o700 });
    await mkdir(this.ptyDir, { recursive: true, mode: 0o700 });

    const store = db.TermcoreStore.open(this.dbPath);
    this.store = store;
    this.coreId = store.getCoreId();
    try {
      await this.adoptHolders(store);
      const { server, ino } = await listenUnix(this.socketPath, (c) => this.acceptClient(c));
      this.server = server;
      this.sockIno = ino;
      this.started = true;
      this.syncFgPoller();
      this.pruneFinished();
      this.pruneTimer = setInterval(() => this.pruneFinished(), PRUNE_FINISHED_MS);
      this.pruneTimer.unref?.();
    } catch (e) {
      for (const term of this.terminals.values()) {
        term.holder?.disconnect();
        term.holder = null;
      }
      store.close();
      this.store = null;
      throw e;
    }
  }

  /** Stops the server. With `killTerminals: false` (default), detaches cleanly without
   * killing live PTYs; with `killTerminals: true` (`Op.HC` stop), stops all holders. */
  async stop(opts: { killTerminals?: boolean } = {}): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const killTerminals = opts.killTerminals === true;
    if (this.fgTimer !== undefined) clearInterval(this.fgTimer);
    this.fgTimer = undefined;
    if (this.pruneTimer !== undefined) clearInterval(this.pruneTimer);
    this.pruneTimer = undefined;
    const srv = this.server;
    this.server = null;
    // No new connections; the server's close completes only once the
    // connections it accepted ended, so they are ended first.
    const closed = srv ? new Promise<void>((r) => srv.close(() => r())) : Promise.resolve();

    const stopExit: Exit = { reason: 'server_stop', exit_code: null, signal: null };
    for (const cli of [...this.clients]) {
      for (const st of [...cli.streams.values()]) killTerminals ? st.finishWithExit(stopExit) : st.close();
      for (const sub of [...cli.subs.values()]) sub.close();
      cli.socket.destroy();
    }
    this.clients.clear();
    this.bus.closeAll();
    await closed;
    if (srv) {
      if (this.sockIno !== 0n && inode(this.socketPath) === this.sockIno) rmSync(this.socketPath, { force: true });
      this.sockIno = 0n;
    }

    if (killTerminals) {
      const live: PtyHolderClient[] = [];
      const now = Date.now();
      for (const term of this.terminals.values()) {
        if (term.meta.state !== 'live') continue;
        // Where a kept terminal comes back: read while its program runs.
        if (term.meta.keep) this.followCwd(term);
        if (term.holder) live.push(term.holder);
        term.holder = null;
        Object.assign(term.meta, { state: 'finished', finished_ms: now, reason: 'server_stop' });
        term.foreground = null;
        if (term.meta.keep && !term.autoRm) this.store?.upsertTerminal(toPersisted(term));
        else this.store?.deleteTerminal(term.meta.address);
      }
      await stopHoldersAndOrphans(live, this.ptyDir, this.execDir);
    } else
      for (const term of this.terminals.values()) {
        term.holder?.disconnect();
        term.holder = null;
      }

    this.terminals.clear();
    this.store?.close();
    this.store = null;
    this.started = false;
  }

  private get execDir(): string {
    return join(this.opts.dirs.run, 'pty-exec');
  }

  /** Removes the records of terminals finished longer ago than
   * FINISHED_RETENTION_MS, with what the node keeps of their screens. A kept
   * terminal that gets a new shell when the core runs again stays. */
  pruneFinished(): number {
    const cutoff = (this.opts.now?.() ?? Date.now()) - FINISHED_RETENTION_MS;
    let n = 0;
    for (const term of [...this.terminals.values()]) {
      const m = term.meta;
      if (m.state !== 'finished' || (m.finished_ms ?? 0) > cutoff) continue;
      if (m.keep && (m.reason === 'server_stop' || m.reason === 'holder_lost')) continue;
      const rec = toRecord(term);
      this.terminals.delete(m.address);
      this.store?.deleteTerminal(m.address);
      this.bus.emit({ type: 'removed', terminal: m.address, data: {}, record: rec });
      n++;
    }
    return n;
  }

  private async adoptHolders(store: db.TermcoreStore): Promise<void> {
    const persisted = new Map<string, db.PersistedTerminal>();
    for (const row of store.listTerminals()) {
      store.ensureNextAddressAbove(row.address);
      persisted.set(row.address, row);
    }
    const adopted = new Set<string>();
    for (const { discovered: d, client } of await discoverAndAttachHolders(this.ptyDir, this.logger)) {
      store.ensureNextAddressAbove(d.addr);
      const prev = persisted.get(d.addr);
      if (!prev) {
        this.logger(`termcore: stopping unrecorded holder ${d.addr}`);
        await client.stop().catch((e) => this.logger(`termcore: stop unrecorded ${d.addr}: ${(e as Error).message}`));
        continue;
      }
      const base = { ...prev, sock_path: d.sockPath, state: 'live', cols: d.info.cols, rows: d.info.rows, pid: d.info.pid };
      const term = makeManaged(base, false);
      this.bindHolder(term, client);
      this.terminals.set(d.addr, term);
      adopted.add(d.addr);
      await client.replay(0n).catch((e) => this.logger(`termcore: replay ${d.addr}: ${(e as Error).message}`));

      if (client.info.exited) this.handleHolderExit(term, { exit_code: client.info.exit_code, signal: client.info.signal });
      else {
        term.foreground = resolveForeground(term.meta.pid, term.vt.cwd || term.meta.cwd, term.meta.argv);
        store.upsertTerminal(toPersisted(term));
      }
    }

    const now = Date.now();
    for (const [addr, row] of persisted) {
      if (adopted.has(addr)) continue;
      // A program that ended while no node was there (its holder has gone
      // since) left its exit, tied to it by its pid. One that exited with a
      // code ended as it would have with a node attached, and a kept one
      // gets no new shell; one a signal ended (a shutdown, a logout) is a
      // loss as herdr-core counts it: a kept one comes back below.
      const left = row.state === 'live' && row.sock_path ? await readExitRecord(row.sock_path) : undefined;
      if (left && left.pid === row.pid && !(row.keep && left.signal > 0)) {
        const rec = { ...row, state: 'finished', finished_ms: now, reason: 'exited', ...exitFields(left) };
        store.upsertTerminal(rec);
        this.terminals.set(addr, makeManaged(rec, false));
        continue;
      }
      // A kept terminal whose program ended with the core (stopped, the
      // holder gone, the machine rebooted) gets a new shell at the same
      // address, in its directory, as herdr-core does when it runs again.
      if (row.keep && (row.state === 'live' || row.reason === 'server_stop' || row.reason === 'holder_lost')) {
        const term = await this.respawnKept(row).catch((e) => {
          this.logger(`termcore: new shell for kept ${addr}: ${(e as Error).message}`);
          return null;
        });
        if (term) {
          this.terminals.set(addr, term);
          store.upsertTerminal(toPersisted(term));
          continue;
        }
      }
      const rec = row.state === 'live' ? { ...row, state: 'finished', finished_ms: now, reason: 'holder_lost' } : row;
      if (row.state === 'live') store.upsertTerminal(rec);
      this.terminals.set(addr, makeManaged(rec, false));
    }
    // Every exit left is known now (read above, or heard from a holder
    // adopted): none is kept.
    await removeExitRecords(this.ptyDir);
  }

  /** A new shell for a kept terminal at its address: its name, labels,
   * size and directory (the home when that is gone); no environment of the
   * old program's, which the core never keeps. */
  private async respawnKept(row: db.PersistedTerminal): Promise<ManagedTerminal> {
    const address = row.address;
    const sockPath = join(this.ptyDir, `${address}.sock`);
    const cwd = row.cwd && existsSync(row.cwd) ? row.cwd : this.opts.dirs.home;
    const argv = defaultShell();
    const client = await spawnPtyHolder(this.opts.ptyHolderBin, {
      sockPath,
      argv,
      cols: row.cols,
      rows: row.rows,
      cwd,
      env: { TERM: 'xterm-256color', [TERMINAL_VARS.socket]: this.socketPath, [TERMINAL_VARS.id]: address },
      exitGraceMs: this.opts.exitGraceMs,
      ringBytes: this.opts.ringBytes,
    });
    const term = makeManaged(
      {
        ...row,
        sock_path: sockPath,
        state: 'live',
        argv,
        cwd,
        cols: client.info.cols,
        rows: client.info.rows,
        pid: client.info.pid,
        created_ms: Date.now(),
        finished_ms: null,
        reason: null,
        exit_code: null,
        signal: null,
      },
      false,
    );
    this.bindHolder(term, client);
    term.foreground = resolveForeground(term.meta.pid, cwd, argv);
    return term;
  }

  private bindHolder(term: ManagedTerminal, client: PtyHolderClient): void {
    term.holder = client;
    client.onData((data, seq) => this.handleHolderData(term, data, seq));
    client.onExit((exit) => this.handleHolderExit(term, exit));
    client.onClose(() => {
      if (this.stopping || term.holder !== client || term.meta.state !== 'live') return;
      if (term.stopRequested) return this.finishTerminal(term, { reason: 'killed', exit_code: null, signal: null });
      void this.reattach(term, client);
    });
  }

  /** A holder closed the connection without its program's exit: it drops a
   * client that made no progress (a node whose loop stood still, a machine
   * that slept), and its program runs on. The terminal is lost only when
   * nothing listens on its socket any more; else the node attaches again
   * and continues after the last byte it has. */
  private async reattach(term: ManagedTerminal, closed: PtyHolderClient): Promise<void> {
    const sockPath = term.meta.sock_path ?? closed.sockPath;
    const current = () => !this.stopping && term.holder === closed && term.meta.state === 'live';
    const fastWaits = this.opts.reattachWaitsMs ?? REATTACH_WAITS_MS;
    const liveWait = this.opts.reattachLiveWaitMs ?? REATTACH_LIVE_WAIT_MS;
    const timeoutMs = this.opts.reattachTimeoutMs ?? 3000;
    let why = 'nothing listens';
    let attempt = 0;
    while (current() && !term.killRequested && !term.stopRequested) {
      const wait = attempt < fastWaits.length ? fastWaits[attempt]! : liveWait;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (!current() || term.killRequested || term.stopRequested) return;
      let client: PtyHolderClient;
      try {
        client = await attachPtyHolder(sockPath, { timeoutMs });
      } catch (e) {
        why = (e as Error).message;
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ECONNREFUSED' || code === 'ENOENT') break;
        attempt++;
        // A live socket that accepted connect() but timed out waiting for HELLO
        // (e.g. SIGSTOPped holder) keeps retrying quietly instead of becoming holder_lost.
        if (code !== 'ETIMEDOUT' && attempt >= fastWaits.length) break;
        continue;
      }
      if (!current()) return client.disconnect();
      this.bindHolder(term, client);
      await client.replay(term.lastSeq).catch(() => {});
      return;
    }
    if (!current()) return;
    // A holder that left in its grace while this node could not reach it
    // left its program's exit.
    const left = term.meta.sock_path ? await readExitRecord(term.meta.sock_path) : undefined;
    if (!current()) return;
    if (left && left.pid === term.meta.pid) return this.handleHolderExit(term, left);
    this.logger(`termcore: lost the holder of ${term.meta.address}: ${why}`);
    this.finishTerminal(term, { reason: term.killRequested ? 'killed' : 'holder_lost', exit_code: null, signal: null });
  }

  private handleHolderData(term: ManagedTerminal, raw: Uint8Array, seq: bigint): void {
    if (raw.byteLength === 0 || seq <= term.lastSeq) return;
    let chunk = raw;
    const startSeq = seq - BigInt(raw.byteLength);
    if (startSeq < term.lastSeq) {
      const skip = Number(term.lastSeq - startSeq);
      if (skip >= chunk.byteLength) return;
      chunk = chunk.subarray(skip);
    }
    term.lastSeq = seq;
    term.rawRing.push(chunk);
    const delta = term.vt.feed(chunk);
    for (const st of [...term.streams]) st.sendData(chunk);

    if (delta.titleChanged !== undefined) {
      term.meta.title = delta.titleChanged;
      this.store?.upsertTerminal(toPersisted(term));
      this.bus.emit({ type: 'title', terminal: term.meta.address, data: { title: term.meta.title }, record: toRecord(term) });
    }
    if (delta.cwdChanged !== undefined) {
      term.meta.cwd = delta.cwdChanged;
      this.store?.upsertTerminal(toPersisted(term));
    }
    if (delta.statusChanged !== undefined) {
      this.bus.emit({ type: 'status', terminal: term.meta.address, data: delta.statusChanged, record: toRecord(term) });
    }
  }

  /** Keeps the record's directory the program's own (as herdr-core's
   * record has it), which a kept terminal comes back in; a directory the
   * shell reports (OSC 7) comes first. */
  private followCwd(term: ManagedTerminal): void {
    if (term.vt.cwdReported) return;
    const cwd = processCwd(term.meta.pid);
    if (!cwd || cwd === (term.vt.cwd || term.meta.cwd)) return;
    term.meta.cwd = term.vt.cwd = cwd;
    this.store?.upsertTerminal(toPersisted(term));
  }

  private handleHolderExit(term: ManagedTerminal, exit: PtyExit): void {
    this.finishTerminal(term, { reason: term.killRequested ? 'killed' : 'exited', ...exitFields(exit) });
  }

  private finishTerminal(term: ManagedTerminal, exit: Exit): void {
    if (term.meta.state !== 'live') return;
    const prevHolder = term.holder;
    term.holder = null;
    Object.assign(term.meta, {
      state: 'finished',
      finished_ms: Date.now(),
      reason: exit.reason,
      exit_code: exit.exit_code,
      signal: exit.signal,
    });
    term.foreground = null;
    for (const st of [...term.streams]) st.finishWithExit(exit);
    prevHolder?.disconnect();

    const rec = toRecord(term);
    if (term.autoRm) {
      this.terminals.delete(term.meta.address);
      this.store?.deleteTerminal(term.meta.address);
      this.bus.emit({ type: 'removed', terminal: term.meta.address, data: {}, record: rec });
    } else {
      this.store?.upsertTerminal(toPersisted(term));
      this.bus.emit({
        type: 'finished',
        terminal: term.meta.address,
        data: {
          state: 'finished',
          finished_ms: term.meta.finished_ms,
          reason: exit.reason,
          exit_code: exit.exit_code,
          signal: exit.signal,
        },
        record: rec,
      });
    }
    // The holder left its program's exit for a node that would come back
    // without it (written before it told this one): known, and saved, now.
    if (term.meta.sock_path) void rm(exitRecordPath(term.meta.sock_path), { force: true }).catch(() => {});
    this.syncFgPoller();
  }

  private allRecords(): Terminal[] {
    return [...this.terminals.values()].map(toRecord);
  }

  private resolveTerminal(target: string): ManagedTerminal | null {
    const key = db.stripLocalPrefix(target, this.coreId, this.session);
    if (!key) return null;
    const direct = this.terminals.get(key);
    if (direct) return direct;
    for (const t of this.terminals.values()) if (t.meta.state === 'live' && t.meta.name === key) return t;
    return null;
  }

  private needTerminal(cli: wire.HcClientSession, id: number, target: string): ManagedTerminal | null {
    const term = this.resolveTerminal(target);
    if (!term) cli.fail(id, 'not_found', `no terminal ${JSON.stringify(target)}`);
    return term;
  }

  private syncFgPoller(): void {
    if (this.fgPollMs <= 0 || this.stopping) return;
    const need = this.bus.subscriberCount > 0 && [...this.terminals.values()].some((t) => t.meta.state === 'live');
    if (need && this.fgTimer === undefined) {
      this.fgTimer = setInterval(() => this.pollForegrounds(), this.fgPollMs);
      this.fgTimer.unref?.();
    } else if (!need && this.fgTimer !== undefined) {
      clearInterval(this.fgTimer);
      this.fgTimer = undefined;
    }
  }

  private refreshForeground(term: ManagedTerminal): void {
    if (term.meta.state !== 'live') return;
    const next = resolveForeground(term.meta.pid, term.vt.cwd || term.meta.cwd, term.meta.argv);
    if (!sameForeground(term.foreground, next)) {
      term.foreground = next;
      this.bus.emit({ type: 'foreground', terminal: term.meta.address, data: next, record: toRecord(term) });
    }
  }

  private pollForegrounds(): void {
    for (const term of this.terminals.values()) {
      if (term.meta.state !== 'live') continue;
      this.followCwd(term);
      this.refreshForeground(term);
    }
  }

  private acceptClient(socket: Socket): void {
    socket.on('error', () => {});
    try {
      const cred = this.readPeerCred(socket);
      if (process.getuid && cred.uid !== process.getuid()) {
        this.logger(`termcore: refused connection from uid ${cred.uid}`);
        return void socket.destroy();
      }
    } catch (e) {
      this.logger(`termcore: refused connection (${(e as Error).message})`);
      return void socket.destroy();
    }

    void wire
      .runHcWireSession(socket, {
        hello: (framed) => ({
          generation: GENERATION,
          version: this.version,
          framed,
          core: { id: this.coreId, name: this.session },
          methods: [...wire.SUPPORTED_METHODS],
          features: [...wire.SUPPORTED_FEATURES],
        }),
        onSession: (s) => {
          this.clients.add(s);
          return () => {
            this.clients.delete(s);
            this.syncFgPoller();
          };
        },
        onRpc: (s, payload) => void this.handleRpc(s, payload),
        onChannel: (s, ch, kind, payload) =>
          wire.routeChannelFrame(s, ch, kind, payload, {
            onInput: (addr, data) =>
              void this.terminals
                .get(addr)
                ?.holder?.write(data)
                .catch(() => {}),
            onResize: (st, cols, rows) => {
              const term = this.terminals.get(st.terminalAddr);
              if (term) void this.resizeTerminal(term, cols, rows, st);
            },
          }),
      })
      .catch(() => {});
  }

  private async resizeTerminal(term: ManagedTerminal, cols: number, rows: number, origin?: wire.CreditStream): Promise<void> {
    if (term.meta.state !== 'live' || !term.holder || (term.meta.cols === cols && term.meta.rows === rows)) return;
    term.meta.cols = cols;
    term.meta.rows = rows;
    term.vt.resize(cols, rows);
    await term.holder.resize(cols, rows).catch(() => {});
    this.store?.upsertTerminal(toPersisted(term));
    for (const st of term.streams) if (st !== origin && st.resizeNotifications) st.sendResize(cols, rows);
    this.bus.emit({ type: 'size', terminal: term.meta.address, data: { cols, rows }, record: toRecord(term) });
  }

  private async handleRpc(cli: wire.HcClientSession, payload: Buffer): Promise<void> {
    const parsed = wire.parseRpcRequest(payload);
    if (!parsed) return;
    const { id, method, params: p } = parsed;
    const target = typeof p.terminal === 'string' ? p.terminal : '';

    try {
      if (method === 'terminal.run') return await this.rpcRun(cli, id, p);
      if (method === 'terminal.list') {
        const list = db.filterTerminalList(this.allRecords(), p.state, wire.isStringRecord(p.labels) ? p.labels : null);
        return cli.reply(id, { terminals: list, hidden_finished: 0, machines: [] });
      }
      if (method === 'terminal.get') {
        const term = this.needTerminal(cli, id, target);
        if (!term) return;
        this.refreshForeground(term);
        return cli.reply(id, toRecord(term));
      }
      if (method === 'terminal.read') {
        const term = this.needTerminal(cli, id, target);
        if (!term) return;
        const lines = typeof p.lines === 'number' && Number.isFinite(p.lines) ? Math.max(0, Math.trunc(p.lines)) : 0;
        return cli.reply(id, { text: term.vt.readText(lines), complete: true, how: 'screen' });
      }
      if (method === 'terminal.kill') return await this.rpcKill(cli, id, target, p);
      if (method === 'terminal.rm') return await this.rpcRm(cli, id, target, p);
      if (method === 'terminal.keep') {
        const term = this.needTerminal(cli, id, target);
        if (!term) return;
        term.meta.keep = p.keep === undefined ? true : Boolean(p.keep);
        this.store?.upsertTerminal(toPersisted(term));
        const rec = toRecord(term);
        this.bus.emit({ type: 'keep', terminal: term.meta.address, data: { keep: term.meta.keep }, record: rec });
        return cli.reply(id, rec);
      }
      if (method === 'terminal.label') {
        const term = this.needTerminal(cli, id, target);
        if (!term) return;
        if (p.labels !== undefined && !wire.isStringRecord(p.labels)) return cli.fail(id, 'usage', 'labels must be a string map');
        db.applyLabelPatch(term.meta.labels, p.labels, p.remove);
        this.store?.upsertTerminal(toPersisted(term));
        const rec = toRecord(term);
        this.bus.emit({ type: 'labels', terminal: term.meta.address, data: { labels: { ...term.meta.labels }, record: rec }, record: rec });
        return cli.reply(id, rec);
      }
      if (method === 'terminal.interrupt') {
        const term = this.needTerminal(cli, id, target);
        if (!term) return;
        if (term.meta.state !== 'live' || !term.holder) return cli.fail(id, 'unavailable', 'terminal is not live');
        await term.holder.signal('SIGINT');
        return cli.reply(id, {});
      }
      if (method === 'terminal.attach') return await this.rpcAttach(cli, id, p as unknown as AttachParams);
      if (method === 'events.subscribe') {
        const filter = wire.parseSubscribeParams(p, (t) => this.resolveTerminal(t)?.meta.address ?? t);
        const channel = cli.nextChannel++;
        const { sub, seq, terminals } = this.bus.subscribe(filter, {
          writeData: (chunk) => cli.writeRaw(encodeFrame(channel, Kind.Data, chunk)),
          isOpen: () => !cli.socket.destroyed && cli.socket.writable,
        });
        cli.subs.set(channel, sub);
        this.syncFgPoller();
        return cli.reply(id, { channel, seq, terminals });
      }
      if (method === 'doc.get') {
        if (!this.store) return cli.fail(id, 'unavailable', 'terminal core is stopped');
        const name = typeof p.name === 'string' ? p.name : '';
        return name ? cli.reply(id, this.store.getDoc(name)) : cli.fail(id, 'usage', 'doc name is required');
      }
      if (method === 'doc.set') {
        if (!this.store) return cli.fail(id, 'unavailable', 'terminal core is stopped');
        const name = typeof p.name === 'string' ? p.name : '';
        if (!name || !('value' in p)) return cli.fail(id, 'usage', 'doc name and value are required');
        const res = this.store.setDoc(name, p.value, typeof p.version === 'number' ? p.version : undefined);
        if (!res.ok) return cli.fail(id, 'conflict', `document ${JSON.stringify(name)} version conflict`);
        this.bus.emit({ type: 'doc', terminal: '', docName: name, data: { name, version: res.version } });
        return cli.reply(id, { name, version: res.version });
      }
      if (method === 'templates.list') return cli.reply(id, []);
      if (method === 'machine.exec') {
        if (!Array.isArray(p.argv) || p.argv.length === 0 || !p.argv.every((x): x is string => typeof x === 'string')) {
          return cli.fail(id, 'usage', 'argv is required');
        }
        return cli.reply(
          id,
          await execInHolder(this.opts.ptyHolderBin, p.argv, {
            cwd: this.opts.dirs.home,
            execDir: this.execDir,
            timeoutSec: typeof p.timeout === 'number' ? p.timeout : 10,
          }),
        );
      }
      cli.fail(id, 'unsupported', `unknown method ${JSON.stringify(method)}`, -32601);
    } catch (e) {
      cli.fail(id, 'internal', (e as Error).message);
    }
  }

  private async rpcRun(cli: wire.HcClientSession, id: number, p: Record<string, unknown>): Promise<void> {
    if (!this.store) return cli.fail(id, 'unavailable', 'terminal core is stopped');
    const parsed = wire.parseRunParams(p, this.opts.dirs.home, defaultShell);
    if (!parsed.ok) return cli.fail(id, 'usage', parsed.error);
    const r = parsed.value;
    if (r.name && [...this.terminals.values()].some((t) => t.meta.state === 'live' && t.meta.name === r.name)) {
      return cli.fail(id, 'name_taken', `name ${JSON.stringify(r.name)} is already taken`);
    }

    const address = this.store.nextAddress();
    const sockPath = join(this.ptyDir, `${address}.sock`);
    const provisional = db.newPersistedTerminal(address, {
      name: r.name,
      sock_path: sockPath,
      argv: r.argv,
      cwd: r.cwd,
      cols: r.cols,
      rows: r.rows,
      pid: 0,
      parent: r.parent,
      labels: r.labels,
      keep: r.keep,
    });
    // Record ownership before spawning the holder so a crash between spawn and
    // completion never leaves an unrecorded holder behind.
    this.store.upsertTerminal(provisional);
    let client: PtyHolderClient;
    try {
      client = await spawnPtyHolder(this.opts.ptyHolderBin, {
        sockPath,
        argv: r.argv,
        cols: r.cols,
        rows: r.rows,
        cwd: r.cwd,
        // The core's socket and the terminal, as herdr-core gives its
        // terminals' programs (term-env, the product's command and the chat
        // host find the node's sockets beside the core's by them).
        env: { TERM: 'xterm-256color', ...(r.env ?? {}), [TERMINAL_VARS.socket]: this.socketPath, [TERMINAL_VARS.id]: address },
        exitGraceMs: this.opts.exitGraceMs,
        ringBytes: this.opts.ringBytes,
      });
    } catch (e) {
      try {
        this.store?.deleteTerminal(address);
      } catch {
        // store already closed
      }
      return cli.fail(id, 'spawn_failed', (e as Error).message);
    }
    // The core stopped while the holder started: nothing would own it.
    const store = this.store;
    if (this.stopping || !store) {
      await client.stop().catch(() => {});
      return cli.fail(id, 'unavailable', 'terminal core is stopped');
    }

    const term = makeManaged(
      {
        ...provisional,
        cols: client.info.cols,
        rows: client.info.rows,
        pid: client.info.pid,
      },
      r.autoRm,
    );
    try {
      store.upsertTerminal(toPersisted(term));
    } catch (e) {
      await client.stop().catch(() => {});
      throw e;
    }
    this.bindHolder(term, client);
    this.terminals.set(address, term);
    if (client.info.ring_end_seq > client.info.ring_start_seq) await client.replay(0n).catch(() => {});
    if (term.meta.state === 'live') term.foreground = resolveForeground(term.meta.pid, term.vt.cwd || term.meta.cwd, term.meta.argv);

    const rec = toRecord(term);
    this.bus.emit({ type: 'created', terminal: address, data: rec, record: rec });
    this.syncFgPoller();
    cli.reply(id, rec);
  }

  private async killLiveHolder(term: ManagedTerminal): Promise<void> {
    term.killRequested = true;
    term.stopRequested = true;
    await term.holder?.stop().catch(() => {});
    if (term.meta.state === 'live') this.finishTerminal(term, { reason: 'killed', exit_code: null, signal: null });
  }

  private async rpcKill(cli: wire.HcClientSession, id: number, target: string, p: Record<string, unknown>): Promise<void> {
    const term = this.needTerminal(cli, id, target);
    if (!term || term.meta.state !== 'live' || !term.holder) return term ? cli.reply(id, {}) : undefined;
    const sig = typeof p.signal === 'string' ? p.signal : '';
    if (sig) {
      if (!ALLOWED_SIGNALS_SET.has(sig)) return cli.fail(id, 'usage', `unsupported signal ${JSON.stringify(sig)}`);
      term.killRequested = true;
      await term.holder.signal(sig as PtySignalName).catch(() => {});
      return cli.reply(id, {});
    }
    await this.killLiveHolder(term);
    cli.reply(id, {});
  }

  private async rpcRm(cli: wire.HcClientSession, id: number, target: string, p: Record<string, unknown>): Promise<void> {
    const term = this.needTerminal(cli, id, target);
    if (!term) return;
    if (term.meta.state === 'live') {
      if (p.force !== true) return cli.fail(id, 'conflict', `terminal ${term.meta.address} is still live`);
      await this.killLiveHolder(term);
    }
    const rec = toRecord(term);
    if (this.terminals.delete(term.meta.address)) this.bus.emit({ type: 'removed', terminal: term.meta.address, data: {}, record: rec });
    this.store?.deleteTerminal(term.meta.address);
    cli.reply(id, {});
  }

  private async rpcAttach(cli: wire.HcClientSession, id: number, ap: AttachParams): Promise<void> {
    const term = this.needTerminal(cli, id, typeof ap.terminal === 'string' ? ap.terminal : '');
    if (!term) return;
    if (term.meta.state !== 'live' || !term.holder) return cli.fail(id, 'unavailable', 'terminal is not live');
    const observe = ap.observe === true;
    const resizeNotifications = ap.resize_notifications === true;
    const reqCols = typeof ap.cols === 'number' ? Math.trunc(ap.cols) : 0;
    const reqRows = typeof ap.rows === 'number' ? Math.trunc(ap.rows) : 0;
    if (!observe && reqCols >= 1 && reqCols <= 65535 && reqRows >= 1 && reqRows <= 65535) {
      await this.resizeTerminal(term, reqCols, reqRows);
    }

    const channel = cli.nextChannel++;
    const stream = new wire.CreditStream({
      channel,
      terminalAddr: term.meta.address,
      observe,
      resizeNotifications,
      writeFrame: cli.writeRaw,
      onDetach: () => {
        cli.streams.delete(channel);
        term.streams.delete(stream);
      },
    });
    cli.streams.set(channel, stream);
    term.streams.add(stream);

    cli.reply(id, { channel, terminal: toRecord(term), automatic_input: true, resize_notifications: resizeNotifications });
    if (resizeNotifications) stream.sendResize(term.meta.cols, term.meta.rows);
    if (!ap.resumed) {
      const paint = term.vt.buildInitialPaint(term.rawRing.snapshot(), term.meta.title, ap.history);
      if (paint.length > 0) stream.sendData(paint);
    }
  }
}
