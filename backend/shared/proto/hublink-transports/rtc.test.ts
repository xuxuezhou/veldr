import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { copyFileSync, chmodSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';

import { extended } from '../../testdata/extended.ts';
import { RtcHelperManager, RtcTransportError, type RtcChildProcess, type RtcIceRestartEvent } from './rtc.ts';
import {
  decodeBackpressureAmount,
  encodeBackpressureAmount,
  encodeRtcCommand,
  encodeRtcData,
  encodeRtcEvent,
  encodeRtcFrame,
  RTC_PROTOCOL_VERSION,
  RtcFrameDecoder,
  RtcFrameType,
  RtcFramingError,
  RtcLaneId,
  type RtcCommand,
  type RtcEvent,
  type RtcStdioFrame,
} from './rtcProto.ts';
import { isSinglePipe, MIN_MAX_MESSAGE } from './transport.ts';

interface FakeHelperRig {
  readonly proc: RtcChildProcess;
  readonly stdin: PassThrough;
  readonly receivedFrames: RtcStdioFrame[];
  readonly receivedCmds: Array<{ sid: number; cmd: RtcCommand }>;
  readonly receivedData: Array<{ sid: number; lane: number; payload: Uint8Array }>;
  emitEvent(sid: number, ev: RtcEvent): void;
  emitData(sid: number, lane: number, payload: Uint8Array): void;
  emitPause(sid: number, lane: number, buffered: number): void;
  emitDrain(sid: number, lane: number, buffered: number): void;
  crash(code?: number, signal?: NodeJS.Signals | null): void;
  readonly killSignals: Array<NodeJS.Signals | number | undefined>;
}

/** Deterministic in-process mock of the Go/Pion rtc-transport stdio helper. */
function createFakeHelper(opts: { autoRespond?: boolean; maxMessage?: number; highWaterMarkStdin?: number } = {}): FakeHelperRig {
  const autoRespond = opts.autoRespond ?? true;
  const maxMessage = opts.maxMessage ?? 131072;
  const stdin = new PassThrough({ highWaterMark: opts.highWaterMarkStdin ?? 16 * 1024 });
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  const receivedFrames: RtcStdioFrame[] = [];
  const receivedCmds: Array<{ sid: number; cmd: RtcCommand }> = [];
  const receivedData: Array<{ sid: number; lane: number; payload: Uint8Array }> = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  let exited = false;
  let restartGen = 0;

  const fireExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    exited = true;
    stdout.end();
    stderr.end();
    for (const fn of exitListeners.splice(0)) fn(code, signal);
  };

  const emitEvent = (sid: number, ev: RtcEvent) => {
    if (exited) return;
    stdout.write(encodeRtcEvent(sid, ev));
  };
  const emitData = (sid: number, lane: number, payload: Uint8Array) => {
    if (exited) return;
    stdout.write(encodeRtcData(sid, lane as 0 | 1 | 2 | 3, payload));
  };
  const emitPause = (sid: number, lane: number, buffered: number) => {
    if (exited) return;
    stdout.write(encodeRtcFrame({ type: RtcFrameType.Pause, lane, sid, body: encodeBackpressureAmount(buffered) }));
  };
  const emitDrain = (sid: number, lane: number, buffered: number) => {
    if (exited) return;
    stdout.write(encodeRtcFrame({ type: RtcFrameType.Drain, lane, sid, body: encodeBackpressureAmount(buffered) }));
  };

  const decoder = new RtcFrameDecoder();
  stdin.on('data', (chunk: Buffer) => {
    decoder.push(chunk, (frame) => {
      receivedFrames.push(frame);
      if (frame.type === RtcFrameType.Data) {
        receivedData.push({ sid: frame.sid, lane: frame.lane, payload: Buffer.from(frame.body) });
        return;
      }
      if (frame.type !== RtcFrameType.Cmd) return;
      const cmd = JSON.parse(Buffer.from(frame.body).toString('utf8')) as RtcCommand;
      receivedCmds.push({ sid: frame.sid, cmd });
      if (!autoRespond) return;

      switch (cmd.op) {
        case 'shutdown':
          fireExit(0, null);
          break;
        case 'init':
          emitEvent(frame.sid, { op: 'ack', opRef: 'init' });
          break;
        case 'createOffer':
          emitEvent(frame.sid, { op: 'sdp', type: 'offer', sdp: 'v=0\r\na=ice-ufrag:init1\r\n' });
          break;
        case 'createAnswer':
          emitEvent(frame.sid, { op: 'sdp', type: 'answer', sdp: 'v=0\r\na=ice-ufrag:ans1\r\n' });
          break;
        case 'setRemoteDescription':
          emitEvent(frame.sid, { op: 'ack', opRef: 'setRemoteDescription' });
          if (cmd.type === 'answer' && restartGen > 0) {
            emitEvent(frame.sid, { op: 'iceRestart', phase: 'completed', generation: restartGen });
          } else {
            emitEvent(frame.sid, {
              op: 'open',
              maxMessage,
              lanes: ['control', 'events', 'bulk', 'media'],
              media: true,
            });
          }
          break;
        case 'iceRestart':
          restartGen++;
          emitEvent(frame.sid, { op: 'iceRestart', phase: 'started', generation: restartGen });
          emitEvent(frame.sid, {
            op: 'sdp',
            type: 'offer',
            sdp: `v=0\r\na=ice-ufrag:restart${restartGen}\r\n`,
            iceRestart: true,
          });
          break;
        case 'close':
          emitEvent(frame.sid, { op: 'closed', reason: cmd.reason ?? 'closed' });
          break;
        case 'addIceCandidate':
          break;
      }
    });
  });

  stdin.on('end', () => {
    fireExit(0, null);
  });

  const proc: RtcChildProcess = {
    stdin,
    stdout,
    stderr,
    kill(signal) {
      killSignals.push(signal);
      fireExit(null, typeof signal === 'string' ? signal : 'SIGTERM');
      return true;
    },
    onExit(fn) {
      if (exited) {
        queueMicrotask(() => fn(0, null));
        return;
      }
      exitListeners.push(fn);
    },
  };

  // Emit ready event asynchronously as the Go binary does on startup.
  queueMicrotask(() => {
    emitEvent(0, { op: 'ready', protocol: RTC_PROTOCOL_VERSION, version: '0.1.0-test', maxFrame: 1 << 20 });
  });

  return {
    proc,
    stdin,
    receivedFrames,
    receivedCmds,
    receivedData,
    emitEvent,
    emitData,
    emitPause,
    emitDrain,
    crash(code = 1, signal = null) {
      fireExit(code, signal);
    },
    killSignals,
  };
}

