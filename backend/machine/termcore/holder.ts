// TypeScript client and detached spawner for the native per-PTY holder
// (`native/pty-holder/pty-holder`). Speaks the framed binary protocol defined
// in `native/pty-holder/protocol.h` over `<run>/pty/<addr>.sock` (0600,
// same-UID peer-checked) so a node restart or upgrade can hot-reattach to live
// terminals with ring-buffer replay without killing user shells.
import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { constants as osConstants } from 'node:os';
import { posix } from 'node:path';
import { UNIX_PATH_BYTES } from '#shared/host/hostdirs.ts';
import { cleanEnv } from '../env.ts';

export const PTY_HOLDER_PROTO_VERSION = 1;
export const PTY_HOLDER_HEADER_SIZE = 5;
export const PTY_HOLDER_MAX_PAYLOAD = 1024 * 1024;
export const PTY_HOLDER_DEFAULT_RING_BYTES = 2 * 1024 * 1024;
export const PTY_HOLDER_DEFAULT_EXIT_GRACE_MS = 5000;

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_DISCOVER_TIMEOUT_MS = 1000;
const STOP_CLOSE_TIMEOUT_MS = 3000;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export const PtyMsgKind = {
  // Client -> Holder
  Input: 0x01,
  Resize: 0x02,
  Signal: 0x03,
  Replay: 0x04,
  Status: 0x05,
  Stop: 0x06,
  // Holder -> Client
  Hello: 0x81,
  Data: 0x82,
  Exited: 0x83,
  ReplayEnd: 0x84,
} as const;

export const PTY_ALLOWED_SIGNALS = [
  'SIGHUP',
  'SIGINT',
  'SIGQUIT',
  'SIGTERM',
  'SIGKILL',
  'SIGTSTP',
  'SIGCONT',
  'SIGWINCH',
  'SIGUSR1',
  'SIGUSR2',
] as const;

export type PtySignalName = (typeof PTY_ALLOWED_SIGNALS)[number];

/** Snapshot metadata returned in HELLO (on connect and STATUS). */
export interface PtyHolderInfo {
  v: number;
  pid: number;
  pgid: number;
  cols: number;
  rows: number;
  exited: boolean;
  exit_code: number;
  signal: number;
  ring_start_seq: bigint;
  ring_end_seq: bigint;
}

/** Exit status emitted in EXITED when the PTY child terminates. */
export interface PtyExit {
  exit_code: number;
  signal: number;
}

/** Options for spawning a new detached `pty-holder` process. */
export interface SpawnPtyHolderOptions {
  /** Unix domain socket path (`<run>/pty/<addr>.sock`). */
  sockPath: string;
  /** Child command and arguments executed inside the PTY (`argv[0]` required). */
  argv: readonly string[];
  /** Initial terminal columns (default 80). */
  cols?: number;
  /** Initial terminal rows (default 24). */
  rows?: number;
  /** Working directory for the PTY child. */
  cwd?: string;
  /** Environment variables merged onto `cleanEnv()` (or used verbatim when `replaceEnv` is true). */
  env?: Record<string, string>;
  /** When true, pass `env` verbatim instead of merging onto `cleanEnv()`. */
  replaceEnv?: boolean;
  /** Ring buffer size in bytes (clamped by holder to 64 KiB .. 4 MiB, default 2 MiB). */
  ringBytes?: number;
  /** Socket grace period after child exit in ms (default 5000). */
  exitGraceMs?: number;
  /** Startup + initial HELLO timeout in ms (default 5000). */
  timeoutMs?: number;
  /** Optional signal to cancel spawning/connecting. */
  signal?: AbortSignal;
}

/** Options for attaching to an already running `pty-holder` socket. */
export interface AttachPtyHolderOptions {
  /** Connect + initial HELLO timeout in ms (default 5000). */
  timeoutMs?: number;
  /** Optional signal to cancel connecting. */
  signal?: AbortSignal;
}

/** Options for discovering live holders under `<run>/pty/`. */
export interface DiscoverHoldersOptions {
  /** Per-socket probe timeout in ms (default 1000). */
  timeoutMs?: number;
  /** Remove dead/stale `.sock` files that refuse connections (default false). */
  pruneStale?: boolean;
  /** Optional signal to cancel discovery. */
  signal?: AbortSignal;
}

/** A live adoptable `pty-holder` discovered in `<run>/pty/`. */
export interface DiscoveredHolder {
  /** Terminal address (socket filename without `.sock`). */
  addr: string;
  /** Full path to the holder's unix domain socket. */
  sockPath: string;
  /** Current metadata from the holder's HELLO frame. */
  info: PtyHolderInfo;
}

const signalMap: ReadonlyMap<PtySignalName, number> = (() => {
  const m = new Map<PtySignalName, number>();
  const sigs = osConstants.signals as Record<string, number | undefined>;
  for (const name of PTY_ALLOWED_SIGNALS) {
    const n = sigs[name];
    if (typeof n === 'number' && Number.isInteger(n) && n > 0) m.set(name, n);
  }
  return m;
})();

