// Lightweight, bounded in-node VT & OSC state tracker per live terminal:
// parses OSC 0/2 (window title), OSC 7 (cwd), and OSC 7501 (program status,
// records, reported flag, and turn counter), maintains a bounded screen +
// scrollback snapshot for `terminal.read` and `terminal.attach` first paint,
// and resolves the foreground process via `backend/machine/sys/proc.ts`.
import { readFileSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import type { Foreground, Status } from '#shared/proto/hc/types.ts';
import { argvOf, cwdOf, parentOf, tpgidOf } from '../sys/proc.ts';

const MAX_SCROLLBACK_LINES = 2000;
const MAX_SCROLLBACK_BYTES = 512 * 1024;
const MAX_OSC_BYTES = 4096;
const MAX_CSI_BYTES = 128;
const MAX_STATUS_RECORDS = 32;
const MAX_FIELD_LEN = 512;

const ParseMode = {
  Ground: 0,
  Esc: 1,
  EscIntermediate: 2,
  Csi: 3,
  Osc: 4,
  OscEsc: 5,
  StringSkip: 6,
  StringSkipEsc: 7,
} as const;
type ParseMode = (typeof ParseMode)[keyof typeof ParseMode];

export interface StatusSnapshot {
  status: Status | null;
  status_ms: number | null;
  records: Record<string, Status>;
  reported: boolean;
  turn: number;
}

export interface VtFeedDelta {
  titleChanged?: string;
  cwdChanged?: string;
  statusChanged?: StatusSnapshot;
}

export interface ParsedOsc7501 {
  scope: string | null;
  clear: boolean;
  status: Status | null;
}

interface GridState {
  lines: string[][];
  row: number;
  col: number;
  savedRow: number;
  savedCol: number;
}

const blankRow = (cols: number): string[] => Array.from({ length: cols }, () => ' ');
const makeGrid = (cols: number, rows: number): GridState => ({
  lines: Array.from({ length: rows }, () => blankRow(cols)),
  row: 0,
  col: 0,
  savedRow: 0,
  savedCol: 0,
});
const clampField = (s: string): string => (s.length > MAX_FIELD_LEN ? s.slice(0, MAX_FIELD_LEN) : s);
const clampDim = (n: number, fallback: number): number => Math.max(1, Math.min(65535, Math.trunc(n) || fallback));

function trimLine(row: readonly string[]): string {
  let end = row.length;
  while (end > 0 && row[end - 1] === ' ') end--;
  return end === 0 ? '' : row.slice(0, end).join('');
}

/** Parses OSC 7 `file://<host><path>` into a decoded absolute path, or null. */
export function parseOsc7Cwd(payload: string): string | null {
  if (!payload.startsWith('file://')) return null;
  const slash = payload.indexOf('/', 'file://'.length);
  if (slash < 0) return null;
  const rawPath = payload.slice(slash);
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // keep rawPath
  }
  return decoded.startsWith('/') && !decoded.includes('\0') && decoded.length <= 4096 ? decoded : null;
}

/** Parses an OSC 7501 payload (`state=working;app=...` or JSON object). */
export function parseOsc7501(raw: string): ParsedOsc7501 | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'clear') return { scope: null, clear: true, status: null };

  let kv: Record<string, unknown> = {};
  if (trimmed.startsWith('{')) {
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      kv = obj as Record<string, unknown>;
    } catch {
      return null;
    }
  } else {
    for (const part of trimmed.split(';')) {
      const p = part.trim();
      if (!p) continue;
      const eq = p.indexOf('=');
      if (eq < 0) {
        if (p === 'clear') return { scope: null, clear: true, status: null };
        continue;
      }
      const k = p.slice(0, eq).trim().toLowerCase();
      if (k) kv[k] = p.slice(eq + 1).trim();
    }
  }

  const str = (key: string): string | undefined => (typeof kv[key] === 'string' ? clampField(kv[key] as string) : undefined);
  const scope = str('scope') ?? str('id') ?? str('key') ?? null;
  const stateRaw = str('state');
  if (stateRaw === undefined) return null;
  if (stateRaw === '' || stateRaw === 'clear') return { scope: scope || null, clear: true, status: null };

  const status: Status = { state: stateRaw };
  const kind = str('kind');
  const app = str('app');
  const title = str('title');
  const msg = str('msg') ?? str('message');
  if (kind !== undefined) status.kind = kind || null;
  if (app !== undefined) status.app = app;
  if (title !== undefined) status.title = title;
  if (msg !== undefined) status.msg = msg;

  const rawProg = kv.progress;
  if (typeof rawProg === 'number' && Number.isFinite(rawProg)) status.progress = rawProg;
  else if (typeof rawProg === 'string' && rawProg !== '') {
    const n = Number(rawProg);
    if (Number.isFinite(n)) status.progress = n;
  } else if (rawProg === null || rawProg === '') {
    status.progress = null;
  }
  return { scope: scope || null, clear: false, status };
}

