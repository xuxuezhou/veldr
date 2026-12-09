import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { HUB_BIN } from '../../lib/brand';
import { ByteStreamFramer, FramingError, encodeLengthPrefixed } from './framing';
import { createMemoryTransportPair } from './memory';
import { DIAL_RELAY_MAGIC, canUseSocketOwner, connectSocket, isSocketOwnerOp, listenSocket } from './socket';
import { remoteDialCommand, shQuote, sshControlArgs, sshDialArgs, sshTransport } from './ssh';
import { stdioTransport } from './stdio';
import { MIN_MAX_MESSAGE, isSinglePipe } from './transport';

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('L0 ByteStreamFramer', () => {
  test('reassembles messages across arbitrary chunk splits and enforces maxMessage', () => {
    const framer = new ByteStreamFramer(MIN_MAX_MESSAGE);
    const m1 = Buffer.from('hello');
    const m2 = new Uint8Array(0);
    const m3 = Uint8Array.from({ length: 1200 }, (_, i) => i & 0xff);
    const wire = Buffer.concat([encodeLengthPrefixed(m1), encodeLengthPrefixed(m2), encodeLengthPrefixed(m3)]);

    const got: Uint8Array[] = [];
    // Feed byte-by-byte to stress split 4-byte length headers and split payloads
    for (let i = 0; i < wire.length; i++) {
      framer.push(wire.subarray(i, i + 1), (m) => got.push(m.slice()));
    }
    expect(got.length).toBe(3);
    expect(toHex(got[0]!)).toBe(toHex(m1));
    expect(got[1]!.byteLength).toBe(0);
    expect(toHex(got[2]!)).toBe(toHex(m3));

    // Length header exceeding maxMessage throws FramingError
    const bad = Buffer.alloc(4);
    bad.writeUInt32BE(MIN_MAX_MESSAGE + 1, 0);
    expect(() => framer.push(bad, () => {})).toThrow(FramingError);
  });
});

describe('L0 stdio transport', () => {
  test('exchanges messages bidirectionally as a single-pipe transport', async () => {
    const a2b = new PassThrough();
    const b2a = new PassThrough();
    const a = stdioTransport(b2a, a2b);
    const b = stdioTransport(a2b, b2a);

    expect(a.kind).toBe('stdio');
    expect(a.maxMessage).toBeGreaterThanOrEqual(MIN_MAX_MESSAGE);
    expect(isSinglePipe(a)).toBe(true);
    expect(a.lanes.control).toBe(a.lanes.events);
    expect(a.lanes.events).toBe(a.lanes.bulk);

    const gotB: string[] = [];
    const gotA: string[] = [];
    b.lanes.control.onMessage((m) => gotB.push(Buffer.from(m).toString()));
    a.lanes.control.onMessage((m) => gotA.push(Buffer.from(m).toString()));

    a.lanes.control.send(Buffer.from('ping'));
    b.lanes.bulk.send(Buffer.from('pong'));

    await new Promise((r) => setTimeout(r, 10));
    expect(gotB).toEqual(['ping']);
    expect(gotA).toEqual(['pong']);

    let closedA = '';
    a.onClose((r) => (closedA = r));
    b2a.end();
    await new Promise((r) => setTimeout(r, 10));
    expect(closedA).not.toBe('');
  });
});

