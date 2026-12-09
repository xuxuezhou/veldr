import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  bytes as asBytes,
  serveChannel,
  serveRequest,
  type ChannelHead,
  type Port,
  type RequestHead,
} from '../../backend/hosts/desktop/bridge';
import {
  acceptServerSession,
  CancelCode,
  createMemoryTransportPair,
  deriveSessionVerifyKey,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  openClientSession,
  type Hello,
  type HublinkSession,
  type MuxStream,
  type Transport,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
import type { SafeStorage } from './unlockStore';
import {
  cleanupOrphanedHubDirs,
  DEVICE_KEY_FILE,
  DeviceKeyStore,
  formatRemoteAgentNotification,
  HubKeyMismatchError,
  HubsStore,
  parseRevokedCloseReason,
  RemoteHubManager,
  runSystemSshPair,
  type SshPairCommandResult,
} from './hubs';
import { channels } from './bridge';
import { createIpcRouter, type IpcEventLike, type IpcWebContentsLike } from './ipcContract';
import { APP_ORIGIN, remoteHubOrigin } from './origin';
import { hubPartition, HUB_DIR_PREFIX } from './policy';
import { serveRemoteHub } from './protocol';
import { openRelay, relayKey } from './relay';
import { RemoteForwardsManager } from './remoteForwards';
import { AUX_JSON } from '../../backend/shared/proto/hublink/bridgewire';
import { HublinkStreamPort } from '../../backend/shared/proto/hublink/streamport';
import { RemoteWindowRouter, sendHublinkRequest } from './remoteRouter';
import { RemoteVaultRouter } from './remoteVault';
import { proofMac, verifier } from './verify';

function fakeSafeStorage(available = true): SafeStorage {
  const prefix = Buffer.from('ENC:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.concat([prefix, Buffer.from(plain, 'utf8')]),
    decryptString: (buf) => {
      assert.ok(buf.subarray(0, prefix.length).equals(prefix), 'expected encrypted blob');
      return buf.subarray(prefix.length).toString('utf8');
    },
  };
}

function makeServerHello(overrides: Partial<Hello> = {}): Hello {
  return {
    proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
    api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
    caps: ['forward.stream', 'vault.verify.session', 'pair.request'],
    build: 'test-hub-1.0',
    ...overrides,
  };
}

/** Server-side hublink harness speaking the exact wire framing of
 * `backend/kernel/hublink/{bridge,forward,server}.ts` over real Noise IK memory transports. */
interface MockRemoteHub {
  readonly hubId: string;
  readonly keyPair: X25519KeyPair;
  readonly pubkeyHex: string;
  readonly requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
  readonly channels: Array<{ path: string; send: (msg: unknown) => void; close: () => void }>;
  readonly forwardRequests: Array<{ m: string; port: number }>;
  readonly pairRequests: Array<Record<string, unknown>>;
  lastServerSession?: HublinkSession;
  acceptTransport(
    transport: Transport,
    opts?: {
      hello?: Hello;
      authorize?: (peerPub: Uint8Array) => 'normal' | 'pairing' | 'revoked';
      onHttp?: (req: { method: string; path: string; body: string }) => Response | Promise<Response>;
      onForward?: (stream: MuxStream, m: string, port: number) => void;
    },
  ): Promise<HublinkSession>;
}

function createMockRemoteHub(hubId: string): MockRemoteHub {
  const keyPair = generateX25519KeyPair();
  const pubkeyHex = Buffer.from(keyPair.publicKey).toString('hex');
  const requests: MockRemoteHub['requests'] = [];
  const channels: MockRemoteHub['channels'] = [];
  const forwardRequests: MockRemoteHub['forwardRequests'] = [];
  const pairRequests: MockRemoteHub['pairRequests'] = [];

  const mock: MockRemoteHub = {
    hubId,
    keyPair,
    pubkeyHex,
    requests,
    channels,
    forwardRequests,
    pairRequests,
    async acceptTransport(transport, opts) {
      let authMode: 'normal' | 'pairing' = 'normal';
      const serverSession = await acceptServerSession(transport, {
        hello: opts?.hello ?? makeServerHello(),
        staticKeyPair: keyPair,
        lookupDevice: (peerPub) => {
          const decision = opts?.authorize?.(peerPub) ?? 'normal';
          if (decision === 'revoked') return { status: 'revoked', deviceId: 'dev-1' };
          if (decision === 'pairing') {
            authMode = 'pairing';
            return { status: 'unknown', allowPairing: true };
          }
          authMode = 'normal';
          return { status: 'ok', deviceId: 'dev-1' };
        },
        mux: {
          onStream: (stream) => {
            const rawOpen = Buffer.from(stream.openPayload).toString('utf8');
            if (authMode === 'pairing') {
              try {
                const req = JSON.parse(rawOpen) as Record<string, unknown>;
                pairRequests.push(req);
                const reply = {
                  ok: true,
                  hubId,
                  request: {
                    id: 'pr-test-1',
                    pubkey: Buffer.from(serverSession.peerStaticPubKey ?? new Uint8Array(32)).toString('hex'),
                    deviceName: String(req.deviceName ?? 'Desktop'),
                    deviceClass: 'desktop',
                    createdAt: Date.now(),
                    expiresAt: Date.now() + 86_400_000,
                  },
                };
                stream.trySend(Buffer.from(JSON.stringify(reply), 'utf8'), { aux: AUX_JSON });
                stream.end();
              } catch {
                stream.cancel(CancelCode.PROTOCOL_ERROR, 'bad pair request');
              }
              return;
            }

            if (stream.kind === 'request' || stream.kind === 'upload' || stream.kind === 'download') {
              const parsed = JSON.parse(rawOpen) as { t: string; head: RequestHead };
              const port = new HublinkStreamPort('server', stream);
              void serveRequest(port, parsed.head, async (req) => {
                const u = new URL(req.url);
                const body = await req.text();
                const hdrs: Record<string, string> = {};
                req.headers.forEach((v, k) => {
                  hdrs[k] = v;
                });
                requests.push({ method: req.method, path: u.pathname + u.search, headers: hdrs, body });
                if (opts?.onHttp) return opts.onHttp({ method: req.method, path: u.pathname + u.search, body });
                return Response.json({ hub: hubId, path: u.pathname });
              });
              return;
            }

            if (stream.kind === 'channel') {
              const parsed = JSON.parse(rawOpen) as { t: string; head: ChannelHead };
              const port = new HublinkStreamPort('server', stream);
              const path = new URL(parsed.head.url).pathname;
              void serveChannel(port, parsed.head, async (_req, upgrade) =>
                upgrade((ch) => {
                  channels.push({
                    path,
                    send: (m) => ch.send(typeof m === 'string' ? m : JSON.stringify(m)),
                    close: () => ch.close(),
                  });
                  return {
                    message: (data) => {
                      if (typeof data === 'string') ch.send(`${hubId}:${data}`);
                      else ch.send(asBytes(data));
                    },
                  };
                }),
              );
              return;
            }

            if (stream.kind === 'forward') {
              assert.equal(stream.sendLane, 'bulk');
              assert.equal(stream.recvLane, 'bulk');
              const meta = JSON.parse(rawOpen) as { t?: string; m?: string; port?: number };
              if (typeof meta.m !== 'string' || typeof meta.port !== 'number') {
                stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid forward open');
                return;
              }
              forwardRequests.push({ m: meta.m, port: meta.port });
              if (opts?.onForward) {
                opts.onForward(stream, meta.m, meta.port);
                return;
              }
              stream.onMessage((payload) => {
                const prefix = Buffer.from(`[${hubId}]`);
                stream.trySend(Buffer.concat([prefix, Buffer.from(payload)]));
              });
            }
          },
        },
      });
      mock.lastServerSession = serverSession;
      return serverSession;
    },
  };
  return mock;
}

function makeLocalMockHub(localTag = 'local-builtin'): {
  requests: Array<{ method: string; path: string; origin: string }>;
  channels: string[];
  localHub: {
    request(req: Request, origin: string | undefined): Promise<Response>;
    connect(head: ChannelHead, end: unknown): Promise<void>;
  };
} {
  const requests: Array<{ method: string; path: string; origin: string }> = [];
  const channels: string[] = [];
  return {
    requests,
    channels,
    localHub: {
      async request(req: Request) {
        const u = new URL(req.url);
        requests.push({ method: req.method, path: u.pathname + u.search, origin: u.origin });
        return Response.json({ hub: localTag, path: u.pathname });
      },
      async connect(head: ChannelHead, end: unknown) {
        const path = new URL(head.url).pathname;
        channels.push(path);
        void serveChannel(end as Port, head, async (_req, upgrade) =>
          upgrade((ch) => ({
            message: (data) => {
              if (typeof data === 'string') ch.send(`${localTag}:${data}`);
            },
          })),
        );
      },
    },
  };
}

function makeFakePortPair(): [Port, Port] {
  let aMsg: ((d: unknown) => void) | undefined;
  let aClose: (() => void) | undefined;
  let bMsg: ((d: unknown) => void) | undefined;
  let bClose: (() => void) | undefined;
  const qa: unknown[] = [];
  const qb: unknown[] = [];
  let closed = false;
  const closeBoth = () => {
    if (closed) return;
    closed = true;
    queueMicrotask(() => {
      aClose?.();
      bClose?.();
    });
  };
  const a: Port = {
    post: (m) => {
      if (closed) return;
      if (bMsg) bMsg(m);
      else qb.push(m);
    },
    listen: (m, c) => {
      aMsg = m;
      aClose = c;
      while (qa.length) m(qa.shift());
      if (closed) queueMicrotask(c);
    },
    close: closeBoth,
  };
  const b: Port = {
    post: (m) => {
      if (closed) return;
      if (aMsg) aMsg(m);
      else qa.push(m);
    },
    listen: (m, c) => {
      bMsg = m;
      bClose = c;
      while (qb.length) m(qb.shift());
      if (closed) queueMicrotask(c);
    },
    close: closeBoth,
  };
  return [a, b];
}

function tcpExchange(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('tcpExchange timeout'));
    }, 3000);
    sock.on('connect', () => {
      sock.write(payload);
    });
    sock.on('data', (d) => {
      chunks.push(typeof d === 'string' ? Buffer.from(d) : d);
      clearTimeout(timer);
      sock.end();
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on('close', () => {
      clearTimeout(timer);
      if (chunks.length === 0) reject(new Error('closed_without_data'));
    });
  });
}