/** Bounded virtual terminal + OSC tracker for one managed terminal. */
export class VtTracker {
  cols: number;
  rows: number;
  title: string;
  cwd: string;
  /** The program reported its directory (OSC 7): it, not the process's, is the terminal's. */
  cwdReported = false;
  win32InputMode = false;

  private primary: GridState;
  private alt: GridState | null = null;
  private scrollback: string[] = [];
  private scrollbackBytes = 0;
  private mode: ParseMode = ParseMode.Ground;
  private csiBuf = '';
  private oscBuf = '';
  private oscDropped = false;
  private readonly utf8 = new TextDecoder('utf-8', { fatal: false });

  private _status: Status | null = null;
  private _statusMs: number | null = null;
  private _records: Record<string, Status> = {};
  private _reported = false;
  private _turn = 0;

  constructor(cols: number, rows: number, initial: { title?: string; cwd?: string } = {}) {
    this.cols = clampDim(cols, 80);
    this.rows = clampDim(rows, 24);
    this.primary = makeGrid(this.cols, this.rows);
    this.title = initial.title ?? '';
    this.cwd = initial.cwd ?? '';
  }

  get altScreen(): boolean {
    return this.alt !== null;
  }

  statusSnapshot(): StatusSnapshot {
    const records: Record<string, Status> = {};
    for (const [k, v] of Object.entries(this._records)) records[k] = { ...v };
    return {
      status: this._status ? { ...this._status } : null,
      status_ms: this._statusMs,
      records,
      reported: this._reported,
      turn: this._turn,
    };
  }

  /** Resizes the virtual screen grid, clamping cursor coordinates. */
  resize(cols: number, rows: number): void {
    const nextCols = clampDim(cols, this.cols);
    const nextRows = clampDim(rows, this.rows);
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    this.resizeGrid(this.primary, nextCols, nextRows);
    if (this.alt) this.resizeGrid(this.alt, nextCols, nextRows);
  }

  private resizeGrid(g: GridState, cols: number, rows: number): void {
    const resized: string[][] = [];
    for (let r = 0; r < Math.min(g.lines.length, rows); r++) {
      const old = g.lines[r]!;
      resized.push(old.length === cols ? old : old.length > cols ? old.slice(0, cols) : [...old, ...blankRow(cols - old.length)]);
    }
    while (resized.length < rows) resized.push(blankRow(cols));
    g.lines = resized;
    g.row = Math.min(g.row, rows - 1);
    g.col = Math.min(g.col, cols - 1);
    g.savedRow = Math.min(g.savedRow, rows - 1);
    g.savedCol = Math.min(g.savedCol, cols - 1);
  }

  private active(): GridState {
    return this.alt ?? this.primary;
  }