describe('rtcProto binary stdio framing', () => {
  test('roundtrips all frame types across arbitrary chunk boundaries', () => {
    const frames: RtcStdioFrame[] = [
      { type: RtcFrameType.Cmd, lane: 0, sid: 1, body: Buffer.from('{"op":"init","role":"offerer"}') },
      { type: RtcFrameType.Event, lane: 0, sid: 0, body: Buffer.from('{"op":"ready","protocol":1}') },
      { type: RtcFrameType.Data, lane: RtcLaneId.Control, sid: 42, body: new Uint8Array([1, 2, 3, 4]) },
      { type: RtcFrameType.Data, lane: RtcLaneId.Media, sid: 42, body: Buffer.alloc(65536, 0xcd) },
      { type: RtcFrameType.Pause, lane: RtcLaneId.Bulk, sid: 42, body: encodeBackpressureAmount(1048576) },
      { type: RtcFrameType.Drain, lane: RtcLaneId.Bulk, sid: 42, body: encodeBackpressureAmount(8192) },
    ];

    const wire = Buffer.concat(frames.map((f) => encodeRtcFrame(f)));
    const decoder = new RtcFrameDecoder();
    const out: RtcStdioFrame[] = [];

    // Feed 1 byte at a time for first 40 bytes, then irregular chunks.
    for (let i = 0; i < Math.min(40, wire.length); i++) {
      decoder.push(wire.subarray(i, i + 1), (f) => out.push(f));
    }
    let pos = 40;
    const step = 137;
    while (pos < wire.length) {
      decoder.push(wire.subarray(pos, Math.min(wire.length, pos + step)), (f) => out.push(f));
      pos += step;
    }

    expect(decoder.pendingBytes).toBe(0);
    expect(out.length).toBe(frames.length);
    for (let i = 0; i < frames.length; i++) {
      expect(out[i]!.type).toBe(frames[i]!.type);
      expect(out[i]!.lane).toBe(frames[i]!.lane);
      expect(out[i]!.sid).toBe(frames[i]!.sid);
      expect(Buffer.from(out[i]!.body).equals(Buffer.from(frames[i]!.body))).toBe(true);
    }
    expect(decodeBackpressureAmount(out[4]!.body)).toBe(1048576);
    expect(decodeBackpressureAmount(out[5]!.body)).toBe(8192);
  });

  test('rejects malformed frames (too short, too large, unknown type, invalid lane)', () => {
    const tooShort = Buffer.alloc(4);
    tooShort.writeUInt32BE(5, 0);
    expect(() => new RtcFrameDecoder().push(tooShort, () => {})).toThrow(RtcFramingError);

    const tooLarge = Buffer.alloc(4);
    tooLarge.writeUInt32BE(6 + (1 << 20) + 1, 0);
    expect(() => new RtcFrameDecoder().push(tooLarge, () => {})).toThrow(RtcFramingError);

    const unknownType = Buffer.alloc(10);
    unknownType.writeUInt32BE(6, 0);
    unknownType[4] = 0x7f;
    expect(() => new RtcFrameDecoder().push(unknownType, () => {})).toThrow(RtcFramingError);

    const badLane = Buffer.alloc(10);
    badLane.writeUInt32BE(6, 0);
    badLane[4] = RtcFrameType.Data;
    badLane[5] = 4;
    expect(() => new RtcFrameDecoder().push(badLane, () => {})).toThrow(RtcFramingError);

    expect(() => decodeBackpressureAmount(new Uint8Array([1, 2, 3]))).toThrow(RtcFramingError);
  });

  test('encodes exact Go-compatible wire header layout', () => {
    const cmdBuf = encodeRtcCommand(7, { op: 'close', reason: 'bye' });
    const totalLen = cmdBuf.readUInt32BE(0);
    expect(totalLen).toBe(cmdBuf.length - 4);
    expect(cmdBuf[4]).toBe(0x01);
    expect(cmdBuf[5]).toBe(0);
    expect(cmdBuf.readUInt32BE(6)).toBe(7);
    expect(JSON.parse(cmdBuf.subarray(10).toString('utf8'))).toEqual({ op: 'close', reason: 'bye' });
  });
});