const allowedSignalNumbers: ReadonlySet<number> = new Set(signalMap.values());

function resolveSignalNumber(sig: PtySignalName | number): number {
  if (typeof sig === 'string') {
    const n = signalMap.get(sig);
    if (n === undefined) throw new RangeError(`pty-holder: unsupported signal ${JSON.stringify(sig)}`);
    return n;
  }
  if (!Number.isInteger(sig) || !allowedSignalNumbers.has(sig)) {
    throw new RangeError(`pty-holder: signal ${sig} is not in the allowlist`);
  }
  return sig;
}

/** Encodes a single protocol frame `[u8 kind][u32be length][payload]`. */
export function encodeFrame(kind: number, payload?: Uint8Array): Buffer {
  const len = payload?.byteLength ?? 0;
  if (len > PTY_HOLDER_MAX_PAYLOAD) {
    throw new RangeError(`pty-holder: payload length ${len} exceeds max ${PTY_HOLDER_MAX_PAYLOAD}`);
  }
  const out = Buffer.allocUnsafe(PTY_HOLDER_HEADER_SIZE + len);
  out[0] = kind & 0xff;
  out.writeUInt32BE(len, 1);
  if (payload && len > 0) out.set(payload, PTY_HOLDER_HEADER_SIZE);
  return out;
}

function extractBigIntField(rawJson: string, field: string, fallback: unknown): bigint {
  const match = new RegExp(`"${field}"\\s*:\\s*(\\d+)`).exec(rawJson);
  if (match && match[1] !== undefined) return BigInt(match[1]);
  if (typeof fallback === 'number' && Number.isInteger(fallback) && fallback >= 0) {
    return BigInt(fallback);
  }
  throw new Error(`pty-holder: invalid HELLO field ${field}`);
}