  /** Feeds raw PTY bytes into the VT & OSC parser and returns state deltas. */
  feed(chunk: Uint8Array): VtFeedDelta {
    const delta: VtFeedDelta = {};
    if (chunk.byteLength === 0) return delta;
    const text = this.utf8.decode(chunk, { stream: true });

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      const code = text.charCodeAt(i);
      if (this.mode === ParseMode.Ground) this.handleGround(ch, code);
      else if (this.mode === ParseMode.Esc) this.handleEsc(ch, code);
      else if (this.mode === ParseMode.EscIntermediate) {
        if (code < 0x20 || code > 0x2f) this.mode = ParseMode.Ground;
      } else if (this.mode === ParseMode.Csi) {
        if (code === 0x18 || code === 0x1a || code === 0x1b) {
          this.csiBuf = '';
          this.mode = code === 0x1b ? ParseMode.Esc : ParseMode.Ground;
        } else if (code >= 0x40 && code <= 0x7e) {
          this.executeCsi(this.csiBuf, ch);
          this.csiBuf = '';
          this.mode = ParseMode.Ground;
        } else if (this.csiBuf.length < MAX_CSI_BYTES) {
          this.csiBuf += ch;
        }
      } else if (this.mode === ParseMode.Osc) {
        if (code === 0x07) {
          this.finishOsc(delta);
          this.mode = ParseMode.Ground;
        } else if (code === 0x1b) this.mode = ParseMode.OscEsc;
        else if (code === 0x18 || code === 0x1a) {
          this.oscBuf = '';
          this.oscDropped = false;
          this.mode = ParseMode.Ground;
        } else if (!this.oscDropped) {
          if (this.oscBuf.length + 1 > MAX_OSC_BYTES) {
            this.oscBuf = '';
            this.oscDropped = true;
          } else this.oscBuf += ch;
        }
      } else if (this.mode === ParseMode.OscEsc) {
        if (ch === '\\') {
          this.finishOsc(delta);
          this.mode = ParseMode.Ground;
        } else {
          this.oscBuf = '';
          this.oscDropped = false;
          this.mode = ParseMode.Esc;
          this.handleEsc(ch, code);
        }
      } else if (this.mode === ParseMode.StringSkip) {
        if (code === 0x07 || code === 0x18 || code === 0x1a) this.mode = ParseMode.Ground;
        else if (code === 0x1b) this.mode = ParseMode.StringSkipEsc;
      } else if (this.mode === ParseMode.StringSkipEsc) {
        if (ch === '\\') this.mode = ParseMode.Ground;
        else if (code !== 0x1b) this.mode = ParseMode.StringSkip;
      }
    }
    return delta;
  }

  private handleGround(ch: string, code: number): void {
    const g = this.active();
    if (code === 0x1b) this.mode = ParseMode.Esc;
    else if (code === 0x0d) g.col = 0;
    else if (code === 0x0a || code === 0x0b || code === 0x0c) this.lineFeed(g);
    else if (code === 0x08) g.col = Math.max(0, g.col - 1);
    else if (code === 0x09) g.col = Math.min(this.cols - 1, ((g.col >> 3) + 1) << 3);
    else if (code >= 0x20 && code !== 0x7f) {
      if (g.col >= this.cols) {
        g.col = 0;
        this.lineFeed(g);
      }
      g.lines[g.row]![g.col++] = ch;
    }
  }

  private handleEsc(ch: string, code: number): void {
    const g = this.active();
    if (ch === '[') {
      this.csiBuf = '';
      this.mode = ParseMode.Csi;
    } else if (ch === ']') {
      this.oscBuf = '';
      this.oscDropped = false;
      this.mode = ParseMode.Osc;
    } else if (ch === 'P' || ch === 'X' || ch === '^' || ch === '_') {
      this.mode = ParseMode.StringSkip;
    } else if (ch === '7') {
      g.savedRow = g.row;
      g.savedCol = g.col;
      this.mode = ParseMode.Ground;
    } else if (ch === '8') {
      g.row = Math.min(g.savedRow, this.rows - 1);
      g.col = Math.min(g.savedCol, this.cols - 1);
      this.mode = ParseMode.Ground;
    } else if (ch === 'M') {
      if (g.row > 0) g.row--;
      else this.scrollDown(g, 1);
      this.mode = ParseMode.Ground;
    } else if (ch === 'c') {
      this.alt = null;
      this.primary = makeGrid(this.cols, this.rows);
      this.mode = ParseMode.Ground;
    } else {
      this.mode = code >= 0x20 && code <= 0x2f ? ParseMode.EscIntermediate : ParseMode.Ground;
    }
  }

  private lineFeed(g: GridState): void {
    if (g.row < this.rows - 1) g.row++;
    else this.scrollUp(g, 1);
  }

  private scrollUp(g: GridState, count: number): void {
    for (let i = 0; i < Math.min(count, this.rows); i++) {
      const removed = g.lines.shift();
      if (removed && g === this.primary) this.pushScrollback(trimLine(removed));
      g.lines.push(blankRow(this.cols));
    }
  }

  private scrollDown(g: GridState, count: number): void {
    for (let i = 0; i < Math.min(count, this.rows); i++) {
      g.lines.pop();
      g.lines.unshift(blankRow(this.cols));
    }
  }

  private pushScrollback(line: string): void {
    this.scrollback.push(line);
    this.scrollbackBytes += Buffer.byteLength(line, 'utf8') + 1;
    while (this.scrollback.length > MAX_SCROLLBACK_LINES || this.scrollbackBytes > MAX_SCROLLBACK_BYTES) {
      const dropped = this.scrollback.shift();
      if (dropped === undefined) break;
      this.scrollbackBytes -= Buffer.byteLength(dropped, 'utf8') + 1;
    }
  }

  private executeCsi(raw: string, final: string): void {
    const g = this.active();
    if (raw.startsWith('?')) {
      if (final === 'h' || final === 'l') {
        const on = final === 'h';
        for (const m of raw
          .slice(1)
          .split(';')
          .map((s) => Number.parseInt(s, 10))) {
          if (m === 1049 || m === 1047 || m === 47) this.alt = on ? (this.alt ?? makeGrid(this.cols, this.rows)) : null;
          else if (m === 9001) this.win32InputMode = on;
        }
      }
      return;
    }
    const clean = raw.replace(/^[^0-9;]*/, '');
    const nums = clean === '' ? [] : clean.split(';').map((s) => (s === '' ? 0 : Number.parseInt(s, 10) || 0));
    const p1 = (def: number) => (nums[0] && nums[0] > 0 ? nums[0] : def);
    const p2 = (def: number) => (nums[1] && nums[1] > 0 ? nums[1] : def);
    const row = g.lines[g.row]!;

    if (final === 'A') g.row = Math.max(0, g.row - p1(1));
    else if (final === 'B') g.row = Math.min(this.rows - 1, g.row + p1(1));
    else if (final === 'C') g.col = Math.min(this.cols - 1, g.col + p1(1));
    else if (final === 'D') g.col = Math.max(0, g.col - p1(1));
    else if (final === 'E') {
      g.row = Math.min(this.rows - 1, g.row + p1(1));
      g.col = 0;
    } else if (final === 'F') {
      g.row = Math.max(0, g.row - p1(1));
      g.col = 0;
    } else if (final === 'G') g.col = Math.max(0, Math.min(this.cols - 1, p1(1) - 1));
    else if (final === 'd') g.row = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
    else if (final === 'H' || final === 'f') {
      g.row = Math.max(0, Math.min(this.rows - 1, p1(1) - 1));
      g.col = Math.max(0, Math.min(this.cols - 1, p2(1) - 1));
    } else if (final === 'J') {
      const mode = nums[0] ?? 0;
      if (mode === 0) {
        for (let c = g.col; c < this.cols; c++) row[c] = ' ';
        for (let r = g.row + 1; r < this.rows; r++) g.lines[r] = blankRow(this.cols);
      } else if (mode === 1) {
        for (let r = 0; r < g.row; r++) g.lines[r] = blankRow(this.cols);
        for (let c = 0; c <= Math.min(g.col, this.cols - 1); c++) row[c] = ' ';
      } else if (mode === 2 || mode === 3) {
        for (let r = 0; r < this.rows; r++) g.lines[r] = blankRow(this.cols);
      }
    } else if (final === 'K') {
      const mode = nums[0] ?? 0;
      const start = mode === 0 ? g.col : 0;
      const end = mode === 1 ? Math.min(g.col + 1, this.cols) : this.cols;
      for (let c = start; c < end; c++) row[c] = ' ';
    } else if (final === 'L') {
      for (let i = 0; i < Math.min(p1(1), this.rows - g.row); i++) {
        g.lines.pop();
        g.lines.splice(g.row, 0, blankRow(this.cols));
      }
    } else if (final === 'M') {
      const n = Math.min(p1(1), this.rows - g.row);
      g.lines.splice(g.row, n);
      for (let i = 0; i < n; i++) g.lines.push(blankRow(this.cols));
    } else if (final === 'P') {
      const n = Math.min(p1(1), this.cols - g.col);
      row.splice(g.col, n);
      for (let i = 0; i < n; i++) row.push(' ');
    } else if (final === '@') {
      row.splice(g.col, 0, ...blankRow(Math.min(p1(1), this.cols - g.col)));
      row.length = this.cols;
    } else if (final === 'X') {
      for (let i = 0; i < Math.min(p1(1), this.cols - g.col); i++) row[g.col + i] = ' ';
    } else if (final === 'S') this.scrollUp(g, p1(1));
    else if (final === 'T') this.scrollDown(g, p1(1));
    else if (final === 's') {
      g.savedRow = g.row;
      g.savedCol = g.col;
    } else if (final === 'u') {
      g.row = Math.min(g.savedRow, this.rows - 1);
      g.col = Math.min(g.savedCol, this.cols - 1);
    }
  }

  private finishOsc(delta: VtFeedDelta): void {
    const raw = this.oscBuf;
    const dropped = this.oscDropped;
    this.oscBuf = '';
    this.oscDropped = false;
    if (dropped || !raw) return;
    const semi = raw.indexOf(';');
    if (semi < 0) return;
    const code = raw.slice(0, semi);
    const payload = raw.slice(semi + 1);

    if (code === '0' || code === '2') {
      const next = clampField(payload);
      if (next !== this.title) {
        this.title = next;
        delta.titleChanged = next;
      }
    } else if (code === '7') {
      const cwd = parseOsc7Cwd(payload);
      if (cwd) this.cwdReported = true;
      if (cwd && cwd !== this.cwd) {
        this.cwd = cwd;
        delta.cwdChanged = cwd;
      }
    } else if (code === '7501') {
      const parsed = parseOsc7501(payload);
      if (parsed) this.applyStatus(parsed, delta);
    }
  }

  private applyStatus(parsed: ParsedOsc7501, delta: VtFeedDelta): void {
    const prevState = this._status?.state ?? '';
    this._reported = true;
    this._statusMs = Date.now();
    if (parsed.scope) {
      if (parsed.clear || !parsed.status) delete this._records[parsed.scope];
      else {
        if (!(parsed.scope in this._records) && Object.keys(this._records).length >= MAX_STATUS_RECORDS) {
          const oldest = Object.keys(this._records)[0];
          if (oldest) delete this._records[oldest];
        }
        this._records[parsed.scope] = parsed.status;
      }
    } else if (parsed.clear || !parsed.status) {
      this._status = null;
    } else {
      this._status = parsed.status;
      if (parsed.status.state === 'done' && prevState !== 'done') this._turn++;
    }
    delta.statusChanged = this.statusSnapshot();
  }

  /** Visible screen lines joined by `\n`, each line right-trimmed. */
  screenText(): string {
    const lines = this.active().lines.map(trimLine);
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }

  /** Screen text optionally preceded by up to `historyLines` from scrollback. */
  readText(historyLines?: number): string {
    const screen = this.screenText();
    if (!historyLines || historyLines <= 0 || this.alt !== null || this.scrollback.length === 0) return screen;
    const hist = this.scrollback.slice(this.scrollback.length - Math.min(Math.trunc(historyLines), this.scrollback.length)).join('\n');
    return screen ? `${hist}\n${screen}` : hist;
  }

  /** Builds a `hc`-compatible initial paint (`CAN`, replay bytes, title, `paint_end`, OSC 7501). */
  buildInitialPaint(rawBytes: Buffer, titleFallback: string, history?: number): Buffer {
    const parts: Buffer[] = [Buffer.from([0x18])];
    if (rawBytes.length > 0) parts.push(rawBytes);
    else {
      const text = this.readText(history);
      if (text) parts.push(Buffer.from(text.replace(/\n/g, '\r\n'), 'utf8'));
    }
    const title = this.title || titleFallback;
    if (title) parts.push(Buffer.from(`\x1b]2;${title}\x07`, 'utf8'));
    parts.push(Buffer.from(this.win32InputMode ? '\x1b[?9001h' : '\x1b[?9001l', 'utf8'));
    if (this._reported && this._status?.state) {
      const kvs = [`state=${this._status.state}`];
      if (this._status.app) kvs.push(`app=${this._status.app}`);
      if (this._status.title) kvs.push(`title=${this._status.title}`);
      if (this._status.msg) kvs.push(`msg=${this._status.msg}`);
      parts.push(Buffer.from(`\x1b]7501;${kvs.join(';')}\x1b\\`, 'utf8'));
    }
    return Buffer.concat(parts);
  }
}