describe('RtcHelperManager & RtcTransport', () => {
  test('spawns helper lazily only when remote capability is enabled', async () => {
    let spawnCount = 0;
    const manager = new RtcHelperManager({
      enabled: false,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        spawnCount++;
        return createFakeHelper().proc;
      },
    });

    expect(manager.isRunning).toBe(false);
    expect(spawnCount).toBe(0);

    await expect(manager.openSession({ role: 'offerer' })).rejects.toMatchObject({
      name: 'RtcTransportError',
      code: 'remote_disabled',
    });
    expect(spawnCount).toBe(0);

    // Enabling still does NOT eagerly spawn until a session is requested.
    await manager.setEnabled(true);
    expect(manager.isRunning).toBe(false);
    expect(spawnCount).toBe(0);

    const transport = await manager.openSession({ role: 'offerer' });
    expect(spawnCount).toBe(1);
    expect(manager.isRunning).toBe(true);
    expect(transport.kind).toBe('rtc');
    expect(isSinglePipe(transport)).toBe(false);
    expect(transport.media).toBeDefined();

    // Disabling cleanly shuts down helper and closes active session.
    let closeReason = '';
    transport.onClose((r) => {
      closeReason = r;
    });
    await manager.setEnabled(false);
    expect(manager.isRunning).toBe(false);
    expect(closeReason).toBe('remote_disabled');
  });

  test('exposes 3 ordered lanes + optional media lane and negotiates SCTP maxMessage', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ maxMessage: 131072 });
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer', enableMedia: true });
    const offer = await t.createOffer();
    expect(offer.type).toBe('offer');
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    const openInfo = await t.waitForOpen(2000);

    expect(openInfo.maxMessage).toBe(131072);
    expect(openInfo.media).toBe(true);
    expect(t.maxMessage).toBe(131072);
    expect(t.lanes.control).not.toBe(t.lanes.events);
    expect(t.lanes.events).not.toBe(t.lanes.bulk);
    expect(t.media).toBeDefined();

    // Pre-handler buffering works and delivers in order upon registration.
    rig.emitData(t.sid, RtcLaneId.Control, Buffer.from('ctrl-1'));
    rig.emitData(t.sid, RtcLaneId.Events, Buffer.from('evt-1'));
    rig.emitData(t.sid, RtcLaneId.Bulk, Buffer.from('bulk-1'));
    rig.emitData(t.sid, RtcLaneId.Media, Buffer.from('frame-1'));
    await new Promise((r) => setTimeout(r, 10));

    const got: Record<string, string[]> = { control: [], events: [], bulk: [], media: [] };
    t.lanes.control.onMessage((m) => got.control!.push(Buffer.from(m).toString('utf8')));
    t.lanes.events.onMessage((m) => got.events!.push(Buffer.from(m).toString('utf8')));
    t.lanes.bulk.onMessage((m) => got.bulk!.push(Buffer.from(m).toString('utf8')));
    t.media!.onMessage((m) => got.media!.push(Buffer.from(m).toString('utf8')));

    expect(got).toEqual({
      control: ['ctrl-1'],
      events: ['evt-1'],
      bulk: ['bulk-1'],
      media: ['frame-1'],
    });

    // Rejects messages exceeding negotiated maxMessage.
    expect(() => t.lanes.bulk.send(new Uint8Array(131073))).toThrow(RtcTransportError);

    // Sending valid payloads on all 4 lanes writes matching DATA frames to helper stdin.
    expect(t.lanes.control.send(Buffer.from('c'))).toBe(true);
    expect(t.lanes.events.send(Buffer.from('e'))).toBe(true);
    expect(t.lanes.bulk.send(Buffer.from('b'))).toBe(true);
    expect(t.media!.send(Buffer.from('m'))).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(rig.receivedData.map((d) => [d.lane, Buffer.from(d.payload).toString('utf8')])).toEqual([
      [RtcLaneId.Control, 'c'],
      [RtcLaneId.Events, 'e'],
      [RtcLaneId.Bulk, 'b'],
      [RtcLaneId.Media, 'm'],
    ]);

    await manager.shutdown();
  });

  test('handles per-lane PAUSE/DRAIN backpressure without blocking sibling lanes', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper();
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer' });
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await t.waitForOpen(2000);

    let bulkDrains = 0;
    let controlDrains = 0;
    t.lanes.bulk.onDrain(() => bulkDrains++);
    t.lanes.control.onDrain(() => controlDrains++);

    // Helper signals backpressure on bulk lane only.
    rig.emitPause(t.sid, RtcLaneId.Bulk, 1048576);
    await new Promise((r) => setTimeout(r, 10));

    expect(t.lanes.bulk.send(Buffer.from('chunk-1'))).toBe(false);
    // Sibling control lane remains completely unblocked!
    expect(t.lanes.control.send(Buffer.from('urgent-ctrl'))).toBe(true);

    // Helper signals bulk lane drained below low-water mark.
    rig.emitDrain(t.sid, RtcLaneId.Bulk, 4096);
    await new Promise((r) => setTimeout(r, 10));

    expect(bulkDrains).toBe(1);
    expect(controlDrains).toBe(0);
    expect(t.lanes.bulk.send(Buffer.from('chunk-2'))).toBe(true);

    await manager.shutdown();
  });

  test('waits for both local stdin pipe drain and helper DRAIN before emitting lane onDrain', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ highWaterMarkStdin: 64 });
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer' });
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await t.waitForOpen(2000);

    let drains = 0;
    t.lanes.bulk.onDrain(() => drains++);

    // Pause reading from fake stdin so writes fill the 64-byte stream buffer and return false.
    rig.stdin.pause();
    rig.emitPause(t.sid, RtcLaneId.Bulk, 256 * 1024);
    await new Promise((r) => setTimeout(r, 10));

    let returnedFalse = false;
    for (let i = 0; i < 8; i++) {
      if (!t.lanes.bulk.send(Buffer.alloc(128, 0xaa))) {
        returnedFalse = true;
      }
    }
    expect(returnedFalse).toBe(true);

    // Helper sends DRAIN while stdin pipe is STILL paused -> lane must NOT drain yet.
    rig.emitDrain(t.sid, RtcLaneId.Bulk, 0);
    await new Promise((r) => setTimeout(r, 10));
    expect(drains).toBe(0);

    // Resuming stdin drains the pipe -> now onDrain fires cleanly.
    rig.stdin.resume();
    await new Promise((r) => setTimeout(r, 20));
    expect(drains).toBe(1);

    await manager.shutdown();
  });

  test('executes in-process ICE restart transparently without closing L0 transport', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper();
        return rig.proc;
      },
    });

    const t = await manager.openSession({ role: 'offerer' });
    let closeCalls = 0;
    t.onClose(() => closeCalls++);

    const restartEvents: RtcIceRestartEvent[] = [];
    t.onIceRestart((ev) => restartEvents.push(ev));

    const received: string[] = [];
    t.lanes.control.onMessage((m) => received.push(Buffer.from(m).toString('utf8')));

    await t.createOffer();
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await t.waitForOpen(2000);

    rig.emitData(t.sid, RtcLaneId.Control, Buffer.from('before'));
    await new Promise((r) => setTimeout(r, 10));

    // Trigger ICE restart; answer completes restart without closing Transport.
    const restartOffer = await t.iceRestart();
    expect(restartOffer.type).toBe('offer');
    expect(restartOffer.iceRestart).toBe(true);
    await t.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await new Promise((r) => setTimeout(r, 10));

    expect(closeCalls).toBe(0);
    expect(t.iceRestartCount).toBe(1);
    expect(restartEvents.map((e) => e.phase)).toEqual(['started', 'completed']);

    // Existing onMessage handler continues receiving seamlessly post-restart.
    rig.emitData(t.sid, RtcLaneId.Control, Buffer.from('after'));
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toEqual(['before', 'after']);

    await manager.shutdown();
  });

  test('enforces maxSessions, recovers from helper crash, and honors idle shutdown', async () => {
    const rigs: FakeHelperRig[] = [];
    const manager = new RtcHelperManager({
      enabled: true,
      maxSessions: 2,
      idleTimeoutMs: 40,
      spawnProcess: () => {
        const rig = createFakeHelper();
        rigs.push(rig);
        return rig.proc;
      },
    });

    const s1 = await manager.openSession({ role: 'offerer' });
    const s2 = await manager.openSession({ role: 'answerer' });
    await expect(manager.openSession({ role: 'offerer' })).rejects.toMatchObject({
      code: 'max_sessions_reached',
    });

    // Unexpected helper exit closes all active sessions and allows lazy respawn.
    const reasons: string[] = [];
    s1.onClose((r) => reasons.push(r));
    s2.onClose((r) => reasons.push(r));
    rigs[0]!.crash(137, null);
    await new Promise((r) => setTimeout(r, 15));

    expect(reasons).toEqual(['helper_exited:137', 'helper_exited:137']);
    expect(manager.isRunning).toBe(false);
    expect(manager.activeSessionCount).toBe(0);

    // Next openSession lazily spawns a fresh helper, and closing it triggers idle teardown.
    const s3 = await manager.openSession({ role: 'offerer' });
    expect(rigs.length).toBe(2);
    expect(manager.isRunning).toBe(true);
    s3.close('done');
    expect(manager.activeSessionCount).toBe(0);

    await new Promise((r) => setTimeout(r, 100));
    expect(manager.isRunning).toBe(false);
  });

  test('rejects open event with negotiated maxMessage below 64 KiB', async () => {
    let rig!: FakeHelperRig;
    const manager = new RtcHelperManager({
      enabled: true,
      idleTimeoutMs: 0,
      spawnProcess: () => {
        rig = createFakeHelper({ autoRespond: false });
        return rig.proc;
      },
    });

    const openP = manager.openSession({ role: 'offerer' });
    await new Promise((r) => setTimeout(r, 10));
    rig.emitEvent(1, { op: 'ack', opRef: 'init' });
    const t = await openP;

    let closeReason = '';
    t.onClose((r) => {
      closeReason = r;
    });
    const waitP = t.waitForOpen(2000);
    rig.emitEvent(t.sid, { op: 'open', maxMessage: MIN_MAX_MESSAGE - 1, lanes: ['control', 'events', 'bulk'] });

    await expect(waitP).rejects.toMatchObject({ code: 'session_closed' });
    expect(closeReason).toBe('max_message_too_small');

    await manager.shutdown();
  });

  extended(
    'end-to-end loopback with real compiled Go/Pion rtc-transport helper (4 lanes + ICE restart)',
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'rtc-helper-it-'));
      const os = process.platform === 'win32' ? 'windows' : process.platform;
      const arch = process.arch === 'x64' ? 'amd64' : process.arch;
      const ext = process.platform === 'win32' ? '.exe' : '';
      const prebuilt = resolve(import.meta.dir, `../../../../dist/native/rtc-${os}-${arch}${ext}`);
      const binPath = join(tmp, `rtc-transport${ext}`);

      try {
        if (existsSync(prebuilt)) {
          // CI artifact downloads strip POSIX execute bits; copy into tmp and chmod +x.
          copyFileSync(prebuilt, binPath);
          if (process.platform !== 'win32') chmodSync(binPath, 0o755);
        } else {
          const buildSh = resolve(import.meta.dir, '../../../../native/build.sh');
          if (process.platform === 'win32') {
            execFileSync('bash', [buildSh, 'host', 'rtc', binPath], { stdio: 'pipe' });
          } else {
            execFileSync(buildSh, ['host', 'rtc', binPath], { stdio: 'pipe' });
          }
        }

        const offerMgr = new RtcHelperManager({
          enabled: true,
          binaryPath: binPath,
          args: ['--allow-loopback'],
          idleTimeoutMs: 0,
        });
        const answerMgr = new RtcHelperManager({
          enabled: true,
          binaryPath: binPath,
          args: ['--allow-loopback'],
          idleTimeoutMs: 0,
        });

        try {
          const offerer = await offerMgr.openSession({ role: 'offerer', enableMedia: true, includeLoopback: true });
          const answerer = await answerMgr.openSession({ role: 'answerer', enableMedia: true, includeLoopback: true });

          offerer.onIceCandidate((c) => answerer.addIceCandidate(c));
          answerer.onIceCandidate((c) => offerer.addIceCandidate(c));

          const offer = await offerer.createOffer();
          await answerer.setRemoteDescription(offer);
          const answer = await answerer.createAnswer();
          await offerer.setRemoteDescription(answer);

          const [openA, openB] = await Promise.all([offerer.waitForOpen(10_000), answerer.waitForOpen(10_000)]);
          expect(openA.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);
          expect(openB.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);

          // Wait for answerer media lane if opened slightly after core 3.
          await new Promise<void>((resolveMedia) => answerer.onMediaReady(() => resolveMedia()));

          // Exchange messages on all 4 lanes.
          const recv = new Promise<string[]>((resolveRecv) => {
            const items: string[] = [];
            const push = (tag: string, m: Uint8Array) => {
              items.push(`${tag}:${Buffer.from(m).toString('utf8')}`);
              if (items.length === 4) resolveRecv(items);
            };
            answerer.lanes.control.onMessage((m) => push('control', m));
            answerer.lanes.events.onMessage((m) => push('events', m));
            answerer.lanes.bulk.onMessage((m) => push('bulk', m));
            answerer.media!.onMessage((m) => push('media', m));
          });

          offerer.lanes.control.send(Buffer.from('c0'));
          offerer.lanes.events.send(Buffer.from('e0'));
          offerer.lanes.bulk.send(Buffer.from('b0'));
          offerer.media!.send(Buffer.from('m0'));

          const items = await recv;
          expect(items.sort()).toEqual(['bulk:b0', 'control:c0', 'events:e0', 'media:m0']);

          // Real in-process ICE restart through the Go/Pion binary.
          let closed = false;
          offerer.onClose(() => {
            closed = true;
          });
          const restartDone = new Promise<void>((resolveRestart) => {
            offerer.onIceRestart((ev) => {
              if (ev.phase === 'completed') resolveRestart();
            });
          });
          const restartOffer = await offerer.iceRestart();
          await answerer.setRemoteDescription(restartOffer);
          const restartAnswer = await answerer.createAnswer();
          await offerer.setRemoteDescription(restartAnswer);
          await restartDone;
          expect(closed).toBe(false);
          expect(offerer.iceRestartCount).toBe(1);

          // Confirm post-restart delivery across the same open Transport.
          const postMsg = new Promise<string>((resolvePost) => {
            offerer.lanes.events.onMessage((m) => resolvePost(Buffer.from(m).toString('utf8')));
          });
          answerer.lanes.events.send(Buffer.from('post-ice-restart-ok'));
          expect(await postMsg).toBe('post-ice-restart-ok');
        } finally {
          await offerMgr.shutdown();
          await answerMgr.shutdown();
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