function parseHelloPayload(payload: Uint8Array): PtyHolderInfo {
  const raw = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error(`pty-holder: malformed HELLO JSON: ${(e as Error).message}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('pty-holder: HELLO payload must be a JSON object');
  }
  const r = obj as Record<string, unknown>;
  if (
    typeof r.v !== 'number' ||
    typeof r.pid !== 'number' ||
    typeof r.pgid !== 'number' ||
    typeof r.cols !== 'number' ||
    typeof r.rows !== 'number' ||
    typeof r.exited !== 'boolean' ||
    typeof r.exit_code !== 'number' ||
    typeof r.signal !== 'number'
  ) {
    throw new Error('pty-holder: HELLO JSON missing required fields');
  }
  if (r.v !== PTY_HOLDER_PROTO_VERSION) {
    throw new Error(`pty-holder: unsupported protocol version ${r.v} (expected ${PTY_HOLDER_PROTO_VERSION})`);
  }
  return {
    v: r.v,
    pid: r.pid,
    pgid: r.pgid,
    cols: r.cols,
    rows: r.rows,
    exited: r.exited,
    exit_code: r.exit_code,
    signal: r.signal,
    ring_start_seq: extractBigIntField(raw, 'ring_start_seq', r.ring_start_seq),
    ring_end_seq: extractBigIntField(raw, 'ring_end_seq', r.ring_end_seq),
  };
}

function parseExitedPayload(payload: Uint8Array): PtyExit {
  const raw = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error(`pty-holder: malformed EXITED JSON: ${(e as Error).message}`);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('pty-holder: EXITED payload must be a JSON object');
  }
  const r = obj as Record<string, unknown>;
  if (typeof r.exit_code !== 'number' || typeof r.signal !== 'number') {
    throw new Error('pty-holder: EXITED JSON missing exit_code or signal');
  }
  return { exit_code: r.exit_code, signal: r.signal };
}

function abortReason(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason ? reason : 'operation aborted');
}

interface PendingWaiter<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

/** Client connected to a single `pty-holder` unix domain socket. */
export class PtyHolderClient {
  readonly sockPath: string;
  readonly holderPid: number | undefined;

  private readonly socket: Socket;
  private _info: PtyHolderInfo;
  private _exitInfo: PtyExit | null;
  private _lastSeq: bigint;
  private _closed = false;
  private _closeErr: Error | undefined;
  private rxBuf: Buffer;

  private readonly dataListeners = new Set<(data: Uint8Array, seq: bigint) => void>();
  private readonly exitListeners = new Set<(exit: PtyExit) => void>();
  private readonly closeListeners = new Set<(err?: Error) => void>();
  private readonly statusWaiters: Array<PendingWaiter<PtyHolderInfo>> = [];
  private readonly replayWaiters: Array<PendingWaiter<bigint>> = [];
  private readonly closeWaiters: Array<() => void> = [];

  /** @internal Use `attachPtyHolder` or `spawnPtyHolder`. */
  constructor(sockPath: string, socket: Socket, initialInfo: PtyHolderInfo, trailingBytes: Buffer, holderPid?: number) {
    this.sockPath = sockPath;
    this.holderPid = holderPid;
    this.socket = socket;
    this._info = initialInfo;
    this._exitInfo = initialInfo.exited ? { exit_code: initialInfo.exit_code, signal: initialInfo.signal } : null;
    this._lastSeq = initialInfo.ring_end_seq;
    this.rxBuf = trailingBytes;

    this.socket.on('data', this.handleData);
    this.socket.on('error', this.handleError);
    this.socket.on('close', this.handleClose);

    if (this.rxBuf.length > 0) {
      // Defer draining bytes that arrived behind HELLO so callers of
      // `await attachPtyHolder()` can register onData/onExit listeners first.
      queueMicrotask(() => {
        if (!this._closed) this.drainRx();
      });
    }
  }

  /** Latest metadata snapshot from HELLO / STATUS. */
  get info(): PtyHolderInfo {
    return { ...this._info };
  }

  /** Exit status once the child has terminated, or null while running. */
  get exitInfo(): PtyExit | null {
    return this._exitInfo ? { ...this._exitInfo } : null;
  }

  /** Highest observed monotonic byte cursor from the holder's ring stream. */
  get lastSeq(): bigint {
    return this._lastSeq;
  }

  /** Whether this client connection is closed. */
  get closed(): boolean {
    return this._closed;
  }

  /** Subscribes to PTY output chunks (`DATA` frames). Returns an unsubscribe callback. */
  onData(cb: (data: Uint8Array, seq: bigint) => void): () => void {
    this.dataListeners.add(cb);
    return () => {
      this.dataListeners.delete(cb);
    };
  }

  /** Subscribes to child termination (`EXITED` or an already-exited `HELLO`). Returns an unsubscribe callback. */
  onExit(cb: (exit: PtyExit) => void): () => void {
    this.exitListeners.add(cb);
    if (this._exitInfo) {
      const snapshot = { ...this._exitInfo };
      queueMicrotask(() => {
        if (this.exitListeners.has(cb)) cb(snapshot);
      });
    }
    return () => {
      this.exitListeners.delete(cb);
    };
  }

  /** Subscribes to client socket closure. Returns an unsubscribe callback. */
  onClose(cb: (err?: Error) => void): () => void {
    this.closeListeners.add(cb);
    if (this._closed) {
      const err = this._closeErr;
      queueMicrotask(() => {
        if (this.closeListeners.has(cb)) cb(err);
      });
    }
    return () => {
      this.closeListeners.delete(cb);
    };
  }

  /** Writes raw input bytes (or UTF-8 string) to the PTY master FD. */
  async write(data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    if (bytes.byteLength === 0) return;
    for (let off = 0; off < bytes.byteLength; off += PTY_HOLDER_MAX_PAYLOAD) {
      const end = Math.min(off + PTY_HOLDER_MAX_PAYLOAD, bytes.byteLength);
      const chunk = bytes.subarray(off, end);
      await this.sendFrame(PtyMsgKind.Input, chunk);
    }
  }

  /** Resizes the PTY via `TIOCSWINSZ`. */
  async resize(cols: number, rows: number): Promise<void> {
    if (!Number.isInteger(cols) || cols < 1 || cols > 65535) {
      throw new RangeError(`pty-holder: invalid cols ${cols}`);
    }
    if (!Number.isInteger(rows) || rows < 1 || rows > 65535) {
      throw new RangeError(`pty-holder: invalid rows ${rows}`);
    }
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt16BE(cols, 0);
    payload.writeUInt16BE(rows, 2);
    await this.sendFrame(PtyMsgKind.Resize, payload);
    this._info = { ...this._info, cols, rows };
  }

  /** Sends an allowlisted POSIX signal to the child process group (`-pgid`). */
  async signal(sig: PtySignalName | number): Promise<void> {
    const signo = resolveSignalNumber(sig);
    const payload = Buffer.allocUnsafe(4);
    payload.writeUInt32BE(signo, 0);
    await this.sendFrame(PtyMsgKind.Signal, payload);
  }

  /** Requests ring-buffer replay from `max(fromSeq, ring_start_seq)`.
   * Replayed bytes arrive via `onData` before the returned promise resolves with `ring_end_seq`. */
  async replay(fromSeq: bigint = 0n): Promise<bigint> {
    if (fromSeq < 0n || fromSeq > MAX_U64) {
      throw new RangeError(`pty-holder: invalid replay fromSeq ${fromSeq}`);
    }
    if (this._closed) throw new Error('pty-holder: client is closed');
    const payload = Buffer.allocUnsafe(8);
    payload.writeBigUInt64BE(fromSeq, 0);

    const done = new Promise<bigint>((resolve, reject) => {
      this.replayWaiters.push({ resolve, reject });
    });
    try {
      await this.sendFrame(PtyMsgKind.Replay, payload);
    } catch (e) {
      // The caller gets the failure once, from here.
      done.catch(() => {});
      this.rejectWaiters(e as Error);
      throw e;
    }
    return done;
  }

  /** Requests a fresh `HELLO` metadata snapshot from the holder. */
  async status(): Promise<PtyHolderInfo> {
    if (this._closed) throw new Error('pty-holder: client is closed');
    const done = new Promise<PtyHolderInfo>((resolve, reject) => {
      this.statusWaiters.push({ resolve, reject });
    });
    try {
      await this.sendFrame(PtyMsgKind.Status);
    } catch (e) {
      // The caller gets the failure once, from here.
      done.catch(() => {});
      this.rejectWaiters(e as Error);
      throw e;
    }
    return done;
  }

  /** Cleanly terminates the child process group and asks the holder to unlink its socket and exit. */
  async stop(): Promise<void> {
    if (this._closed) return;
    const closed = new Promise<void>((resolve) => {
      this.closeWaiters.push(resolve);
    });
    try {
      await this.sendFrame(PtyMsgKind.Stop);
    } catch {
      // Holder may already be closing.
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.disconnect();
            resolve();
          }, STOP_CLOSE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Detaches this client from the holder WITHOUT killing the PTY or child process. */
  disconnect(): void {
    if (this._closed) return;
    this.finishClose(undefined);
    this.socket.destroy();
  }

  private sendFrame(kind: number, payload?: Uint8Array): Promise<void> {
    if (this._closed) return Promise.reject(new Error('pty-holder: client is closed'));
    const frame = encodeFrame(kind, payload);
    return new Promise<void>((resolve, reject) => {
      this.socket.write(frame, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private readonly handleData = (chunk: Buffer): void => {
    if (this._closed) return;
    this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
    this.drainRx();
  };

  private readonly handleError = (err: Error): void => {
    if (!this._closeErr) this._closeErr = err;
  };

  private readonly handleClose = (): void => {
    if (this.rxBuf.length > 0 && !this._closed) {
      this.drainRx();
    }
    this.finishClose(this._closeErr);
  };

  private drainRx(): void {
    let off = 0;
    const buf = this.rxBuf;
    while (!this._closed && buf.length - off >= PTY_HOLDER_HEADER_SIZE) {
      const kind = buf[off]!;
      const len = buf.readUInt32BE(off + 1);
      if (len > PTY_HOLDER_MAX_PAYLOAD) {
        this.failProtocol(new Error(`pty-holder: frame payload ${len} exceeds max ${PTY_HOLDER_MAX_PAYLOAD}`));
        return;
      }
      const frameEnd = off + PTY_HOLDER_HEADER_SIZE + len;
      if (buf.length < frameEnd) break;
      const payload = buf.subarray(off + PTY_HOLDER_HEADER_SIZE, frameEnd);
      off = frameEnd;
      this.dispatchFrame(kind, payload);
    }
    if (this._closed) {
      this.rxBuf = Buffer.alloc(0);
    } else if (off > 0) {
      this.rxBuf = off === buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(off));
    }
  }

  private dispatchFrame(kind: number, payload: Buffer): void {
    switch (kind) {
      case PtyMsgKind.Hello: {
        let info: PtyHolderInfo;
        try {
          info = parseHelloPayload(payload);
        } catch (e) {
          this.failProtocol(e as Error);
          return;
        }
        this._info = info;
        if (info.ring_end_seq > this._lastSeq) this._lastSeq = info.ring_end_seq;
        if (info.exited && !this._exitInfo) {
          this.recordExit({ exit_code: info.exit_code, signal: info.signal });
        }
        const waiter = this.statusWaiters.shift();
        if (waiter) waiter.resolve({ ...info });
        return;
      }

      case PtyMsgKind.Data: {
        if (payload.length < 8) {
          this.failProtocol(new Error(`pty-holder: DATA frame too short (${payload.length} bytes)`));
          return;
        }
        const seq = payload.readBigUInt64BE(0);
        if (seq > this._lastSeq) this._lastSeq = seq;
        if (seq > this._info.ring_end_seq) {
          this._info = { ...this._info, ring_end_seq: seq };
        }
        const data = new Uint8Array(payload.subarray(8));
        for (const cb of [...this.dataListeners]) cb(data, seq);
        return;
      }

      case PtyMsgKind.Exited: {
        let exit: PtyExit;
        try {
          exit = parseExitedPayload(payload);
        } catch (e) {
          this.failProtocol(e as Error);
          return;
        }
        this._info = {
          ...this._info,
          exited: true,
          exit_code: exit.exit_code,
          signal: exit.signal,
        };
        this.recordExit(exit);
        return;
      }

      case PtyMsgKind.ReplayEnd: {
        if (payload.length !== 8) {
          this.failProtocol(new Error(`pty-holder: REPLAY_END frame must be 8 bytes (got ${payload.length})`));
          return;
        }
        const endSeq = payload.readBigUInt64BE(0);
        if (endSeq > this._lastSeq) this._lastSeq = endSeq;
        const waiter = this.replayWaiters.shift();
        if (waiter) waiter.resolve(endSeq);
        return;
      }

      default:
        this.failProtocol(new Error(`pty-holder: unknown frame kind 0x${kind.toString(16)}`));
    }
  }

  private recordExit(exit: PtyExit): void {
    if (this._exitInfo) return;
    this._exitInfo = exit;
    const copy = { ...exit };
    for (const cb of [...this.exitListeners]) cb(copy);
  }

  private failProtocol(err: Error): void {
    if (!this._closeErr) this._closeErr = err;
    this.finishClose(err);
    this.socket.destroy(err);
  }

  private rejectWaiters(err: Error): void {
    for (const w of this.statusWaiters.splice(0)) w.reject(err);
    for (const w of this.replayWaiters.splice(0)) w.reject(err);
  }

  private finishClose(err: Error | undefined): void {
    if (this._closed) return;
    this._closed = true;
    this._closeErr = err;
    this.rxBuf = Buffer.alloc(0);
    this.socket.off('data', this.handleData);
    this.socket.off('error', this.handleError);
    this.socket.off('close', this.handleClose);

    const closeErr = err ?? new Error('pty-holder: connection closed');
    this.rejectWaiters(closeErr);
    for (const w of this.closeWaiters.splice(0)) w();
    for (const cb of [...this.closeListeners]) cb(err);
  }
}

/** Connects to an existing running `pty-holder` unix socket and completes the initial `HELLO` handshake. */
export function attachPtyHolder(sockPath: string, opts: AttachPtyHolderOptions & { holderPid?: number } = {}): Promise<PtyHolderClient> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sig = opts.signal;

  if (sig?.aborted) {
    return Promise.reject(abortReason(sig));
  }

  return new Promise<PtyHolderClient>((resolve, reject) => {
    const socket = connect(sockPath);
    let settled = false;
    let connected = false;
    let buf: Buffer = Buffer.alloc(0);

    const onConnect = () => {
      connected = true;
    };

    const cleanup = () => {
      clearTimeout(timer);
      sig?.removeEventListener('abort', onAbort);
      socket.off('connect', onConnect);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const onAbort = () => fail(abortReason(sig));
    const onError = (err: Error) => fail(err);
    const onClose = () => fail(new Error(`pty-holder: socket closed before HELLO (${sockPath})`));

    const onData = (chunk: Buffer) => {
      if (settled) return;
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      if (buf.length < PTY_HOLDER_HEADER_SIZE) return;
      const kind = buf[0]!;
      const len = buf.readUInt32BE(1);
      if (len > PTY_HOLDER_MAX_PAYLOAD) {
        fail(new Error(`pty-holder: initial frame length ${len} exceeds max ${PTY_HOLDER_MAX_PAYLOAD}`));
        return;
      }
      const frameEnd = PTY_HOLDER_HEADER_SIZE + len;
      if (buf.length < frameEnd) return;
      if (kind !== PtyMsgKind.Hello) {
        fail(new Error(`pty-holder: expected HELLO (0x81), got 0x${kind.toString(16)}`));
        return;
      }
      let info: PtyHolderInfo;
      try {
        info = parseHelloPayload(buf.subarray(PTY_HOLDER_HEADER_SIZE, frameEnd));
      } catch (e) {
        fail(e as Error);
        return;
      }
      const trailing = frameEnd < buf.length ? Buffer.from(buf.subarray(frameEnd)) : Buffer.alloc(0);
      settled = true;
      cleanup();
      resolve(new PtyHolderClient(sockPath, socket, info, trailing, opts.holderPid));
    };

    const timer = setTimeout(() => {
      const err = new Error(`pty-holder: timed out waiting for HELLO on ${sockPath} after ${timeoutMs}ms`) as NodeJS.ErrnoException;
      if (connected) err.code = 'ETIMEDOUT';
      fail(err);
    }, timeoutMs);
    timer.unref?.();

    sig?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', onConnect);
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

interface DetachReadyPayload {
  ok: boolean;
  holder_pid?: number;
  error?: string;
}

/** Spawns a detached `pty-holder` process with a sanitized environment, waits
 * for socket readiness, and returns an attached `PtyHolderClient`. */
export async function spawnPtyHolder(bin: string, opts: SpawnPtyHolderOptions): Promise<PtyHolderClient> {
  if (!opts.sockPath || Buffer.byteLength(opts.sockPath) > UNIX_PATH_BYTES) {
    throw new Error(`pty-holder: invalid or overly long unix socket path (${opts.sockPath})`);
  }
  if (!opts.argv.length || !opts.argv[0]) {
    throw new Error('pty-holder: argv must contain a non-empty command');
  }
  if (opts.signal?.aborted) {
    throw abortReason(opts.signal);
  }

  const cols = opts.cols ?? 80;
  const rows = opts.rows ?? 24;
  if (!Number.isInteger(cols) || cols < 1 || cols > 65535) {
    throw new RangeError(`pty-holder: invalid cols ${cols}`);
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > 65535) {
    throw new RangeError(`pty-holder: invalid rows ${rows}`);
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();

  await mkdir(posix.dirname(opts.sockPath), { recursive: true, mode: 0o700 });

  const args: string[] = ['--detach', '--sock', opts.sockPath, '--cols', String(cols), '--rows', String(rows)];
  if (opts.cwd) args.push('--cwd', opts.cwd);
  if (opts.ringBytes !== undefined) args.push('--ring-bytes', String(Math.trunc(opts.ringBytes)));
  if (opts.exitGraceMs !== undefined) args.push('--exit-grace-ms', String(Math.trunc(opts.exitGraceMs)));
  args.push('--', ...opts.argv);

  const env: Record<string, string> = opts.replaceEnv ? { ...(opts.env ?? {}) } : { ...cleanEnv(), ...(opts.env ?? {}) };

  // A start that fails once the launcher ran may have left a holder nobody
  // knows of (the launcher was killed after it started one, or the holder
  // did not answer in time): it is ended, not left with its program.
  let launched = false;
  try {
    return await launchAndAttach(bin, args, env, opts, timeoutMs, startedAt, () => (launched = true));
  } catch (e) {
    if (launched) await stopHolderAt(opts.sockPath, 1000).catch(() => {});
    throw e;
  }
}

async function launchAndAttach(
  bin: string,
  args: string[],
  env: Record<string, string>,
  opts: SpawnPtyHolderOptions,
  timeoutMs: number,
  startedAt: number,
  onLaunch: () => void,
): Promise<PtyHolderClient> {
  const ready = await new Promise<DetachReadyPayload>((resolve, reject) => {
    const child = spawn(bin, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
      reject(err);
    };

    const onAbort = () => fail(abortReason(opts.signal));
    const timer = setTimeout(() => {
      fail(new Error(`pty-holder: launcher timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('spawn', onLaunch);
    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.once('error', (err) => fail(new Error(`pty-holder: failed to spawn ${bin}: ${err.message}`)));
    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) {
        const detail = stderr || stdout || (sig ? `signal ${sig}` : `exit code ${code}`);
        reject(new Error(`pty-holder: startup failed (${detail})`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as DetachReadyPayload;
        if (!parsed || parsed.ok !== true) {
          reject(new Error(`pty-holder: startup reported failure: ${parsed?.error ?? stdout}`));
          return;
        }
        resolve(parsed);
      } catch (e) {
        reject(new Error(`pty-holder: invalid readiness JSON (${(e as Error).message}): ${stdout}`));
      }
    });
  });

  const elapsed = Date.now() - startedAt;
  const remainingMs = Math.max(250, timeoutMs - elapsed);
  return attachPtyHolder(opts.sockPath, {
    timeoutMs: remainingMs,
    signal: opts.signal,
    holderPid: typeof ready.holder_pid === 'number' ? ready.holder_pid : undefined,
  });
}