function linuxCmdline(pid: number): string[] | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return null;
    const parts = raw.toString('utf8').split('\0');
    while (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

function linuxTpgid(pid: number): number | null {
  try {
    const s = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = s.lastIndexOf(')');
    if (close < 0) return null;
    const tpgid = Number(
      s
        .slice(close + 1)
        .trim()
        .split(/\s+/)[5],
    );
    return Number.isInteger(tpgid) && tpgid > 0 ? tpgid : null;
  } catch {
    return null;
  }
}

/** Resolves the terminal's current foreground process safely via `sys/proc.ts`
 * (and `/proc` on Linux). Returns `null` when unavailable. */
export function resolveForeground(
  rootPid: number | null | undefined,
  fallbackCwd: string,
  fallbackArgv: string[] | null = null,
): Foreground | null {
  if (!rootPid || rootPid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const tpgid = linuxTpgid(rootPid);
      const fgPid = tpgid && parentOf(tpgid) ? tpgid : rootPid;
      const info = parentOf(fgPid);
      if (!info) return null;
      const argv = linuxCmdline(fgPid) ?? (fgPid === rootPid ? fallbackArgv : [info.name]);
      let cwd = fallbackCwd;
      try {
        cwd = readlinkSync(`/proc/${fgPid}/cwd`);
      } catch {
        // keep fallbackCwd
      }
      return { pid: fgPid, name: info.name, argv, cwd };
    }
    if (process.platform === 'darwin') {
      // The leader of the terminal's foreground process group, as herdr-core
      // reports it: a shell's job, else the program the terminal runs (not
      // a short-lived child of it, such as a script's sleep).
      const root = parentOf(rootPid);
      if (!root) return null;
      const tpgid = tpgidOf(rootPid);
      const leader = tpgid !== null ? parentOf(tpgid) : null;
      const fgPid = tpgid !== null && leader ? tpgid : rootPid;
      const fgName = (fgPid === rootPid ? root : leader!).name;
      const argv =
        argvOf(fgPid) ?? (fgPid === rootPid && fallbackArgv?.length ? [...fallbackArgv] : [fgName || basename(fallbackArgv?.[0] ?? '')]);
      return { pid: fgPid, name: fgName, argv, cwd: cwdOf(fgPid) ?? fallbackCwd };
    }
  } catch {
    return null;
  }
  return null;
}

/** The working directory of a terminal's program (the shell): Linux's
 * /proc/<pid>/cwd, macOS's libproc; null when it cannot be read. */
export function processCwd(pid: number | null | undefined): string | null {
  if (!pid || pid <= 0) return null;
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/cwd`);
    if (process.platform === 'darwin') return cwdOf(pid);
  } catch {
    // gone
  }
  return null;
}

function sameArgv(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Whether two foreground snapshots refer to the same process, argv and directory. */
export const sameForeground = (a: Foreground | null, b: Foreground | null): boolean =>
  !a || !b ? a === b : a.pid === b.pid && a.name === b.name && a.cwd === b.cwd && sameArgv(a.argv, b.argv);