describe('L0 socket transport & socket-owner scope', () => {
  test('socket-owner is strictly limited to pair and devices on direct non-relayed client.sock', () => {
    expect(isSocketOwnerOp('pair')).toBe(true);
    expect(isSocketOwnerOp('devices')).toBe(true);
    expect(isSocketOwnerOp('request')).toBe(false);
    expect(isSocketOwnerOp('dial')).toBe(false);
    expect(isSocketOwnerOp('vault')).toBe(false);

    // Direct local client.sock: allowed for pair & devices only
    expect(canUseSocketOwner({ kind: 'socket', relayed: false, encrypted: false }, 'pair')).toBe(true);
    expect(canUseSocketOwner({ kind: 'socket', relayed: false, encrypted: false }, 'devices')).toBe(true);
    expect(canUseSocketOwner({ kind: 'socket', relayed: false, encrypted: false }, 'terminal')).toBe(false);

    // Relayed via `<slug> dial`: socket-owner ALWAYS denied
    expect(canUseSocketOwner({ kind: 'socket', relayed: true, encrypted: false }, 'pair')).toBe(false);
    expect(canUseSocketOwner({ kind: 'socket', relayed: true, encrypted: false }, 'devices')).toBe(false);

    // Noise-encrypted session over socket or ssh or memory: socket-owner ALWAYS denied
    expect(canUseSocketOwner({ kind: 'socket', relayed: false, encrypted: true }, 'pair')).toBe(false);
    expect(canUseSocketOwner({ kind: 'ssh', relayed: false, encrypted: true }, 'pair')).toBe(false);
    expect(canUseSocketOwner({ kind: 'memory', relayed: false, encrypted: true }, 'devices')).toBe(false);
    expect(canUseSocketOwner({ kind: 'stdio', relayed: false, encrypted: false }, 'pair')).toBe(false);
  });

  test.skipIf(process.platform === 'win32')(
    'Unix socket enforces 0600 permissions and distinguishes direct vs dial-relayed connections',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'hl-s-'));
      const sockPath = join(dir, 'c.sock');
      try {
        const connections: Array<{ relayed: boolean; socketOwner: boolean; msgs: string[] }> = [];
        const srv = await listenSocket(
          sockPath,
          (t, info) => {
            const rec = { relayed: info.relayed, socketOwner: info.socketOwner, msgs: [] as string[] };
            connections.push(rec);
            t.lanes.control.onMessage((m) => {
              rec.msgs.push(Buffer.from(m).toString());
              t.lanes.control.send(Buffer.from(info.socketOwner ? 'owner-ok' : 'relayed-ok'));
            });
          },
          { detectRelay: true },
        );

        try {
          expect(statSync(sockPath).mode & 0o777).toBe(0o600);

          // Direct local connection -> socketOwner = true
          const direct = await connectSocket(sockPath);
          const directReply = new Promise<string>((r) => direct.lanes.control.onMessage((m) => r(Buffer.from(m).toString())));
          direct.lanes.control.send(Buffer.from('pair-req'));
          expect(await directReply).toBe('owner-ok');
          direct.close();

          // Dial-relayed connection -> sends DIAL_RELAY_MAGIC -> socketOwner = false
          const relayed = await connectSocket(sockPath, { relayed: true });
          const relayedReply = new Promise<string>((r) => relayed.lanes.control.onMessage((m) => r(Buffer.from(m).toString())));
          relayed.lanes.control.send(Buffer.from('noise-m1'));
          expect(await relayedReply).toBe('relayed-ok');
          relayed.close();

          expect(connections.length).toBe(2);
          expect(connections[0]).toEqual({ relayed: false, socketOwner: true, msgs: ['pair-req'] });
          expect(connections[1]).toEqual({ relayed: true, socketOwner: false, msgs: ['noise-m1'] });
          expect(DIAL_RELAY_MAGIC[0]).toBe(0x48);
        } finally {
          await srv.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('L0 ssh transport', () => {
  test('builds safe ssh arguments with ControlMaster, -- separator, and instance quoting', () => {
    const args = sshDialArgs({ target: 'dev@box.example', instance: 'lab-1', controlDir: '/tmp/ctl' });
    expect(args[0]).toBe('-T');
    expect(args).toContain('ControlMaster=auto');
    expect(args).toContain(`ControlPath=${join('/tmp/ctl', '%C')}`);
    expect(args).toContain('ControlPersist=600');
    expect(args).toContain('BatchMode=yes');
    expect(args).toContain('NumberOfPasswordPrompts=0');
    // Nothing forwarded: neither the agent, nor the display, nor the configuration's ports.
    for (const opt of ['ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes']) {
      expect(args[args.indexOf(opt) - 1]).toBe('-o');
    }
    const sep = args.indexOf('--');
    expect(sep).toBeGreaterThan(0);
    expect(args[sep + 1]).toBe('dev@box.example');
    expect(args[sep + 2]).toContain(`${HUB_BIN}`);
    expect(args[sep + 2]).toContain('dial --instance');
    expect(args[sep + 2]).toContain('lab-1');
    expect(args[sep + 2]).toContain('BUN_OPTIONS');

    // Without controlDir / instance
    const plain = sshControlArgs({ batch: false });
    expect(plain).not.toContain('ControlMaster=auto');
    expect(plain).toEqual(expect.arrayContaining(['ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes']));
    expect(plain).toContain('BatchMode=no');
    expect(remoteDialCommand({ bin: 'custom-bin' })).toContain(`exec 'custom-bin' dial`);
    expect(remoteDialCommand({ bin: 'custom-bin' })).not.toContain('--instance');

    // Rejects invalid target / instance
    expect(() => sshDialArgs({ target: 'bad\nhost' })).toThrow();
    expect(() => remoteDialCommand({ instance: 'BAD_INST' })).toThrow();
    expect(shQuote("a'b")).toBe(`'a'"'"'b'`);
  });

  test.skipIf(process.platform === 'win32')('spawns ssh process, exchanges length-prefixed frames, and captures stderr', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-ssh-'));
    const fakeSsh = join(dir, 'fake-ssh.sh');
    // Fake ssh echoes stdin to stdout and emits a diagnostic line on stderr.
    writeFileSync(fakeSsh, '#!/bin/sh\necho "fake-ssh-ready" >&2\nexec cat\n');
    chmodSync(fakeSsh, 0o700);
    try {
      const stderrLines: string[] = [];
      const t = sshTransport({
        sshBin: fakeSsh,
        target: 'test-host',
        onStderr: (line) => stderrLines.push(line),
      });
      expect(t.kind).toBe('ssh');
      expect(isSinglePipe(t)).toBe(true);

      const echoed = new Promise<string>((r) => t.lanes.control.onMessage((m) => r(Buffer.from(m).toString())));
      t.lanes.control.send(Buffer.from('hello-over-ssh'));
      expect(await echoed).toBe('hello-over-ssh');
      t.close();
      await new Promise((r) => setTimeout(r, 30));
      expect(stderrLines).toContain('fake-ssh-ready');
      expect(t.stderrTail()).toContain('fake-ssh-ready');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('L0 memory transport (DataChannel simulation)', () => {
  test('provides 3 independent lanes, enforces maxMessage, supports out-of-order delivery & bufferedAmount backpressure', () => {
    const { client, server, link } = createMemoryTransportPair({
      maxMessage: 65536,
      highWaterMark: 1000,
      lowWaterMark: 400,
      manualDelivery: true,
    });

    expect(client.kind).toBe('memory');
    expect(isSinglePipe(client)).toBe(false);
    expect(client.lanes.control).not.toBe(client.lanes.events);
    expect(client.lanes.events).not.toBe(client.lanes.bulk);

    // Enforces maxMessage <= 64 KiB
    expect(() => client.lanes.bulk.send(new Uint8Array(65537))).toThrow(RangeError);

    const received: Array<[string, number]> = [];
    server.lanes.control.onMessage((m) => received.push(['control', m.byteLength]));
    server.lanes.events.onMessage((m) => received.push(['events', m.byteLength]));
    server.lanes.bulk.onMessage((m) => received.push(['bulk', m.byteLength]));

    let drained = 0;
    client.lanes.bulk.onDrain(() => drained++);

    // Fill bulk lane past highWaterMark (1000)
    expect(client.lanes.bulk.send(new Uint8Array(600))).toBe(true);
    expect(client.lanes.bulk.send(new Uint8Array(600))).toBe(false);
    expect(link.bufferedAmount('client', 'bulk')).toBe(1200);

    // Control and events lanes remain unblocked!
    expect(client.lanes.control.send(new Uint8Array(10))).toBe(true);
    expect(client.lanes.events.send(new Uint8Array(20))).toBe(true);

    // Deliver out-of-order across lanes: bulk -> events -> control -> bulk
    expect(link.deliverNext('client', 'bulk')).toBe(true); // buffered = 600 (> lowWaterMark 400, no drain yet)
    expect(drained).toBe(0);
    expect(link.deliverNext('client', 'events')).toBe(true);
    expect(link.deliverNext('client', 'control')).toBe(true);
    expect(link.deliverNext('client', 'bulk')).toBe(true); // buffered = 0 (<= 400 -> drain fires!)
    expect(drained).toBe(1);

    expect(received).toEqual([
      ['bulk', 600],
      ['events', 20],
      ['control', 10],
      ['bulk', 600],
    ]);
  });
});