/** Where a holder leaves the exit of its program when no stop asked for it
 * (native/pty-holder/protocol.h PTY_HOLDER_EXIT_SUFFIX: `<addr>.exit`
 * beside `<addr>.sock`), for a node that comes back after the holder is gone. */
export function exitRecordPath(sockPath: string): string {
  return `${sockPath.endsWith('.sock') ? sockPath.slice(0, -'.sock'.length) : sockPath}.exit`;
}

/** A program's exit as its holder left it: how it ended, and its pid,
 * which ties the record to that program. */
export interface ExitRecord extends PtyExit {
  pid: number;
}

/** The exit a holder left for sockPath's terminal, when it left one that
 * reads as one ("<exit_code> <signal> <pid>"): a regular file, opened
 * without following a link or waiting on a FIFO. */
export async function readExitRecord(sockPath: string): Promise<ExitRecord | undefined> {
  let text: string;
  try {
    const fh = await open(exitRecordPath(sockPath), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > 64) return undefined;
      text = await fh.readFile({ encoding: 'utf8' });
    } finally {
      await fh.close();
    }
  } catch {
    return undefined;
  }
  const m = /^(-?\d{1,10}) (\d{1,3}) (\d{1,10})\n?$/.exec(text);
  return m ? { exit_code: Number(m[1]), signal: Number(m[2]), pid: Number(m[3]) } : undefined;
}