// ---------------------------------------------------------------------------
// 1. Device Key Store & safeStorage
// ---------------------------------------------------------------------------
test('DeviceKeyStore generates & persists X25519 keypair via safeStorage (0600) and fails closed if unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-devkey-'));
  try {
    const unavailable = new DeviceKeyStore(dir, fakeSafeStorage(false));
    assert.equal(await unavailable.loadOrCreate(), null);

    const store1 = new DeviceKeyStore(dir, fakeSafeStorage(true));
    const id1 = await store1.loadOrCreate();
    assert.ok(id1);
    assert.equal(id1.publicKeyHex.length, 64);
    assert.equal(id1.keyPair.publicKey.length, 32);
    assert.equal(id1.keyPair.privateKey.length, 32);

    if (process.platform !== 'win32') {
      const st = await stat(join(dir, DEVICE_KEY_FILE));
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Reloading from disk recovers the exact same keypair.
    const store2 = new DeviceKeyStore(dir, fakeSafeStorage(true));
    const id2 = await store2.load();
    assert.ok(id2);
    assert.equal(id2.publicKeyHex, id1.publicKeyHex);
    assert.deepEqual(id2.keyPair.privateKey, id1.keyPair.privateKey);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DeviceKeyStore & RemoteHubManager never touch prepareKeychain or safeStorage on startup or listSnapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-lazy-kc-'));
  try {
    const makeSpySafe = () => {
      const base = fakeSafeStorage(true);
      const calls = { available: 0, encrypt: 0, decrypt: 0 };
      const safe: SafeStorage = {
        isEncryptionAvailable: () => (calls.available++, base.isEncryptionAvailable()),
        encryptString: (plain) => (calls.encrypt++, base.encryptString(plain)),
        decryptString: (buf) => (calls.decrypt++, base.decryptString(buf)),
      };
      return { safe, calls };
    };

    // 1. No device-key.json and 0 remote hubs: start(), listSnapshot(), load(), readPublicKeyHex() touch nothing.
    let prepareCalls = 0;
    const spy1 = makeSpySafe();
    const mgrEmpty = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: spy1.safe,
      appVersion: '1.0.0-test',
      prepareKeychain: async () => {
        prepareCalls++;
        return { use: true };
      },
    });
    await mgrEmpty.start();
    const emptySnap = await mgrEmpty.listSnapshot('local');
    assert.equal(emptySnap.devicePubkey, '');
    assert.deepEqual(emptySnap.hubs, []);
    assert.equal(await mgrEmpty.deviceKeys.load(), null);
    assert.equal(await mgrEmpty.deviceKeys.readPublicKeyHex(), '');
    assert.equal(prepareCalls, 0);
    assert.deepEqual(spy1.calls, { available: 0, encrypt: 0, decrypt: 0 });
    mgrEmpty.dispose();

    // 2. Corrupt device-key.json: load() and loadOrCreate() return null without touching keychain.
    await writeFile(join(dir, DEVICE_KEY_FILE), '{not-json', { mode: 0o600 });
    let corruptPrepare = 0;
    const spyCorrupt = makeSpySafe();
    const corruptStore = new DeviceKeyStore(dir, spyCorrupt.safe, {
      prepare: async () => {
        corruptPrepare++;
        return { use: true };
      },
    });
    assert.equal(await corruptStore.readPublicKeyHex(), '');
    assert.equal(await corruptStore.load(), null);
    assert.equal(await corruptStore.loadOrCreate(), null);
    assert.equal(corruptPrepare, 0);
    assert.deepEqual(spyCorrupt.calls, { available: 0, encrypt: 0, decrypt: 0 });
    await rm(join(dir, DEVICE_KEY_FILE));

    // 3. Persist a valid device-key.json, then verify fresh start() & listSnapshot() read plaintext pubkey only.
    const seeded = await new DeviceKeyStore(dir, fakeSafeStorage(true)).loadOrCreate();
    assert.ok(seeded);

    let seededPrepare = 0;
    const spy2 = makeSpySafe();
    const mgrWithKey = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: spy2.safe,
      appVersion: '1.0.0-test',
      prepareKeychain: async () => {
        seededPrepare++;
        return { use: true };
      },
    });
    await mgrWithKey.start();
    const snapWithKey = await mgrWithKey.listSnapshot('local');
    assert.equal(snapWithKey.devicePubkey, seeded.publicKeyHex);
    assert.equal(mgrWithKey.deviceKeys.cachedPublicKeyHex(), seeded.publicKeyHex);
    assert.equal(seededPrepare, 0);
    assert.deepEqual(spy2.calls, { available: 0, encrypt: 0, decrypt: 0 });

    // 4. With a paired hub that has notifications disabled, start() & listSnapshot() still never touch keychain.
    const hubsStore = new HubsStore(dir);
    await hubsStore.upsert({
      id: 'quiet-hub',
      name: 'Quiet Hub',
      address: { kind: 'ssh', target: 'dev@quiet' },
      pubkey: '33'.repeat(32),
      notifications: false,
    });
    let quietPrepare = 0;
    const spy3 = makeSpySafe();
    const mgrQuiet = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: spy3.safe,
      appVersion: '1.0.0-test',
      prepareKeychain: async () => {
        quietPrepare++;
        return { use: true };
      },
    });
    await mgrQuiet.start();
    const quietSnap = await mgrQuiet.listSnapshot('local');
    assert.equal(quietSnap.devicePubkey, seeded.publicKeyHex);
    assert.equal(quietSnap.hubs.length, 1);
    assert.equal(quietPrepare, 0);
    assert.deepEqual(spy3.calls, { available: 0, encrypt: 0, decrypt: 0 });

    // Explicit load() decrypts the private key using prepare + safeStorage on demand.
    const loaded = await mgrQuiet.deviceKeys.load();
    assert.ok(loaded);
    assert.deepEqual(loaded.keyPair.privateKey, seeded.keyPair.privateKey);
    assert.equal(quietPrepare, 1);
    assert.equal(spy3.calls.decrypt, 1);
    assert.equal(spy3.calls.encrypt, 0);

    mgrWithKey.dispose();
    mgrQuiet.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. hubs.json 0600, unknown address.kind preservation, and pubkey pinning