/** Removes what holders left in dir of exits: `*.exit` and their temporary
 * files (those older than olderThanMs only, when given). */
export async function removeExitRecords(dir: string, olderThanMs = 0): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/\.exit(?:\.\d+\.tmp)?$/.test(name)) continue;
    const p = posix.join(dir, name);
    if (olderThanMs > 0) {
      const st = await lstat(p).catch(() => null);
      if (!st || Date.now() - st.mtimeMs <= olderThanMs) continue;
    }
    await rm(p, { force: true }).catch(() => {});
  }
}

/** Scans `<run>/pty/*.sock` for live adoptable `pty-holder` sockets.
 * Each candidate socket is probed via HELLO and immediately disconnected
 * without terminating the holder or its PTY child. */
export async function discoverHolders(ptyDir: string, opts: DiscoverHoldersOptions = {}): Promise<DiscoveredHolder[]> {
  let entries: string[];
  try {
    entries = await readdir(ptyDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }

  const sockNames = entries.filter((name) => name.endsWith('.sock') && name.length > '.sock'.length).sort();
  if (sockNames.length === 0) return [];

  const timeoutMs = opts.timeoutMs ?? DEFAULT_DISCOVER_TIMEOUT_MS;
  const results = await Promise.all(
    sockNames.map(async (name): Promise<DiscoveredHolder | null> => {
      if (opts.signal?.aborted) return null;
      const sockPath = posix.join(ptyDir, name);
      let st;
      try {
        st = await lstat(sockPath);
      } catch {
        return null;
      }
      if (!st.isSocket()) return null;

      try {
        const client = await attachPtyHolder(sockPath, { timeoutMs, signal: opts.signal });
        const info = client.info;
        client.disconnect();
        return {
          addr: name.slice(0, -'.sock'.length),
          sockPath,
          info,
        };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (opts.pruneStale && (code === 'ECONNREFUSED' || code === 'ENOENT')) {
          await rm(sockPath, { force: true }).catch(() => {});
        }
        return null;
      }
    }),
  );

  return results.filter((item): item is DiscoveredHolder => item !== null);
}

/** The pty-holder sockets (files) of a directory, by name. */
async function holderSockets(dir: string): Promise<Array<{ addr: string; sockPath: string }>> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const out: Array<{ addr: string; sockPath: string }> = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.sock') || name.length <= '.sock'.length) continue;
    const sockPath = posix.join(dir, name);
    if ((await lstat(sockPath).catch(() => null))?.isSocket()) out.push({ addr: name.slice(0, -'.sock'.length), sockPath });
  }
  return out;
}

const nothingListens = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException).code;
  return code === 'ECONNREFUSED' || code === 'ENOENT';
};

/** Attaches to every live `pty-holder` socket in `ptyDir`, each once (a
 * second connection would take the holder from the first). A socket nothing
 * listens on is removed; a holder that cannot be adopted (it does not answer
 * in time, or speaks another protocol version) is left running and logged:
 * a later start may adopt it, and stopping the core ends it. */
export async function discoverAndAttachHolders(
  ptyDir: string,
  logger: (line: string) => void,
): Promise<Array<{ discovered: DiscoveredHolder; client: PtyHolderClient }>> {
  const attached = await Promise.all(
    (await holderSockets(ptyDir)).map(async ({ addr, sockPath }) => {
      try {
        const client = await attachPtyHolder(sockPath, { timeoutMs: 3000 });
        return { discovered: { addr, sockPath, info: client.info }, client };
      } catch (e) {
        if (nothingListens(e)) await rm(sockPath, { force: true }).catch(() => {});
        else logger(`termcore: adopt ${addr}: ${(e as Error).message}`);
        return null;
      }
    }),
  );
  return attached.filter((a) => a !== null);
}

/** Asks whatever pty-holder listens on sockPath to end its program and
 * exit, without reading its HELLO: STOP is the same frame in every protocol
 * version (protocol.h), so a holder this node cannot adopt is ended too.
 * `stopped` once the holder closed the connection, `stale` when nothing
 * listens (the socket file is removed), `failed` otherwise. */