// ---------------------------------------------------------------------------
test('HubsStore writes 0600, preserves unknown future address kinds untouched, and locks pinned pubkeys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-store-'));
  try {
    const pk1 = '11'.repeat(32);
    const pk2 = '22'.repeat(32);
    const pk3 = '33'.repeat(32);
    const pkFuture = '44'.repeat(32);
    const pin = `sha256/${Buffer.alloc(32, 5).toString('base64')}`;
    const bin = '/Applications/Hub.app/Contents/Resources/bin/hub';

    const initial = {
      version: 1,
      hubs: [
        {
          id: 'hub-ssh',
          name: 'SSH Box',
          address: { kind: 'ssh', target: 'dev@box', instance: 'work', binary: bin },
          pubkey: pk1,
          notifications: true,
        },
        { id: 'hub-wss', name: 'WSS Relay', address: { kind: 'wss', url: 'wss://hub.example/ws', spkiPin: pin }, pubkey: pk2 },
        // Dropped: plaintext ws://, credentials in the URL, a pin of another form, a relative binary.
        { id: 'hub-ws', name: 'Plain', address: { kind: 'wss', url: 'ws://hub.example/ws' }, pubkey: pk2 },
        { id: 'hub-cred', name: 'Cred', address: { kind: 'wss', url: 'wss://u:p@hub.example/ws' }, pubkey: pk2 },
        { id: 'hub-pin', name: 'Pin', address: { kind: 'wss', url: 'wss://hub.example/ws', spkiPin: 'sha256/abc' }, pubkey: pk2 },
        { id: 'hub-bin', name: 'Bin', address: { kind: 'ssh', target: 'dev@box', binary: 'bin/hub' }, pubkey: pk1 },
        { id: 'hub-rtc', name: 'RTC Peer', address: { kind: 'rtc', hubId: 'hub-rtc', cloudUrl: 'https://cloud.example' }, pubkey: pk3 },
        {
          id: 'hub-future',
          name: 'Quantum Link',
          address: { kind: 'quic-v9', endpoint: 'quic://future.invalid:9999', extraFlag: true },
          pubkey: pkFuture,
        },
      ],
    };
    const store = new HubsStore(dir);
    await writeFile(store.file, JSON.stringify(initial, null, 2), { mode: 0o600 });

    const loaded = await store.load();
    assert.deepEqual(
      loaded.map((h) => h.id),
      ['hub-ssh', 'hub-wss', 'hub-rtc', 'hub-future'],
    );
    assert.deepEqual(store.get('hub-ssh')?.address, { kind: 'ssh', target: 'dev@box', instance: 'work', binary: bin });
    assert.deepEqual(store.get('hub-wss')?.address, { kind: 'wss', url: 'wss://hub.example/ws', spkiPin: pin });
    assert.deepEqual(store.get('hub-future')?.address, {
      kind: 'quic-v9',
      endpoint: 'quic://future.invalid:9999',
      extraFlag: true,
    });

    // Mutate another hub and save: unknown future hub & fields MUST remain untouched, file mode stays 0600.
    await store.patchMetadata('hub-ssh', { notifications: false });
    if (process.platform !== 'win32') {
      const st = await stat(store.file);
      assert.equal(st.mode & 0o777, 0o600);
    }

    const reloaded = new HubsStore(dir);
    await reloaded.load();
    assert.deepEqual(reloaded.get('hub-future')?.address, {
      kind: 'quic-v9',
      endpoint: 'quic://future.invalid:9999',
      extraFlag: true,
    });
    assert.equal(reloaded.get('hub-ssh')?.notifications, false);

    // Re-pairing the same hubId with a DIFFERENT pubkey must fail with HubKeyMismatchError!
    await assert.rejects(
      () =>
        reloaded.upsert({
          id: 'hub-ssh',
          name: 'MITM Box',
          address: { kind: 'ssh', target: 'dev@box' },
          pubkey: 'ff'.repeat(32),
        }),
      (err: unknown) => err instanceof HubKeyMismatchError,
    );
    assert.equal(reloaded.get('hub-ssh')?.pubkey, pk1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Orphaned hub-* partition cleanup on startup
// ---------------------------------------------------------------------------
test('cleanupOrphanedHubDirs removes unlisted hub-* partition dirs while preserving listed hubs and ignoring symlinks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-orphan-'));
  try {
    const partDir = join(dir, 'Partitions');
    await mkdir(join(partDir, `${HUB_DIR_PREFIX}kept-hub`), { recursive: true });
    await mkdir(join(partDir, `${HUB_DIR_PREFIX}stale-hub`), { recursive: true });
    await mkdir(join(partDir, 'app'), { recursive: true });
    await mkdir(join(partDir, 'profile-work'), { recursive: true });

    const outside = join(dir, 'outside-target');
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(partDir, `${HUB_DIR_PREFIX}symlink-escape`), process.platform === 'win32' ? 'junction' : 'dir');

    const removed = cleanupOrphanedHubDirs(dir, new Set(['kept-hub']), 'linux');
    assert.deepEqual(removed, [`${HUB_DIR_PREFIX}stale-hub`]);

    await stat(join(partDir, `${HUB_DIR_PREFIX}kept-hub`));
    await stat(join(partDir, 'app'));
    await stat(join(partDir, 'profile-work'));
    await stat(outside);
    await assert.rejects(() => stat(join(partDir, `${HUB_DIR_PREFIX}stale-hub`)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. SSH Pairing, MITM pubkey mismatch rejection, P6 dial-only pair request,
//    Multi-hub background notifications, & Hub removal cleanup
// ---------------------------------------------------------------------------
test('RemoteHubManager handles SSH pairing, MITM key mismatch rejection, P6 pair request, notifications, and full removal cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-mgr-'));
  try {
    const remote = createMockRemoteHub('lab-hub');
    const mitm = createMockRemoteHub('lab-hub'); // Different keypair!
    let dialMitm = false;
    let revokedOnServer = false;
    const clearedPartitions: string[] = [];
    const removeOrder: string[] = [];
    const agentEvents: Array<{ hubId: string; machine: string; data: Record<string, unknown>; sound: boolean }> = [];

    await mkdir(join(dir, 'Partitions', `${HUB_DIR_PREFIX}orphan-1`), { recursive: true });
    const seedStore = new HubsStore(dir);
    await writeFile(
      seedStore.file,
      JSON.stringify({
        version: 1,
        hubs: [
          {
            id: 'future-hub',
            name: 'Future Hub',
            address: { kind: 'carrier-pigeon-v2', coop: 'north' },
            pubkey: 'aa'.repeat(32),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      reconnectMinMs: 60_000,
      runSshPair: async (opts) => {
        const payload = JSON.parse(opts.stdinJson) as { pubkey: string; name: string };
        assert.equal(payload.pubkey.length, 64);
        assert.equal(opts.bin, '/opt/hub/bin/hub');
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            hubId: remote.hubId,
            pubkey: remote.pubkeyHex,
            device: { id: 'dev-1', name: payload.name },
          }),
        };
      },
      dialTransport: async (_address, { hubId }) => {
        const { client, server } = createMemoryTransportPair();
        const target = dialMitm ? mitm : remote;
        void target
          .acceptTransport(server, {
            authorize: () => (hubId === 'p6-restricted' ? 'pairing' : 'normal'),
            onHttp: ({ method, path }) => {
              if (method === 'DELETE' && path === '/api/devices/dev-1') {
                revokedOnServer = true;
                return Response.json({ rev: 2, revoked: 'dev-1', disconnected: 1 });
              }
              return Response.json({ ok: true });
            },
          })
          .catch(() => {});
        return client;
      },
      clearHubSession: (partition) => {
        removeOrder.push(`clearSession:${partition}`);
        clearedPartitions.push(partition);
      },
      onRemoved: async (hubId) => {
        // Store must ALREADY have removed `hubId` before `onRemoved` spawns a replacement window.
        assert.equal(mgr.store.get(hubId), undefined);
        removeOrder.push(`onRemoved:start:${hubId}`);
        await new Promise((r) => setTimeout(r, 15));
        removeOrder.push(`onRemoved:end:${hubId}`);
      },
      onAgentEvent: (ev) => {
        agentEvents.push({ hubId: ev.hubId, machine: ev.machine, data: ev.data, sound: ev.sound });
      },
    });

    const started = await mgr.start();
    assert.deepEqual(started.removedPartitions, [`${HUB_DIR_PREFIX}orphan-1`]);

    // Future unknown kind hub is flagged as unsupported_address ("Update desktop app").
    const before = await mgr.listSnapshot('local');
    const futureSummary = before.hubs.find((h) => h.id === 'future-hub');
    assert.ok(futureSummary);
    assert.equal(futureSummary.supportedAddress, false);
    assert.equal(futureSummary.state, 'unsupported_address');

    // Pair over SSH and verify it pins pubkey and connects cleanly.
    const paired = await mgr.pairSsh({ target: 'dev@lab', instance: 'work', name: 'Lab Box', binary: '/opt/hub/bin/hub' });
    assert.equal(paired.ok, true);
    assert.equal(paired.ok && paired.status, 'paired');
    assert.deepEqual(mgr.store.get('lab-hub')?.address, { kind: 'ssh', target: 'dev@lab', instance: 'work', binary: '/opt/hub/bin/hub' });
    assert.equal(mgr.snapshot('lab-hub').state, 'connected');
    assert.equal(mgr.store.get('lab-hub')?.pubkey, remote.pubkeyHex);

    // Enable multi-hub background notifications and verify real /ws AgentStatusEvent payloads propagate!
    await mgr.setNotifications('lab-hub', true);
    await new Promise((r) => setTimeout(r, 40));
    const wsChan = remote.channels.find((c) => c.path === '/ws');
    assert.ok(wsChan, 'background notifications should open /ws on the remote hub');
    wsChan.send({
      t: 'agent',
      m: 'gpu-1',
      data: {
        agent_status: 'blocked',
        agent: 'claude',
        display_agent: 'Claude Code',
        title: 'Approve shell command',
        terminal: 't1',
      },
      sound: true,
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(agentEvents.length, 1);
    const formatted = formatRemoteAgentNotification({ ...agentEvents[0]!, hubName: 'Lab Box' }, (status, who) => `${who} ${status}`);
    assert.deepEqual(formatted, {
      status: 'blocked',
      who: 'Claude Code',
      title: 'Lab Box · Claude Code blocked',
      body: 'gpu-1\nApprove shell command',
      tag: 'remote:lab-hub:gpu-1:t1',
      urgency: 'critical',
      silent: false,
    });

    // Now simulate MITM presenting a DIFFERENT static key on reconnect: Noise handshake MUST fail closed!
    dialMitm = true;
    assert.equal(await mgr.reconnect('lab-hub'), false);
    const mitmSnap = mgr.snapshot('lab-hub');
    assert.notEqual(mitmSnap.state, 'connected');
    assert.equal(mitmSnap.session, undefined);

    // Restore genuine server and reconnect.
    dialMitm = false;
    assert.equal(await mgr.reconnect('lab-hub'), true);
    assert.equal(mgr.snapshot('lab-hub').state, 'connected');

    // P6 restricted-SSH dial-only pairing request flow.
    const p6Mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      runSshPair: async () => ({ ok: false, code: 126, stdout: '', stderr: 'restricted: dial only' }),
      dialTransport: async () => {
        const { client, server } = createMemoryTransportPair();
        void remote.acceptTransport(server, { authorize: () => 'pairing' }).catch(() => {});
        return client;
      },
    });
    await p6Mgr.start();
    const p6Res = await p6Mgr.pairSsh({ target: 'guest@lab', serverPubkey: remote.pubkeyHex });
    assert.equal(p6Res.ok, true);
    assert.equal(p6Res.ok && p6Res.status, 'pending_approval');
    if (p6Res.ok && p6Res.status === 'pending_approval') {
      assert.equal(p6Res.requestId, 'pr-test-1');
    }
    assert.equal(remote.pairRequests.length, 1);

    // Remove hub: must revoke device on backend, remove from store BEFORE onRemoved,
    // await onRemoved BEFORE clearing/deleting partition dir.
    await mkdir(join(dir, 'Partitions', `${HUB_DIR_PREFIX}lab-hub`), { recursive: true });
    const removed = await mgr.removeHub('lab-hub');
    assert.equal(removed, true);
    assert.equal(revokedOnServer, true);
    assert.deepEqual(clearedPartitions, [hubPartition('lab-hub')]);
    assert.deepEqual(removeOrder, ['onRemoved:start:lab-hub', 'onRemoved:end:lab-hub', `clearSession:${hubPartition('lab-hub')}`]);
    assert.equal(mgr.store.get('lab-hub'), undefined);
    await assert.rejects(() => stat(join(dir, 'Partitions', `${HUB_DIR_PREFIX}lab-hub`)));

    // Future unknown-kind hub is STILL untouched in hubs.json!
    assert.ok(mgr.store.get('future-hub'));
    mgr.dispose();
    p6Mgr.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Ownership-driven HTTP & WS dispatch + origin isolation + upgrade/revoked
// ---------------------------------------------------------------------------
test('SSH pairing says its own failures by code, leaving stderr to ssh and the remote command', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hubs-pair-'));
  try {
    // ssh that is not there: spawn, nothing of Node's words in stderr.
    const missing = await runSystemSshPair({ target: 'dev@lab', stdinJson: '{}\n', sshBin: join(dir, 'no-ssh') });
    assert.equal(missing.failure, 'spawn');
    assert.equal(missing.stderr, '');
    const pair = async (res: SshPairCommandResult) => {
      const mgr = new RemoteHubManager({
        userDataDir: dir,
        safeStorage: fakeSafeStorage(true),
        appVersion: '1.0.0-test',
        runSshPair: async () => res,
      });
      await mgr.start();
      try {
        return await mgr.pairSsh({ target: 'dev@lab' });
      } finally {
        mgr.dispose();
      }
    };
    assert.deepEqual(await pair({ code: 124, stdout: '', stderr: 'partial', failure: 'timeout' }), {
      ok: false,
      error: 'timeout',
      message: 'ssh pair timed out',
      stderr: 'partial',
    });
    const spawned = await pair({ code: 1, stdout: '', stderr: '', failure: 'spawn' });
    assert.equal(!spawned.ok && spawned.error, 'ssh_unavailable');
    // The remote command's JSON failure: its code, and no stderr to show.
    const json = await pair({ code: 1, stdout: '', stderr: JSON.stringify({ error: 'invalid_instance', message: 'bad instance' }) });
    assert.equal(json.ok, false);
    assert.equal(!json.ok && json.error, 'invalid_instance');
    assert.equal(!json.ok && json.stderr, undefined);
    // ssh's own words stay, under its code.
    const ssh = await pair({ code: 255, stdout: '', stderr: 'ssh: connect to host lab port 22: Network is unreachable' });
    assert.equal(!ssh.ok && ssh.error, 'pair_failed');
    assert.equal(!ssh.ok && ssh.stderr, 'ssh: connect to host lab port 22: Network is unreachable');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RemoteWindowRouter & serveRemoteHub route ui routes/WS to local Hub, backend routes/WS over hublink, and enforce origin/version guards', async () => {
  const remote = createMockRemoteHub('prod-hub');
  const local = makeLocalMockHub('local-hub');
  const { client, server } = createMemoryTransportPair();
  const [clientSession] = await Promise.all([
    openClientSession(client, {
      hello: makeServerHello(),
      staticKeyPair: generateX25519KeyPair(),
      serverStaticPubKey: remote.keyPair.publicKey,
    }),
    remote.acceptTransport(server),
  ]);

  let currentSnap: { state: 'connected' | 'revoked' | 'upgrade_required'; session?: HublinkSession } = {
    state: 'connected',
    session: clientSession,
  };
  const router = new RemoteWindowRouter({
    hubId: 'prod-hub',
    localHub: local.localHub,
    remote: {
      snapshot: () => currentSnap,
      ensureConnected: async () => currentSnap,
    },
    portOf: (end) => end as Port,
  });

  const hubOrigin = remoteHubOrigin('prod-hub');
  let protocolHandler: ((req: Request) => Promise<Response>) | undefined;
  const shellAssets: Array<[string, string]> = [];
  serveRemoteHub(
    {
      protocol: {
        handle: (_scheme: string, fn: (req: Request) => Promise<Response>) => {
          protocolHandler = fn;
        },
      },
    } as never,
    router,
    hubOrigin,
    {
      assets: async (req, at) => {
        shellAssets.push([new URL(req.url).pathname, at.origin]);
        return Response.json({ hub: 'shell' });
      },
    },
  );
  assert.ok(protocolHandler);

  // The UI's files are the shell's own, at the remote window's origin: no hub serves them.
  for (const path of ['/', '/assets/main.js', '/window/tab', '/m/local/gui/3']) {
    const res: Response = await protocolHandler(new Request(`${hubOrigin}${path}`));
    assert.equal(((await res.json()) as { hub: string }).hub, 'shell', path);
  }
  assert.deepEqual(
    shellAssets,
    ['/', '/assets/main.js', '/window/tab', '/m/local/gui/3'].map((p) => [p, hubOrigin]),
  );

  // ui-owned routes MUST go to local built-in Hub (rewritten to APP_ORIGIN).
  for (const path of ['/api/ui/settings', '/api/ui/config', '/api/keybindings', '/api/web-apps']) {
    const res: Response = await protocolHandler(new Request(`${hubOrigin}${path}`));
    assert.equal(res.status, 200, `expected 200 for ${path}`);
    const body = (await res.json()) as { hub: string; path: string };
    assert.equal(body.hub, 'local-hub', `${path} must route to local built-in Hub`);
  }
  assert.equal(remote.requests.length, 0);
  assert.ok(local.requests.every((r) => r.origin === APP_ORIGIN));

  // Backend-owned routes & code-server proxies MUST route over remote hublink!
  for (const path of ['/api/machines', '/api/backend/settings', '/api/devices', '/m/local/code/index.html']) {
    const res: Response = await protocolHandler(new Request(`${hubOrigin}${path}`));
    assert.equal(res.status, 200, `expected 200 for ${path}`);
    const body = (await res.json()) as { hub: string; path: string };
    assert.equal(body.hub, 'prod-hub', `${path} must route to remote Hub`);
  }
  assert.equal(remote.requests.length, 4);

  // Cross-origin requests (APP_ORIGIN or another remote hub) MUST be refused with 403.
  const crossLocal = await protocolHandler(new Request(`${APP_ORIGIN}/api/machines`));
  assert.equal(crossLocal.status, 403);
  const crossOtherHub = await protocolHandler(new Request(`${remoteHubOrigin('other-hub')}/api/machines`));
  assert.equal(crossOtherHub.status, 403);

  // WebSocket ownership dispatch: /api/ui/ws and /api/p/ai/speech/ws -> local; /ws and /api/v1/term -> remote hublink!
  const checkWs = async (path: string, expectedPrefix: string) => {
    const [pagePort, hostPort] = makeFakePortPair();
    void router.connectChannel({ url: `${hubOrigin}${path}`, headers: [] }, hostPort);
    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout for ${path}`)), 2000);
      pagePort.listen(
        (msg) => {
          if (msg && typeof msg === 'object' && (msg as { t?: string }).t === 'open') {
            pagePort.post('ping');
            return;
          }
          if (typeof msg === 'string') {
            clearTimeout(timer);
            resolve(msg);
          }
        },
        () => {},
      );
    });
    pagePort.close();
    assert.equal(reply, `${expectedPrefix}:ping`, `WS ${path} routed to wrong hub`);
  };

  await checkWs('/api/ui/ws', 'local-hub');
  await checkWs('/api/p/ai/speech/ws', 'local-hub');
  await checkWs('/ws', 'prod-hub');
  await checkWs('/api/v1/term', 'prod-hub');

  // Revoked state -> backend returns 401 device_revoked, while UI routes STILL work locally!
  currentSnap = { state: 'revoked' };
  const revokedRes = await protocolHandler(new Request(`${hubOrigin}/api/machines`));
  assert.equal(revokedRes.status, 401);
  assert.equal(((await revokedRes.json()) as { error: string }).error, 'device_revoked');
  const uiStillWorks = await protocolHandler(new Request(`${hubOrigin}/api/ui/settings`));
  assert.equal(uiStillWorks.status, 200);

  // Out-of-window upgrade_required -> backend returns 426 upgrade_required!
  currentSnap = { state: 'upgrade_required' };
  const upgradeRes = await protocolHandler(new Request(`${hubOrigin}/api/machines`));
  assert.equal(upgradeRes.status, 426);
  assert.equal(((await upgradeRes.json()) as { error: string }).error, 'upgrade_required');

  clientSession.close('done');
});

// ---------------------------------------------------------------------------
// 6. Mode-gated IPC ports (folderQueue & fullDiskAccess blocked in remote mode,
//    forwards blocked in local mode, hubs blocked in detached windows)
// ---------------------------------------------------------------------------
test('createIpcRouter enforces remote-mode port gating for folderQueue, fullDiskAccess, forwards, and hubs', async () => {
  const remoteOrigin = remoteHubOrigin('prod-hub');
  const localMainSender: IpcWebContentsLike = { mainFrame: { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` } };
  const remoteMainSender: IpcWebContentsLike = { mainFrame: { origin: remoteOrigin, url: `${remoteOrigin}/` } };
  const remoteDetachedSender: IpcWebContentsLike = { mainFrame: { origin: remoteOrigin, url: `${remoteOrigin}/` } };

  const fakeIpc = {
    handle: () => {},
    on: () => {},
  };

  const router = createIpcRouter(fakeIpc, {
    origin: APP_ORIGIN,
    platform: 'darwin',
    resolveWindow: (s) => {
      if (s === localMainSender) return { window: 'main', mode: 'local' };
      if (s === remoteMainSender) return { window: 'main', mode: 'remote' };
      if (s === remoteDetachedSender) return { window: 'detached', mode: 'remote', detached: { id: 'det-1' } };
      return undefined;
    },
    allowOrigin: (frame, mainFrame, resolved) => {
      const expected = resolved.mode === 'remote' ? remoteOrigin : APP_ORIGIN;
      return frame === mainFrame && frame.origin === expected;
    },
  });

  const called: string[] = [];
  router.on('folderQueue.wanted', () => called.push('folderQueue.wanted'));
  router.on('fullDiskAccess.open', () => called.push('fullDiskAccess.open'));
  router.handle('forwards.list', async () => {
    called.push('forwards.list');
    return { ok: true, available: true, rev: 1, forwards: [] };
  });
  router.handle('hubs.list', async () => {
    called.push('hubs.list');
    return { activeHubId: 'local', devicePubkey: 'aa'.repeat(32), hubs: [] };
  });

  const ev = (sender: IpcWebContentsLike): IpcEventLike => ({ sender, senderFrame: sender.mainFrame });

  // Local main: folderQueue & fullDiskAccess allowed; forwards.list BLOCKED!
  const localFolder = await router.dispatch(channels.foldersWanted, 'send', ev(localMainSender), true);
  assert.equal(localFolder.allowed, true);
  const localFda = await router.dispatch(channels.openFullDiskAccess, 'send', ev(localMainSender));
  assert.equal(localFda.allowed, true);
  const localForwards = await router.dispatch(channels.forwardsList, 'call', ev(localMainSender));
  assert.equal(localForwards.allowed, false);
  assert.equal(localForwards.code, 'mode_not_allowed');

  // Remote main: folderQueue & fullDiskAccess BLOCKED; forwards.list & hubs.list ALLOWED!
  const remoteFolder = await router.dispatch(channels.foldersWanted, 'send', ev(remoteMainSender), true);
  assert.equal(remoteFolder.allowed, false);
  assert.equal(remoteFolder.code, 'mode_not_allowed');
  const remoteFda = await router.dispatch(channels.openFullDiskAccess, 'send', ev(remoteMainSender));
  assert.equal(remoteFda.allowed, false);
  assert.equal(remoteFda.code, 'mode_not_allowed');
  const remoteForwards = await router.dispatch(channels.forwardsList, 'call', ev(remoteMainSender));
  assert.equal(remoteForwards.allowed, true);
  const remoteHubs = await router.dispatch(channels.hubsList, 'call', ev(remoteMainSender));
  assert.equal(remoteHubs.allowed, true);

  // Detached remote window: hubs.list BLOCKED (main-only), forwards.list ALLOWED!
  const detachedHubs = await router.dispatch(channels.hubsList, 'call', ev(remoteDetachedSender));
  assert.equal(detachedHubs.allowed, false);
  assert.equal(detachedHubs.code, 'window_not_allowed');
  // Pairing by code: the main window only, its arguments decoded before the handler runs.
  router.handle('hubs.pairOffer', async (_s, args) => {
    called.push(`hubs.pairOffer:${args.offer}`);
    return { ok: false as const, error: 'cancelled' };
  });
  const offerFromDetached = await router.dispatch(channels.hubsPairOffer, 'call', ev(remoteDetachedSender), { offer: 'ABCDE-FGHJK' });
  assert.equal(offerFromDetached.code, 'window_not_allowed');
  const badOffer = await router.dispatch(channels.hubsPairOffer, 'call', ev(localMainSender), { offer: 'x', binary: 'relative/hub' });
  assert.equal(badOffer.code, 'invalid_params');
  const goodOffer = await router.dispatch(channels.hubsPairOffer, 'call', ev(localMainSender), { offer: '  ABCDE-FGHJK\n' });
  assert.equal(goodOffer.allowed, true);
  assert.ok(called.includes('hubs.pairOffer:ABCDE-FGHJK'));
  const detachedForwards = await router.dispatch(channels.forwardsList, 'call', ev(remoteDetachedSender));
  assert.equal(detachedForwards.allowed, true);
});

// ---------------------------------------------------------------------------
// 7. Remote Loopback Port Forwarding (grant isolation, forward.stream cap,
//    disconnect keeps listener / rejects conns / resumes on reconnect,
//    revoke & stop close listeners immediately, idle expiry, port_in_use)
// ---------------------------------------------------------------------------
test('RemoteForwardsManager binds loopback, isolates grants by hub, preserves listener across disconnect/reconnect, and closes on revoke/stop', async () => {
  const hubA = createMockRemoteHub('hub-a');
  const hubB = createMockRemoteHub('hub-b');
  const devKey = generateX25519KeyPair();

  const connectHub = async (hub: MockRemoteHub, caps: string[] = ['forward.stream']) => {
    const { client, server } = createMemoryTransportPair();
    const [cSession] = await Promise.all([
      openClientSession(client, {
        hello: makeServerHello({ caps }),
        staticKeyPair: devKey,
        serverStaticPubKey: hub.keyPair.publicKey,
      }),
      hub.acceptTransport(server, { hello: makeServerHello({ caps }) }),
    ]);
    return cSession;
  };

  let sessionA = await connectHub(hubA);
  let sessionB = await connectHub(hubB);

  const sessions = new Map<string, { state: 'connected' | 'disconnected' | 'revoked'; session?: HublinkSession }>([
    ['hub-a', { state: 'connected', session: sessionA }],
    ['hub-b', { state: 'connected', session: sessionB }],
  ]);

  let nowMs = 1_000_000;
  const mgr = new RemoteForwardsManager({
    sessions: {
      snapshot: (id) => sessions.get(id) ?? { state: 'disconnected' },
      ensureConnected: async (id) => sessions.get(id) ?? { state: 'disconnected' },
    },
    getDeviceId: (id) => `dev-${id}`,
    idleMs: () => 60_000,
    reapEveryMs: 60_000,
    now: () => nowMs,
  });

  try {
    // Open forwards to the SAME machineId ('local') and remote port (8080) on BOTH hubs:
    // grants & entries MUST be isolated per (hubId, deviceId, machineId, port).
    const openA = await mgr.open('hub-a', { m: 'local', port: 8080 });
    const openB = await mgr.open('hub-b', { m: 'local', port: 8080 });
    assert.equal(openA.ok, true);
    assert.equal(openB.ok, true);
    if (!openA.ok || !openB.ok) throw new Error('unreachable');

    assert.notEqual(openA.forward.local, openB.forward.local);
    assert.equal(mgr.list('hub-a').forwards.length, 1);
    assert.equal(mgr.list('hub-b').forwards.length, 1);
    assert.equal(mgr.hasGrant('hub-a', 'dev-hub-a', 'local', 8080), true);
    assert.equal(mgr.hasGrant('hub-b', 'dev-hub-b', 'local', 8080), true);
    assert.equal(mgr.hasGrant('hub-a', 'dev-hub-b', 'local', 8080), false);

    // Traffic to A's local port reaches hub-a; traffic to B's reaches hub-b.
    assert.equal(await tcpExchange(openA.forward.local, 'hello'), '[hub-a]hello');
    assert.equal(await tcpExchange(openB.forward.local, 'hello'), '[hub-b]hello');

    // Strict rebind onto an occupied port returns port_in_use AND keeps the existing listener alive!
    const occupied = createServer();
    await new Promise<void>((r) => occupied.listen({ host: '127.0.0.1', port: 0 }, () => r()));
    const busyPort = (occupied.address() as AddressInfo).port;
    try {
      const rebindFail = await mgr.set('hub-a', { m: 'local', port: 8080, local: busyPort });
      assert.equal(rebindFail.ok, false);
      if (!rebindFail.ok) assert.equal(rebindFail.error, 'port_in_use');
      assert.equal(await tcpExchange(openA.forward.local, 'still-up'), '[hub-a]still-up');
    } finally {
      await new Promise<void>((r) => occupied.close(() => r()));
    }

    // Transient disconnect on hub-a: listener MUST stay open on the SAME local port,
    // refuse new connections cleanly, and resume forwarding on reconnect!
    const savedPort = openA.forward.local;
    sessions.set('hub-a', { state: 'disconnected' });
    sessionA.close('transient drop');
    mgr.onHubDisconnected('hub-a');

    assert.equal(mgr.inspectEntry('hub-a', 'dev-hub-a', 'local', 8080)?.suspended, true);
    assert.equal(mgr.inspectEntry('hub-a', 'dev-hub-a', 'local', 8080)?.listening, true);
    assert.equal(mgr.list('hub-a').forwards[0]?.local, savedPort);
    await assert.rejects(() => tcpExchange(savedPort, 'during-drop'));

    // Reconnect hub-a with a fresh session -> forwarding resumes on the SAME local port!
    sessionA = await connectHub(hubA);
    sessions.set('hub-a', { state: 'connected', session: sessionA });
    mgr.onHubReconnected('hub-a', sessionA);
    assert.equal(mgr.inspectEntry('hub-a', 'dev-hub-a', 'local', 8080)?.suspended, false);
    assert.equal(await tcpExchange(savedPort, 'after-reconnect'), '[hub-a]after-reconnect');

    // Auto vs manual idle expiry: switch hub-b to manual, advance clock past 1 minute.
    const setManual = await mgr.set('hub-b', { m: 'local', port: 8080, mode: 'manual' });
    assert.equal(setManual.ok, true);
    nowMs += 120_000;
    mgr.reap(60_000);
    assert.equal(mgr.list('hub-a').forwards.length, 0, 'auto forward should expire after idle timeout');
    assert.equal(mgr.list('hub-b').forwards.length, 1, 'manual forward must NOT expire on idle');

    // Revocation on hub-b MUST close the loopback listener and delete grants immediately!
    const portB = openB.forward.local;
    sessions.set('hub-b', { state: 'revoked' });
    mgr.onHubRevoked('hub-b');
    assert.equal(mgr.list('hub-b').forwards.length, 0);
    assert.equal(mgr.hasGrant('hub-b', 'dev-hub-b', 'local', 8080), false);
    await assert.rejects(
      () => tcpExchange(portB, 'after-revoke'),
      (err: NodeJS.ErrnoException) => err.code === 'ECONNREFUSED' || err.message === 'closed_without_data',
    );

    // Backend lacking forward.stream capability -> returns upgrade_required!
    const oldHub = createMockRemoteHub('old-hub');
    const oldSession = await connectHub(oldHub, []); // no forward.stream!
    sessions.set('old-hub', { state: 'connected', session: oldSession });
    const oldRes = await mgr.open('old-hub', { m: 'local', port: 3000 });
    assert.equal(oldRes.ok, false);
    if (!oldRes.ok) assert.equal(oldRes.error, 'upgrade_required');
    oldSession.close('done');
  } finally {
    mgr.closeAll();
    sessionA.close('cleanup');
    sessionB.close('cleanup');
  }
});

// ---------------------------------------------------------------------------
// 8. Remote Vault Proof & Unlock via Noise IK session-derived verifyKey
// ---------------------------------------------------------------------------
test('RemoteVaultRouter signs proofs & relays with Noise-derived session verifyKey and never falls back to local key', async () => {
  const remote = createMockRemoteHub('vault-hub');
  const devKey = generateX25519KeyPair();
  const nonce = 'E'.repeat(43);
  const entryId = 'U'.repeat(22);
  const installId = 'install-0123456789ab';
  const ephPub = Buffer.alloc(65, 5);
  ephPub[0] = 0x04; // Uncompressed X9.63 P-256 public key

  const connect = async () => {
    const { client, server } = createMemoryTransportPair();
    const [cSession, sSession] = await Promise.all([
      openClientSession(client, {
        hello: makeServerHello(),
        staticKeyPair: devKey,
        serverStaticPubKey: remote.keyPair.publicKey,
      }),
      remote.acceptTransport(server, {
        onHttp: ({ path }) => {
          if (path === `/api/p/vault/proof/${nonce}`) {
            return Response.json({
              for: 'session',
              unlock: [
                {
                  id: entryId,
                  kind: 'enclave',
                  install: installId,
                  enclave: {
                    blob: Buffer.from('blob-bytes').toString('base64url'),
                    ephPub: ephPub.toString('base64url'),
                  },
                },
              ],
            });
          }
          return new Response('not found', { status: 404 });
        },
      }),
    ]);
    return { cSession, sSession };
  };

  let { cSession, sSession } = await connect();
  let current: { state: 'connected' | 'disconnected'; session?: HublinkSession } = {
    state: 'connected',
    session: cSession,
  };

  const sharedVerifyDeps = {
    platform: 'darwin' as const,
    canPromptTouchID: () => true,
    promptTouchID: async () => {},
    hello: { available: async () => false, request: async () => false },
    t: (k: string) => k,
    enclave: {
      available: async () => ({ enclave: true, biometry: true }),
      create: async () => null,
      agree: async () => ({ ok: true as const, secret: Buffer.alloc(32, 9) }),
    },
    unlockStore: {
      available: async () => true,
      load: async () => ({ install: installId, secret: Buffer.alloc(32, 7) }),
      loadOrCreate: async () => ({ install: installId, secret: Buffer.alloc(32, 7) }),
    },
  };

  const localKey = '11'.repeat(32);
  const localVer = verifier(localKey, {
    ...sharedVerifyDeps,
    purpose: async () => ({ for: 'session' }),
  });

  const vaultRouter = new RemoteVaultRouter({
    localVerifier: () => localVer,
    sessions: {
      snapshot: () => current,
      ensureConnected: async () => current,
    },
    baseDeps: sharedVerifyDeps,
  });

  try {
    // Local mode signs with localKey.
    const localMac = await vaultRouter.prove('local', nonce);
    assert.equal(localMac, proofMac(localKey, nonce, { for: 'session' }));

    // Remote mode signs with deriveSessionVerifyKey(handshakeHash) — NEVER localKey!
    const expectedRemoteKey = deriveSessionVerifyKey(sSession.handshakeHash!);
    assert.notEqual(expectedRemoteKey, localKey);

    const remoteMac = await vaultRouter.prove('vault-hub', nonce);
    assert.equal(remoteMac, proofMac(expectedRemoteKey, nonce, { for: 'session' }));
    assert.notEqual(remoteMac, localMac);

    // Remote unlock seals the relay under the remote session verify key!
    const unlocked = await vaultRouter.unlock('vault-hub', nonce);
    assert.ok(unlocked && unlocked !== 'none');
    assert.equal(unlocked.id, entryId);
    const opened = openRelay(relayKey(expectedRemoteKey), 'session', nonce, entryId, unlocked.relay);
    assert.ok(opened, 'remote Hub must open relay using its own session-derived verifyKey');
    const wrongOpened = openRelay(relayKey(localKey), 'session', nonce, entryId, unlocked.relay);
    assert.equal(wrongOpened, null, 'local verifyKey must NOT open a remote session relay');

    // Disconnect -> prove returns null (never falls back to local verifier!).
    cSession.close('drop');
    sSession.close('drop');
    current = { state: 'disconnected' };
    vaultRouter.invalidate('vault-hub');
    assert.equal(await vaultRouter.prove('vault-hub', nonce), null);

    // Reconnect -> new Noise handshake hash yields a brand new verifyKey!
    ({ cSession, sSession } = await connect());
    current = { state: 'connected', session: cSession };
    const newRemoteKey = deriveSessionVerifyKey(sSession.handshakeHash!);
    assert.notEqual(newRemoteKey, expectedRemoteKey);
    const newMac = await vaultRouter.prove('vault-hub', nonce);
    assert.equal(newMac, proofMac(newRemoteKey, nonce, { for: 'session' }));
  } finally {
    cSession.close('done');
    sSession.close('done');
  }
});

// ---------------------------------------------------------------------------
// 9. Background agent notification formatting & early post-handshake close / GOAWAY
// ---------------------------------------------------------------------------
test('formatRemoteAgentNotification parses AgentStatusEvent payloads with per-pane/chat tags and filters non-notifiable states', () => {
  const fmt = (status: 'blocked' | 'done', who: string) => `${who}:${status}`;
  // Non-notifiable states are ignored.
  assert.equal(
    formatRemoteAgentNotification(
      { hubId: 'h1', hubName: 'Lab', machine: 'm1', data: { agent_status: 'working', agent: 'claude', terminal: 't1' }, sound: true },
      fmt,
    ),
    undefined,
  );
  assert.equal(
    formatRemoteAgentNotification(
      { hubId: 'h1', hubName: 'Lab', machine: 'm1', data: { state: 'blocked', summary: 'legacy' }, sound: true },
      fmt,
    ),
    undefined,
  );

  // Distinct terminals and chats on the same machine get distinct tags.
  const t1 = formatRemoteAgentNotification(
    {
      hubId: 'h1',
      hubName: 'Lab',
      machine: 'm1',
      data: { agent_status: 'blocked', agent: 'codex', display_agent: 'Codex', title: 'Run tests?', terminal: 'term-1' },
      sound: true,
    },
    fmt,
  );
  const t2 = formatRemoteAgentNotification(
    {
      hubId: 'h1',
      hubName: 'Lab',
      machine: 'm1',
      data: { agent_status: 'done', agent: 'claude', terminal: 'term-2' },
      sound: false,
    },
    fmt,
  );
  const chatEv = formatRemoteAgentNotification(
    {
      hubId: 'h1',
      hubName: 'Lab',
      machine: 'm1',
      data: { agent_status: 'done', agent: 'claude', chat: 'c-42', title: 'Refactored' },
      sound: true,
    },
    fmt,
  );
  assert.equal(t1?.tag, 'remote:h1:m1:term-1');
  assert.equal(t1?.urgency, 'critical');
  assert.equal(t1?.silent, false);
  assert.equal(t2?.tag, 'remote:h1:m1:term-2');
  assert.equal(t2?.urgency, 'normal');
  assert.equal(t2?.silent, true);
  assert.equal(t2?.body, 'm1');
  assert.equal(chatEv?.tag, 'remote:h1:m1:chat:c-42');
  assert.equal(chatEv?.body, 'm1\nRefactored');
});

test('RemoteHubManager handles immediate post-handshake close & GOAWAY revocation without leaving a dead connected session', async () => {
  assert.equal(parseRevokedCloseReason('device_revoked'), 'device_revoked');
  assert.equal(parseRevokedCloseReason('goaway(4): device_revoked'), 'device_revoked');
  assert.equal(parseRevokedCloseReason('goaway(0): user_disabled'), 'user_disabled');
  assert.equal(parseRevokedCloseReason('EOF'), undefined);

  const dir = await mkdtemp(join(tmpdir(), 'hubs-early-close-'));
  try {
    const remote = createMockRemoteHub('early-hub');
    let mode: 'goaway_revoked' | 'eof' = 'goaway_revoked';
    const revokedEvents: string[] = [];
    const disconnectedEvents: string[] = [];

    const mgr = new RemoteHubManager({
      userDataDir: dir,
      safeStorage: fakeSafeStorage(true),
      appVersion: '1.0.0-test',
      reconnectMinMs: 60_000,
      dialTransport: async () => {
        const { client, server } = createMemoryTransportPair();
        void remote
          .acceptTransport(server)
          .then((serverSession) => {
            if (mode === 'goaway_revoked') {
              // Simulate backend post-handshake revocation sending GOAWAY + closing immediately.
              serverSession.mux.goaway(4, 'device_revoked');
              serverSession.close('device_revoked');
            } else {
              serverSession.close('EOF');
            }
          })
          .catch(() => {});
        return client;
      },
      onRevoked: (hubId, reason) => revokedEvents.push(`${hubId}:${reason}`),
      onDisconnected: (hubId, reason) => disconnectedEvents.push(`${hubId}:${reason}`),
    });
    await mgr.start();
    await mgr.store.upsert({
      id: remote.hubId,
      name: 'Early Hub',
      address: { kind: 'ssh', target: 'dev@early' },
      pubkey: remote.pubkeyHex,
    });

    // Case 1: immediate post-handshake GOAWAY device_revoked -> transitions to 'revoked', never stuck 'connected'.
    mode = 'goaway_revoked';
    await mgr.connect(remote.hubId);
    await new Promise((r) => setTimeout(r, 40));
    const snap1 = mgr.snapshot(remote.hubId);
    assert.equal(snap1.state, 'revoked');
    assert.equal(snap1.session, undefined);
    assert.deepEqual(revokedEvents, ['early-hub:device_revoked']);

    // Case 2: immediate post-handshake EOF -> transitions to 'disconnected' (not stuck 'connected') & fires onDisconnected.
    mode = 'eof';
    await mgr.reconnect(remote.hubId);
    await new Promise((r) => setTimeout(r, 40));
    const snap2 = mgr.snapshot(remote.hubId);
    assert.equal(snap2.state, 'disconnected');
    assert.equal(snap2.session, undefined);
    assert.ok(disconnectedEvents.length >= 1);

    mgr.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HublinkStreamPort closes both ends so >1024 sequential requests leave zero open mux streams', async () => {
  const remote = createMockRemoteHub('stream-cleanup');
  const devKey = generateX25519KeyPair();
  const { client, server } = createMemoryTransportPair();
  const [cSession, sSession] = await Promise.all([
    openClientSession(client, {
      hello: makeServerHello(),
      staticKeyPair: devKey,
      serverStaticPubKey: remote.keyPair.publicKey,
    }),
    remote.acceptTransport(server),
  ]);
  try {
    const count = 1100;
    const origin = remoteHubOrigin('stream-cleanup');
    for (let i = 0; i < count; i++) {
      const res = await sendHublinkRequest(cSession, new Request(`${origin}/api/ping?i=${i}`));
      assert.equal(res.status, 200);
      await res.text();
    }
    // Allow final FIN frames to flush on both sides.
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cSession.mux.stats().openStreams, 0);
    assert.equal(sSession.mux.stats().openStreams, 0);
  } finally {
    cSession.close('done');
    sSession.close('done');
  }
});