export function stopHolderAt(sockPath: string, timeoutMs = STOP_CLOSE_TIMEOUT_MS): Promise<'stopped' | 'stale' | 'failed'> {
  return new Promise((resolve) => {
    const socket = connect(sockPath);
    let connected = false;
    let done = false;
    const finish = (r: 'stopped' | 'stale' | 'failed') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish('failed'), timeoutMs);
    timer.unref?.();
    socket.on('connect', () => {
      connected = true;
      socket.write(encodeFrame(PtyMsgKind.Stop));
    });
    // The holder's HELLO and output are not read, only drained.
    socket.on('data', () => {});
    socket.on('error', (e) => {
      if (connected || !nothingListens(e)) return finish(connected ? 'stopped' : 'failed');
      void rm(sockPath, { force: true })
        .catch(() => {})
        .then(() => finish('stale'));
    });
    socket.on('close', () => finish(connected ? 'stopped' : 'failed'));
  });
}

/** Stops live `pty-holder` clients, then whatever else still listens under
 * the given directories (holders no client was attached to, of any protocol
 * version). */
export async function stopHoldersAndOrphans(holders: readonly PtyHolderClient[], ...dirs: string[]): Promise<void> {
  await Promise.allSettled(holders.map((h) => h.stop()));
  for (const dir of dirs) await Promise.allSettled((await holderSockets(dir)).map((s) => stopHolderAt(s.sockPath)));
}

const EXEC_REPLAY_TIMEOUT_MS = 1000;
const EXEC_MAX_STDOUT_BYTES = PTY_HOLDER_DEFAULT_RING_BYTES;

/** Runs a bounded one-shot command for `machine.exec` (the macOS privacy
 * probe) in a pty-holder of its own under execDir, as the terminals' programs
 * run: macOS attributes its file accesses to the pty-holder, which the
 * terminals' Full Disk Access is granted to. The output is the terminal's
 * (stdout and stderr together); the holder is gone when it returns. */
export async function execInHolder(
  bin: string,
  argv: readonly string[],
  o: { cwd: string; execDir: string; timeoutSec: number; env?: Record<string, string> },
): Promise<{ code: number | null; stdout: string; stderr: string; timed_out: boolean }> {
  const ms = Math.max(1, Math.min(60, o.timeoutSec || 10)) * 1000;
  const deadline = Date.now() + ms;
  await mkdir(o.execDir, { recursive: true, mode: 0o700 });
  const sockPath = posix.join(o.execDir, `${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`);
  let client: PtyHolderClient;
  try {
    client = await spawnPtyHolder(bin, { sockPath, argv: [...argv], cwd: o.cwd, cols: 200, rows: 50, exitGraceMs: 2000, env: o.env });
  } catch {
    return { code: null, stdout: '', stderr: '', timed_out: false };
  }
  const liveOut: Uint8Array[] = [];
  let liveBytes = 0;
  let liveFirstStart: bigint | null = null;
  let liveLastSeq = 0n;
  const offLive = client.onData((d, seq) => {
    if (d.byteLength === 0) return;
    const start = seq - BigInt(d.byteLength);
    let chunk = d;
    if (liveFirstStart === null) liveFirstStart = start;
    else if (seq <= liveLastSeq) return;
    else if (start < liveLastSeq) chunk = d.subarray(Number(liveLastSeq - start));
    liveLastSeq = seq;
    const room = EXEC_MAX_STDOUT_BYTES - liveBytes;
    if (room <= 0) return;
    const take = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    liveOut.push(take);
    liveBytes += take.byteLength;
  });
  const exit = await new Promise<PtyExit | null>((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    t.unref?.();
    if (client.info.exited) {
      clearTimeout(t);
      resolve({ exit_code: client.info.exit_code, signal: client.info.signal });
      return;
    }
    client.onExit((e) => {
      clearTimeout(t);
      resolve(e);
    });
  });
  offLive();

  // Startup output written before we attached lives in the holder's ring and is
  // not sent as live DATA. Replay the missing prefix boundedly before stopping
  // the holder without duplicating live chunks.
  const prefixOut: Uint8Array[] = [];
  let prefixBytes = 0;
  const needReplay =
    !client.closed &&
    ((liveFirstStart === null && client.info.ring_end_seq > client.info.ring_start_seq) ||
      (liveFirstStart !== null && liveFirstStart > client.info.ring_start_seq));
  if (needReplay) {
    let prefixLastSeq = 0n;
    const offReplay = client.onData((d, seq) => {
      if (d.byteLength === 0) return;
      const start = seq - BigInt(d.byteLength);
      if (liveFirstStart === null) {
        let chunk = d;
        if (seq <= prefixLastSeq) return;
        if (start < prefixLastSeq) chunk = d.subarray(Number(prefixLastSeq - start));
        prefixLastSeq = seq;
        const room = EXEC_MAX_STDOUT_BYTES - prefixBytes;
        if (room <= 0) return;
        const take = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
        prefixOut.push(take);
        prefixBytes += take.byteLength;
        return;
      }
      if (start < liveFirstStart) {
        const end = seq < liveFirstStart ? seq : liveFirstStart;
        const from = start > prefixLastSeq ? start : prefixLastSeq;
        if (end > from) {
          const slice = d.subarray(Number(from - start), Number(end - start));
          prefixLastSeq = end;
          const room = EXEC_MAX_STDOUT_BYTES - prefixBytes;
          if (room > 0) {
            const take = slice.byteLength > room ? slice.subarray(0, room) : slice;
            prefixOut.push(take);
            prefixBytes += take.byteLength;
          }
        }
      }
      if (seq > liveLastSeq) {
        const from = start > liveLastSeq ? start : liveLastSeq;
        const slice = d.subarray(Number(from - start));
        liveLastSeq = seq;
        const room = EXEC_MAX_STDOUT_BYTES - (prefixBytes + liveBytes);
        if (room > 0) {
          const take = slice.byteLength > room ? slice.subarray(0, room) : slice;
          liveOut.push(take);
          liveBytes += take.byteLength;
        }
      }
    });
    const replayWait = Math.max(200, Math.min(EXEC_REPLAY_TIMEOUT_MS, deadline - Date.now()));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        client.replay(0n).catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, replayWait);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      offReplay();
    }
  }

  await client.stop().catch(() => {});
  await rm(sockPath, { force: true }).catch(() => {});
  // Its program's exit, which the holder also left beside the socket.
  await rm(exitRecordPath(sockPath), { force: true }).catch(() => {});
  const stdoutBuf = Buffer.concat([...prefixOut, ...liveOut]);
  const stdout = (stdoutBuf.byteLength > EXEC_MAX_STDOUT_BYTES ? stdoutBuf.subarray(0, EXEC_MAX_STDOUT_BYTES) : stdoutBuf).toString('utf8');
  if (!exit) return { code: null, stdout, stderr: '', timed_out: true };
  return { code: exit.signal > 0 ? null : exit.exit_code, stdout, stderr: '', timed_out: false };
}
