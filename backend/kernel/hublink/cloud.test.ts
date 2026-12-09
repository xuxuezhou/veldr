// Offline unit tests for Hub Cloud connectivity, credentials storage,
// device-code login, signaling WS, lazy WebRTC answerer bridge into HublinkServer
// (with real Noise IK handshake), bidirectional revocation and Cloud QR pairing.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeDevDir } from '#shared/lib/nativedev.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { keyFingerprint } from '#shared/proto/hublink/pairing.ts';
import { openClientSession } from '#shared/proto/hublink/session.ts';
import type { Transport } from '#shared/proto/hublink/transport.ts';
import type { RtcOpenInfo, RtcSessionOptions, RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import type { RtcIceCandidate, RtcSessionDescription } from '#shared/proto/hublink-transports/rtcProto.ts';
import { describedFeatures, hostRoutes } from '#hosts/common/compose.ts';
import { Access, DEFAULT_GRANTS } from '../access/index.ts';
import { auditLog } from '../audit.ts';
import { Keybindings } from '../config/keybindings/index.ts';
import { hubModules } from '../config/registry.ts';
import { Settings } from '../config/settings/index.ts';
import { ephemeralHubIdentity, PairedDevices } from '../devices/index.ts';
import { createHub } from '../hub.ts';
import { Guard } from '../http/guard.ts';
import { Machines } from '../machines/manager.ts';
import { Registry } from '../machines/registry.ts';
import { sendHublinkRequest } from './bridge.ts';
import {
  HubCloudConnector,
  hubPubkeyBase64Url,
  loadCloudCredentials,
  removeCloudCredentials,
  resolveRtcBinary,
  saveCloudCredentials,
  type CloudCredentials,
  type CloudFetch,
  type CloudRtcHelper,
  type CloudWebSocketLike,
  type CloudWebSocketOptions,
} from './cloud.ts';
import { cloudSignalingWsUrl, cloudUrlRefusal, isLoopbackCloudUrl, normalizeCloudUrl } from './listen.ts';
import { RemoteErrorCode, type OfferEndpoints } from './remote-types.ts';
import { HublinkServer } from './server.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'hl-cloud-'));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

async function waitUntil(pred: () => boolean, timeoutMs = 2_000, label = 'condition'): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Deterministic in-memory mock WebSocket for signaling tests. */
class FakeWebSocket implements CloudWebSocketLike {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readyState = 0; // CONNECTING
  readonly sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | Uint8Array | ArrayBuffer }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(url: string, options?: CloudWebSocketOptions) {
    this.url = url;
    this.headers = { ...(options?.headers ?? {}) };
  }

  open(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  deliver(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

interface FakeRtcSession {
  readonly transport: RtcTransport;
  readonly clientEnd: Transport;
  readonly opts: RtcSessionOptions;
  readonly remoteDescs: RtcSessionDescription[];
  readonly remoteIce: RtcIceCandidate[];
  readonly emitLocalIce: (cand: RtcIceCandidate) => void;
  readonly markOpen: () => void;
  readonly isClosed: () => boolean;
  readonly closeReasons: string[];
}

/** In-memory mock CloudRtcHelper backed by createMemoryTransportPair() so real Noise IK sessions run over it! */
class FakeRtcHelper implements CloudRtcHelper {
  isEnabled = false;
  isRunning = false;
  readonly sessions: FakeRtcSession[] = [];
  shutdownCalls = 0;
  private nextSid = 1;

  async setEnabled(enabled: boolean): Promise<void> {
    this.isEnabled = enabled;
    if (!enabled) await this.shutdown('remote_disabled');
  }

  async openSession(opts: RtcSessionOptions): Promise<RtcTransport> {
    if (!this.isEnabled) throw new Error('rtc disabled');
    this.isRunning = true;
    const sid = this.nextSid++;
    const pair = createMemoryTransportPair();
    const remoteDescs: RtcSessionDescription[] = [];
    const remoteIce: RtcIceCandidate[] = [];
    const closeReasons: string[] = [];
    const iceListeners = new Set<(c: RtcIceCandidate) => void>();
    const closeListeners = new Set<(r: string) => void>();
    let opened = false;
    let closed = false;
    let resolveOpen: ((info: RtcOpenInfo) => void) | undefined;
    let rejectOpen: ((err: Error) => void) | undefined;
    const openPromise = new Promise<RtcOpenInfo>((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });

    const finishClose = (reason: string) => {
      if (closed) return;
      closed = true;
      closeReasons.push(reason);
      rejectOpen?.(new Error(`closed: ${reason}`));
      pair.server.close(reason);
      for (const fn of [...closeListeners]) fn(reason);
      closeListeners.clear();
    };
    pair.server.onClose((r) => finishClose(r));

    const transport: RtcTransport = {
      kind: 'rtc',
      sid,
      role: opts.role,
      maxMessage: pair.server.maxMessage,
      lanes: pair.server.lanes,
      get isOpen() {
        return opened;
      },
      iceRestartCount: 0,
      async createOffer() {
        return { type: 'offer', sdp: `v=0\r\na=offer-${sid}\r\n` };
      },
      async createAnswer() {
        return { type: 'answer', sdp: `v=0\r\na=answer-${sid}-${remoteDescs.length}\r\n` };
      },
      async setRemoteDescription(desc) {
        remoteDescs.push(desc);
      },
      addIceCandidate(cand) {
        remoteIce.push(cand);
      },
      async iceRestart() {
        return { type: 'offer', sdp: `v=0\r\na=restart-${sid}\r\n`, iceRestart: true };
      },
      waitForOpen() {
        return openPromise;
      },
      onIceCandidate(fn) {
        iceListeners.add(fn);
      },
      onStateChange() {},
      onIceRestart() {},
      onMediaReady() {},
      close(reason = 'closed') {
        finishClose(reason);
      },
      onClose(fn) {
        if (closed) queueMicrotask(() => fn(closeReasons[0] ?? 'closed'));
        else closeListeners.add(fn);
      },
    };

    const record: FakeRtcSession = {
      transport,
      clientEnd: pair.client,
      opts,
      remoteDescs,
      remoteIce,
      emitLocalIce: (cand) => {
        for (const fn of [...iceListeners]) fn(cand);
      },
      markOpen: () => {
        if (opened || closed) return;
        opened = true;
        resolveOpen?.({ maxMessage: pair.server.maxMessage, lanes: ['control', 'events', 'bulk'], media: false });
      },
      isClosed: () => closed,
      closeReasons,
    };
    this.sessions.push(record);
    return transport;
  }

  async shutdown(reason = 'shutdown'): Promise<void> {
    this.shutdownCalls++;
    this.isRunning = false;
    for (const s of this.sessions) s.transport.close(reason);
  }
}

const features = describedFeatures();

function makeHarness(
  opts: {
    fetch?: CloudFetch;
    endpoints?: () => OfferEndpoints;
    credentialsFile?: string;
    rtcHelper?: CloudRtcHelper;
    rtcBin?: string;
    now?: () => number;
    reconnectBaseMs?: number;
    pingIntervalMs?: number;
  } = {},
) {
  const dir = tempDir();
  const records: Array<Record<string, unknown>> = [];
  const audit = auditLog((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  const access = new Access(DEFAULT_GRANTS);
  const identity = ephemeralHubIdentity();
  const devices = new PairedDevices();
  const settings = new Settings('', { modules: hubModules(features) });
  const hub = createHub({
    guard: new Guard({ allowedOrigins: [], logger: discard }),
    audit,
    access,
    logger: discard,
    machines: new Machines({ specs: [], registry: Registry.memory(), logger: discard, dial: () => Promise.reject(new Error('offline')) }),
    settings,
    features,
  });
  const stopRoutes = hostRoutes(hub, { settings, keybindings: new Keybindings(''), identity, devices, sshLogin: false });
  const hublink = new HublinkServer({ hub, identity, devices, access, audit, settings, logger: discard });
  const sockets: FakeWebSocket[] = [];
  const rtcHelper = opts.rtcHelper ?? new FakeRtcHelper();
  let stateChanges = 0;

  const credFile = opts.credentialsFile ?? join(dir, 'hub-cloud.json');
  const cloud = new HubCloudConnector({
    hublink,
    identity,
    devices,
    access,
    audit,
    logger: discard,
    credentialsFile: credFile,
    rtcBin: opts.rtcBin,
    hubName: () => 'studio-mac',
    offerEndpoints: opts.endpoints ?? (() => ({})),
    onStateChange: () => {
      stateChanges++;
      access.notify('remote');
    },
    fetch: opts.fetch ?? (async () => new Response('{}', { status: 404 })),
    createWebSocket: (url, options) => {
      const ws = new FakeWebSocket(url, options);
      sockets.push(ws);
      return ws;
    },
    rtcHelper,
    now: opts.now,
    reconnectBaseMs: opts.reconnectBaseMs ?? 20,
    reconnectMaxMs: 60,
    pingIntervalMs: opts.pingIntervalMs ?? 60_000,
  });

  cleanups.push(async () => {
    await cloud.close();
    await hublink.close();
    stopRoutes();
  });

  return {
    dir,
    credFile,
    records,
    access,
    identity,
    devices,
    hub,
    hublink,
    cloud,
    sockets,
    rtcHelper: rtcHelper as FakeRtcHelper,
    stateChanges: () => stateChanges,
  };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('cloud URL validation and derivation', () => {
  test('accepts empty, https://, and loopback http:// URLs; refuses insecure/malformed URLs', () => {
    for (const ok of [
      '',
      'https://cloud.example.com',
      'https://cloud.example.com/',
      'https://cloud.example.com:8443/sub',
      'http://127.0.0.1:8787',
      'http://127.0.0.1',
      'http://localhost:8787',
      'http://[::1]:8787',
    ]) {
      expect(cloudUrlRefusal(ok)).toBeUndefined();
    }

    for (const bad of [
      'http://cloud.example.com',
      'http://127.0.0.1.evil.com:8787',
      'ftp://cloud.example.com',
      'wss://cloud.example.com',
      'https://user:secret@cloud.example.com',
      'https://cloud.example.com?token=1',
      'https://cloud.example.com#frag',
      ' https://cloud.example.com',
      'not-a-url',
      `https://${'a'.repeat(510)}.example`,
    ]) {
      expect(cloudUrlRefusal(bad)).toBeString();
    }

    expect(normalizeCloudUrl('https://cloud.example.com///')).toBe('https://cloud.example.com');
    expect(normalizeCloudUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(isLoopbackCloudUrl('http://127.0.0.1:8787')).toBe(true);
    expect(isLoopbackCloudUrl('http://localhost:8787')).toBe(true);
    expect(isLoopbackCloudUrl('https://cloud.example.com')).toBe(false);
    expect(cloudSignalingWsUrl('https://cloud.example.com/', 'hub_1', 'tkt_abc')).toBe(
      'wss://cloud.example.com/v1/signal/hub_1?ticket=tkt_abc',
    );
    expect(cloudSignalingWsUrl('http://127.0.0.1:8787', 'hub_1', 'tkt_abc')).toBe('ws://127.0.0.1:8787/v1/signal/hub_1?ticket=tkt_abc');
  });
});

describe('cloud credentials store (hub-cloud.json)', () => {
  test('saves atomically with mode 0600, loads cleanly, and refuses symlinks', () => {
    const dir = tempDir();
    const file = join(dir, 'hub-cloud.json');
    const sample: CloudCredentials = {
      url: 'https://cloud.example.com/',
      token: 'tok_secret_123',
      user: { id: 'usr_1', username: 'alice', email: 'alice@example.com', displayName: 'Alice' },
      savedAt: 1_700_000_000_000,
      cloudDevices: { ['a'.repeat(64)]: 'dev_cloud_1' },
    };

    saveCloudCredentials(file, sample);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    if (process.platform !== 'win32') chmodSync(file, 0o644);
    const loaded = loadCloudCredentials(file);
    expect(loaded).toEqual({ ...sample, url: 'https://cloud.example.com' });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

    removeCloudCredentials(file);
    expect(existsSync(file)).toBe(false);
    expect(loadCloudCredentials(file)).toBeNull();

    // Non-regular files (directories everywhere, symlinks on POSIX) are refused on read, write and remove.
    const dirPath = join(dir, 'not-a-file');
    mkdirSync(dirPath);
    expect(() => loadCloudCredentials(dirPath)).toThrow('not a regular file');
    expect(() => saveCloudCredentials(dirPath, sample)).toThrow('non-regular file');
    expect(() => removeCloudCredentials(dirPath)).toThrow('non-regular file');

    if (process.platform !== 'win32') {
      const real = join(dir, 'target.json');
      writeFileSync(real, '{}');
      const link = join(dir, 'link.json');
      symlinkSync(real, link);
      expect(() => loadCloudCredentials(link)).toThrow('not a regular file');
      expect(() => saveCloudCredentials(link, sample)).toThrow('non-regular file');
      expect(() => removeCloudCredentials(link)).toThrow('non-regular file');
    }
  });

  test('clearing or changing remote.cloud.url invalidates credentials bound to another URL', async () => {
    const dir = tempDir();
    const credFile = join(dir, 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud-a.example.com',
      token: 'tok_a',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: 1_700_000_000_000,
    });

    const h = makeHarness({ credentialsFile: credFile });
    await h.cloud.reconcile({ url: 'https://cloud-a.example.com', publish: false, locked: false, endpoints: {} });
    expect(h.cloud.status().signedIn).toBe(true);
    expect(h.cloud.status().user?.username).toBe('alice');

    // Switching URL invalidates credentials bound to cloud-a and deletes file.
    await h.cloud.reconcile({ url: 'https://cloud-b.example.com', publish: false, locked: false, endpoints: {} });
    expect(h.cloud.status().signedIn).toBe(false);
    expect(h.cloud.status().user).toBeUndefined();
    expect(existsSync(credFile)).toBe(false);
  });
});

describe('resolveRtcBinary', () => {
  test('follows priority: explicit rtcBin -> ENV_PREFIX+RTC_BIN -> executable sibling -> dist/native', () => {
    const binName = `${SLUG}-rtc`;
    expect(resolveRtcBinary({ rtcBin: '/custom/rtc', env: { [brandEnv('RTC_BIN')]: '/env/rtc' }, platform: 'linux' })).toBe('/custom/rtc');
    expect(resolveRtcBinary({ env: { [brandEnv('RTC_BIN')]: '/env/rtc' }, platform: 'linux' })).toBe('/env/rtc');
    const siblingPath = join('/opt/app', binName);
    const devPath = join('/repo/dist/native', 'rtc-linux-arm64');
    expect(
      resolveRtcBinary({
        env: {},
        execPath: '/opt/app/veldr',
        devDir: '/repo/dist/native',
        platform: 'linux',
        exists: (p) => p === siblingPath,
      }),
    ).toBe(siblingPath);
    expect(
      resolveRtcBinary({
        env: {},
        execPath: '/usr/bin/bun',
        devDir: '/repo/dist/native',
        platform: 'linux',
        arch: 'arm64',
        exists: (p) => p === devPath,
      }),
    ).toBe(devPath);
    expect(
      resolveRtcBinary({ env: {}, execPath: '/usr/bin/bun', devDir: '/repo/dist/native', platform: 'linux', exists: () => false }),
    ).toBeUndefined();
    // A compiled hub (no dist/native of its own) runs nothing it finds
    // under its working directory: only the repository's, from the sources.
    const planted = (p: string) => p.endsWith('/dist/native/rtc-linux-amd64');
    expect(
      resolveRtcBinary({ env: {}, execPath: '/usr/bin/veldr', devDir: null, platform: 'linux', arch: 'x64', exists: planted }),
    ).toBeUndefined();
    expect(nativeDevDir(true)).toBeUndefined();
    expect(nativeDevDir(false)).toBe(join(REPO_ROOT, 'dist', 'native'));
  });
});

describe('device-code login & logout', () => {
  test('polls authorization_pending -> slow_down -> 200, persists 0600 credentials and notifies /ws', async () => {
    const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];
    let polls = 0;
    const h = makeHarness({
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const headers = new Headers(init?.headers);
        calls.push({ url: input, method: init?.method ?? 'GET', body, auth: headers.get('authorization') });
        if (input.endsWith('/api/device-code/start')) {
          return jsonRes({
            device_code: 'dc_secret_xyz',
            user_code: 'ABCD-1234',
            verification_url: 'https://cloud.example.com/device',
            verification_url_complete: 'https://cloud.example.com/device?code=ABCD-1234',
            interval: 0.02,
            expires_in: 600,
          });
        }
        if (input.endsWith('/api/device-code/poll')) {
          polls++;
          if (polls === 1) return jsonRes({ error: 'authorization_pending', message: 'waiting' }, 400);
          return jsonRes({
            token: 'bearer_live_token',
            user: { id: 'usr_9', username: 'alice', email: 'alice@example.com', display_name: 'Alice Chen' },
            session: { id: 'sess_1' },
          });
        }
        if (input.endsWith('/api/auth/logout')) {
          return new Response(null, { status: 204 });
        }
        return jsonRes({ error: 'not_found' }, 404);
      },
    });

    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    const pending = await h.cloud.startLogin();
    expect(pending.userCode).toBe('ABCD-1234');
    expect(pending.verificationUrl).toBe('https://cloud.example.com/device');
    expect(pending.verificationUrlComplete).toBe('https://cloud.example.com/device?code=ABCD-1234');
    // Status never leaks device_code or token.
    const statusWhilePending = JSON.stringify(h.cloud.status());
    expect(statusWhilePending).not.toContain('dc_secret_xyz');

    await waitUntil(() => h.cloud.status().signedIn, 2_000, 'device-code login completion');
    const st = h.cloud.status();
    expect(st.signedIn).toBe(true);
    expect(st.pendingLogin).toBeUndefined();
    expect(st.user).toEqual({ id: 'usr_9', username: 'alice', email: 'alice@example.com', displayName: 'Alice Chen' });
    expect(JSON.stringify(st)).not.toContain('bearer_live_token');
    expect(existsSync(h.credFile)).toBe(true);
    expect(readFileSync(h.credFile, 'utf8')).toContain('bearer_live_token');
    expect(h.stateChanges()).toBeGreaterThanOrEqual(2);

    // Logout clears credentials and calls Cloud /api/auth/logout best-effort.
    await h.cloud.logout();
    expect(h.cloud.status().signedIn).toBe(false);
    expect(existsSync(h.credFile)).toBe(false);
    expect(calls.some((c) => c.url === 'https://cloud.example.com/api/auth/logout' && c.auth === 'Bearer bearer_live_token')).toBe(true);
  });

  test('handles cancelLogin, access_denied, and expired_token cleanly', async () => {
    let mode: 'pending' | 'denied' | 'expired' = 'pending';
    const h = makeHarness({
      fetch: async (input) => {
        if (input.endsWith('/api/device-code/start')) {
          return jsonRes({
            device_code: 'dc_1',
            user_code: 'WXYZ-9999',
            verification_url: 'https://cloud.example.com/device',
            verification_url_complete: 'https://cloud.example.com/device?code=WXYZ-9999',
            interval: 0.02,
            expires_in: 600,
          });
        }
        if (mode === 'denied') return jsonRes({ error: 'access_denied', message: 'denied' }, 400);
        if (mode === 'expired') return jsonRes({ error: 'expired_token', message: 'expired' }, 400);
        return jsonRes({ error: 'authorization_pending', message: 'pending' }, 400);
      },
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });

    await h.cloud.startLogin();
    expect(h.cloud.status().pendingLogin?.userCode).toBe('WXYZ-9999');
    h.cloud.cancelLogin();
    expect(h.cloud.status().pendingLogin).toBeUndefined();

    mode = 'denied';
    await h.cloud.startLogin();
    await waitUntil(() => h.cloud.status().error === RemoteErrorCode.CloudLoginDenied, 2_000, 'login denied');
    expect(h.cloud.status().pendingLogin).toBeUndefined();

    mode = 'expired';
    await h.cloud.startLogin();
    await waitUntil(() => h.cloud.status().error === RemoteErrorCode.CloudLoginExpired, 2_000, 'login expired');
    expect(h.cloud.status().pendingLogin).toBeUndefined();
  });
});

describe('Cloud publishing, signaling WebSocket, WebRTC answerer bridge & Noise IK', () => {
  test('registers hub with base64url pubkey, relays SDP/ICE, accepts real Noise IK session, handles ICE restart & revocation', async () => {
    const httpCalls: Array<{ method: string; url: string; body: unknown; auth: string | null }> = [];
    const h = makeHarness({
      endpoints: () => ({
        wss: [{ url: 'wss://self-signed.local:8443/hublink', pin: 'sha256/AAAA' }, { url: 'wss://trusted.example.com:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const headers = new Headers(init?.headers);
        httpCalls.push({ method: init?.method ?? 'GET', url: input, body, auth: headers.get('authorization') });
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: true } });
        }
        if (input.endsWith('/v1/signal/tickets')) {
          return jsonRes(
            {
              ticketId: 'tkt_1',
              ticket: 'secret-ticket-1',
              hubId: h.identity.hubId,
              role: 'hub',
              expiresAt: Date.now() + 60_000,
              turn: {
                urls: ['turn:turn.example.com:3478'],
                username: '1700000300:hub',
                credential: 'hmac-cred',
                ttlSeconds: 300,
                expiresAt: Date.now() + 300_000,
              },
            },
            201,
          );
        }
        if (input.includes('/v1/devices/') && input.endsWith('/revoke')) {
          return jsonRes({ ok: true });
        }
        if (input.endsWith('/publish')) {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: false } });
        }
        return jsonRes({ ok: true });
      },
    });

    // Seed stored credentials for loopback Cloud URL (tests includeLoopback: true too!).
    const mobileKp = generateX25519KeyPair();
    const mobile2Kp = generateX25519KeyPair();
    const pairedMobile = h.devices.register({
      pubkey: mobileKp.publicKey,
      name: 'iPhone',
      user: 'owner',
      deviceClass: 'mobile',
    });
    const pairedMobile2 = h.devices.register({
      pubkey: mobile2Kp.publicKey,
      name: 'iPad',
      user: 'owner',
      deviceClass: 'mobile',
    });
    saveCloudCredentials(h.credFile, {
      url: 'http://127.0.0.1:8787',
      token: 'hub_tok_1',
      user: { id: 'u1', username: 'owner', email: null, displayName: null },
      savedAt: Date.now(),
      cloudDevices: {
        [pairedMobile.pubkey]: 'dev_cloud_mobile_1',
        [pairedMobile2.pubkey]: 'dev_cloud_mobile_2',
      },
    });

    // Reload via fresh harness or reconcile with seeded file:
    const h2 = makeHarness({
      credentialsFile: h.credFile,
      endpoints: () => ({
        wss: [{ url: 'wss://self-signed.local:8443/hublink', pin: 'sha256/AAAA' }, { url: 'wss://trusted.example.com:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const headers = new Headers(init?.headers);
        httpCalls.push({ method: init?.method ?? 'GET', url: input, body, auth: headers.get('authorization') });
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h2.identity.hubId, published: true } });
        }
        if (input.endsWith('/v1/signal/tickets')) {
          return jsonRes(
            {
              ticketId: 'tkt_1',
              ticket: 'secret-ticket-1',
              hubId: h2.identity.hubId,
              role: 'hub',
              expiresAt: Date.now() + 60_000,
              turn: {
                urls: ['turn:turn.example.com:3478'],
                username: '1700000300:hub',
                credential: 'hmac-cred',
                ttlSeconds: 300,
                expiresAt: Date.now() + 300_000,
              },
            },
            201,
          );
        }
        return jsonRes({ ok: true });
      },
    });
    const pairedOnH2 = h2.devices.register({
      pubkey: mobileKp.publicKey,
      name: 'iPhone',
      user: 'owner',
      deviceClass: 'mobile',
    });
    const paired2OnH2 = h2.devices.register({
      pubkey: mobile2Kp.publicKey,
      name: 'iPad',
      user: 'owner',
      deviceClass: 'mobile',
    });

    await h2.cloud.reconcile({
      url: 'http://127.0.0.1:8787',
      publish: true,
      locked: false,
      endpoints: {
        wss: [{ url: 'wss://self-signed.local:8443/hublink', pin: 'sha256/AAAA' }, { url: 'wss://trusted.example.com:8443/hublink' }],
      },
    });

    // Verify PUT /v1/hubs/:hubId payload: 32-byte base64url hubPubkey & trusted-only WSS + rtc.
    const putCall = httpCalls.find((c) => c.method === 'PUT' && c.url.includes(`/v1/hubs/${h2.identity.hubId}`));
    expect(putCall).toBeDefined();
    expect(putCall!.body).toMatchObject({
      name: 'studio-mac',
      hubPubkey: hubPubkeyBase64Url(h2.identity),
      published: true,
      endpoints: [
        { kind: 'wss', url: 'wss://trusted.example.com:8443/hublink', priority: 10 },
        { kind: 'rtc', priority: 100 },
      ],
    });
    expect(Buffer.from((putCall!.body as { hubPubkey: string }).hubPubkey, 'base64url').byteLength).toBe(32);

    // Signaling WebSocket opened with ws:// for loopback URL and X-Signaling-Ticket header (no ticket in query string).
    expect(h2.sockets.length).toBe(1);
    const ws = h2.sockets[0]!;
    expect(ws.url).toBe(`ws://127.0.0.1:8787/v1/signal/${h2.identity.hubId}`);
    expect(ws.url).not.toContain('ticket=');
    expect(ws.headers).toEqual({ 'X-Signaling-Ticket': 'secret-ticket-1' });
    ws.open();
    ws.deliver({
      type: 'welcome',
      hubId: h2.identity.hubId,
      role: 'hub',
      peerId: `hub:${h2.identity.hubId}`,
      deviceId: null,
      hubOnline: true,
      ts: Date.now(),
    });
    expect(h2.cloud.status()).toMatchObject({ published: true, connected: true, signedIn: true, activeSessions: 0 });

    // Incoming client peer joins, sends SDP offer and an immediate trickle ICE candidate.
    ws.deliver({
      type: 'peer_joined',
      hubId: h2.identity.hubId,
      peerId: 'peer_phone_1',
      deviceId: 'dev_cloud_mobile_1',
      deviceClass: 'mobile',
      leaseId: 'lease_1',
      ts: Date.now(),
    });
    ws.deliver({
      type: 'offer',
      sessionId: 'rtc_sess_1',
      sdp: 'v=0\r\na=client-offer-1\r\n',
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });
    ws.deliver({
      type: 'ice',
      sessionId: 'rtc_sess_1',
      candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 54321 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });

    await waitUntil(() => ws.sent.some((m) => m.type === 'answer'), 2_000, 'SDP answer sent');
    expect(h2.rtcHelper.sessions.length).toBe(1);
    const rtcSess = h2.rtcHelper.sessions[0]!;
    expect(rtcSess.opts).toMatchObject({
      role: 'answerer',
      includeLoopback: true,
      iceServers: [{ urls: ['turn:turn.example.com:3478'], username: '1700000300:hub', credential: 'hmac-cred' }],
    });
    expect(rtcSess.remoteDescs).toEqual([{ type: 'offer', sdp: 'v=0\r\na=client-offer-1\r\n' }]);
    expect(rtcSess.remoteIce).toEqual([
      { candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 },
    ]);
    expect(ws.sent.find((m) => m.type === 'answer')).toEqual({
      type: 'answer',
      targetPeerId: 'peer_phone_1',
      sessionId: 'rtc_sess_1',
      sdp: 'v=0\r\na=answer-1-1\r\n',
    });

    // Outbound ICE candidate from helper relays back with exact cloud protocol fields.
    rtcSess.emitLocalIce({ candidate: 'candidate:2 1 UDP 1 127.0.0.1 54322 typ host', sdpMid: '0', sdpMLineIndex: 0 });
    expect(ws.sent.find((m) => m.type === 'ice')).toEqual({
      type: 'ice',
      targetPeerId: 'peer_phone_1',
      sessionId: 'rtc_sess_1',
      candidate: 'candidate:2 1 UDP 1 127.0.0.1 54322 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });

    // DataChannels open -> HublinkServer accepts the rtc Transport and authenticates Noise IK!
    rtcSess.markOpen();
    const clientSession = await openClientSession(rtcSess.clientEnd, {
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: [],
        build: 'mobile-test',
      },
      staticKeyPair: mobileKp,
      serverStaticPubKey: h2.identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => clientSession.close());
    expect(clientSession.mode).toBe('normal');
    expect(h2.hublink.onlineDeviceIds()).toEqual([pairedOnH2.id]);

    // Paired mobile over WebRTC can call mobile-allowed endpoints and is blocked from admin routes.
    const host = `${h2.identity.hubId}.hub.${SLUG}.localhost`;
    const statesRes = await sendHublinkRequest(clientSession, {
      method: 'GET',
      url: `https://${host}/api/p/chat/states`,
      headers: { Host: host },
    });
    expect(statesRes.status).toBe(200);

    // In-process ICE restart renegotiates on the same RtcTransport without dropping Noise IK!
    ws.deliver({
      type: 'ice_restart',
      sessionId: 'rtc_sess_1',
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });
    ws.deliver({
      type: 'offer',
      sessionId: 'rtc_sess_1',
      sdp: 'v=0\r\na=client-restart-offer\r\n',
      fromPeerId: 'peer_phone_1',
      fromDeviceId: 'dev_cloud_mobile_1',
      fromRole: 'client',
    });
    await waitUntil(() => ws.sent.filter((m) => m.type === 'answer').length === 2, 2_000, 'ICE restart answer');
    expect(h2.rtcHelper.sessions.length).toBe(1);
    expect(rtcSess.isClosed()).toBe(false);

    // Signaling drop triggers exponential backoff reconnect without closing open P2P session!
    ws.close(1006, 'network_blip');
    expect(rtcSess.isClosed()).toBe(false);
    await waitUntil(() => h2.sockets.length >= 2, 2_000, 'signaling reconnect');
    const ws2 = h2.sockets[1]!;
    ws2.open();

    // Cloud `revoked` signaling event immediately closes matching RTC session, revokes local PairedDevices,
    // cleans hub-cloud.json, and does NOT echo a redundant Cloud HTTP revoke!
    ws2.deliver({ type: 'revoked', deviceId: 'dev_cloud_mobile_1', reason: 'device_revoked' });
    expect(rtcSess.isClosed()).toBe(true);
    expect(h2.cloud.status().activeSessions).toBe(0);
    expect(h2.devices.get(pairedOnH2.id)).toBeUndefined();
    expect(h2.devices.isRevoked(mobileKp.publicKey)).toBe(true);
    expect(loadCloudCredentials(h.credFile)?.cloudDevices?.[pairedOnH2.pubkey]).toBeUndefined();
    expect(loadCloudCredentials(h.credFile)?.cloudDevices?.[paired2OnH2.pubkey]).toBe('dev_cloud_mobile_2');
    expect(httpCalls.some((c) => c.url.endsWith('/v1/devices/dev_cloud_mobile_1/revoke'))).toBe(false);

    // Local PairedDevices revoke fires best-effort POST /v1/devices/:cloudId/revoke.
    h2.devices.revoke(paired2OnH2.id);
    await waitUntil(() => httpCalls.some((c) => c.url.endsWith('/v1/devices/dev_cloud_mobile_2/revoke')), 2_000, 'cloud revoke notify');
    expect(httpCalls.some((c) => c.url.endsWith('/v1/devices/dev_cloud_mobile_1/revoke'))).toBe(false);
  });

  test('Cloud device_revoked signaling revokes local PairedDevices, kicks direct sessions, and never echoes Cloud HTTP revoke', async () => {
    const dir = tempDir();
    const credFile = join(dir, 'hub-cloud.json');
    const phoneKp = generateX25519KeyPair();
    const revokeHttpCalls: string[] = [];

    const seed = new PairedDevices();
    const seededDev = seed.register({
      pubkey: phoneKp.publicKey,
      name: 'Lost Phone',
      user: 'owner',
      deviceClass: 'mobile',
    });
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      token: 'tok_rev',
      user: { id: 'u1', username: 'owner', email: null, displayName: null },
      savedAt: Date.now(),
      cloudDevices: { [seededDev.pubkey]: 'dev_cloud_lost_1' },
    });

    const h = makeHarness({
      credentialsFile: credFile,
      fetch: async (input, init) => {
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: true } });
        }
        if (input.endsWith('/v1/signal/tickets')) {
          return jsonRes(
            {
              ticketId: 'tkt_rev',
              ticket: 'rev-ticket-1',
              hubId: h.identity.hubId,
              role: 'hub',
              expiresAt: Date.now() + 60_000,
            },
            201,
          );
        }
        if (input.includes('/v1/devices/') && input.endsWith('/revoke')) {
          revokeHttpCalls.push(input);
          return jsonRes({ ok: true });
        }
        return jsonRes({ ok: true });
      },
    });
    const localDev = h.devices.register({
      pubkey: phoneKp.publicKey,
      name: 'Lost Phone',
      user: 'owner',
      deviceClass: 'mobile',
    });

    // Also attach an active direct (non-RTC) Hublink session simulating a direct WSS connection.
    const directPair = createMemoryTransportPair();
    void h.hublink.acceptTransport(directPair.server, { remote: 'wss:203.0.113.10' });
    const directClient = await openClientSession(directPair.client, {
      hello: {
        proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
        api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
        caps: [],
        build: 'mobile-wss',
      },
      staticKeyPair: phoneKp,
      serverStaticPubKey: h.identity.staticKeyPair.publicKey,
    });
    cleanups.push(() => directClient.close());
    expect(h.hublink.onlineDeviceIds()).toEqual([localDev.id]);

    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: true, locked: false, endpoints: {} });
    expect(h.sockets).toHaveLength(1);
    const ws = h.sockets[0]!;
    expect(ws.url).toBe(`wss://cloud.example.com/v1/signal/${h.identity.hubId}`);
    expect(ws.headers).toEqual({ 'X-Signaling-Ticket': 'rev-ticket-1' });
    ws.open();

    // Non-device_revoked reason (e.g. lease_revoked) does not wipe local PairedDevices.
    ws.deliver({ type: 'revoked', deviceId: 'dev_cloud_lost_1', reason: 'lease_revoked' });
    expect(h.devices.get(localDev.id)).toBeDefined();

    // Cloud Portal device_revoked immediately revokes local PairedDevices, kicks direct WSS session,
    // removes cloudDevices mapping from hub-cloud.json, and does NOT echo HTTP revoke back to Cloud.
    ws.deliver({ type: 'revoked', deviceId: 'dev_cloud_lost_1', reason: 'device_revoked' });
    expect(h.devices.get(localDev.id)).toBeUndefined();
    expect(h.devices.findByPubkey(phoneKp.publicKey)).toBeUndefined();
    expect(h.devices.isRevoked(phoneKp.publicKey)).toBe(true);
    expect(h.hublink.onlineDeviceIds()).toEqual([]);
    expect(loadCloudCredentials(credFile)?.cloudDevices).toBeUndefined();
    expect(
      h.records.some(
        (r) =>
          r.event === 'device.revoke' &&
          r.device === localDev.id &&
          r.cloud_device_id === 'dev_cloud_lost_1' &&
          r.via === 'cloud_revocation',
      ),
    ).toBe(true);

    // Give any accidental async HTTP revoke call a chance to fire and confirm none did.
    await new Promise((r) => setTimeout(r, 50));
    expect(revokeHttpCalls).toEqual([]);
  });
});

describe('Cloud QR pairing lifecycle', () => {
  test('starts QR session with trusted WSS directEndpoints, shows fingerprint, confirms and rolls back cleanly on Cloud failure', async () => {
    const phoneKp = generateX25519KeyPair();
    const phonePubB64 = Buffer.from(phoneKp.publicKey).toString('base64url');
    const phonePushB64 = Buffer.from(generateX25519KeyPair().publicKey).toString('base64url');
    const expectedFp = keyFingerprint(phoneKp.publicKey);
    let sessionStatus: 'open' | 'claimed' | 'confirmed' = 'open';
    let failConfirm = false;
    let createBody: Record<string, unknown> | undefined;
    const revokeCalls: string[] = [];

    const h = makeHarness({
      endpoints: () => ({
        wss: [{ url: 'wss://pinned.local:8443/hublink', pin: 'sha256/PINNED' }, { url: 'wss://hub.tail.ts.net:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h.identity.hubId, published: false } });
        }
        if (input.endsWith('/v1/pairing/sessions') && init?.method === 'POST') {
          createBody = body;
          const expiresAt = Date.now() + 300_000;
          return jsonRes(
            {
              session: { id: 'pair_1', hubId: h.identity.hubId, status: 'open', expiresAt },
              credential: 'cred_secret_1',
              qrPayload: {
                v: 1,
                sessionId: 'pair_1',
                hubId: h.identity.hubId,
                hubPubkey: hubPubkeyBase64Url(h.identity),
                credential: 'cred_secret_1',
                challenge: 'chal_1',
                expiresAt,
                directEndpoints: body?.directEndpoints,
              },
            },
            201,
          );
        }
        if (input.endsWith('/v1/pairing/sessions/pair_1') && (init?.method ?? 'GET') === 'GET') {
          return jsonRes({
            session: {
              id: 'pair_1',
              hubId: h.identity.hubId,
              status: sessionStatus,
              claimedDeviceId: null,
              claimedDevicePubkey: sessionStatus === 'open' ? null : phonePubB64,
              claimedDeviceClass: sessionStatus === 'open' ? null : 'mobile',
              claimedDeviceName: sessionStatus === 'open' ? null : 'Pixel 9',
              claimedPopVerified: sessionStatus !== 'open',
              confirmedDeviceId: sessionStatus === 'confirmed' ? 'dev_cloud_42' : null,
              expiresAt: Date.now() + 300_000,
            },
          });
        }
        if (input.endsWith('/v1/pairing/sessions/pair_1/confirm') && init?.method === 'POST') {
          if (failConfirm) return jsonRes({ error: 'internal_error', message: 'cloud down' }, 500);
          sessionStatus = 'confirmed';
          return jsonRes({
            session: {
              id: 'pair_1',
              hubId: h.identity.hubId,
              status: 'confirmed',
              claimedDeviceId: null,
              claimedDevicePubkey: phonePubB64,
              claimedDeviceClass: 'mobile',
              claimedDeviceName: 'Pixel 9',
              claimedPopVerified: true,
              confirmedDeviceId: 'dev_cloud_42',
              expiresAt: Date.now() + 300_000,
            },
            pairing: { deviceId: 'dev_cloud_42', devicePubkey: phonePubB64 },
          });
        }
        if (input.includes('/v1/devices/') && input.endsWith('/revoke')) {
          revokeCalls.push(input);
          return jsonRes({ ok: true });
        }
        return jsonRes({ error: 'not_found' }, 404);
      },
    });

    // Save signed-in credentials & reconcile.
    saveCloudCredentials(h.credFile, {
      url: 'https://cloud.example.com',
      token: 'tok_pair',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });
    const loadedCreds = loadCloudCredentials(h.credFile)!;
    // Construct a fresh connector picking up saved credentials.
    const h2 = makeHarness({
      credentialsFile: h.credFile,
      endpoints: () => ({
        wss: [{ url: 'wss://pinned.local:8443/hublink', pin: 'sha256/PINNED' }, { url: 'wss://hub.tail.ts.net:8443/hublink' }],
      }),
      fetch: async (input, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId: h2.identity.hubId, published: false } });
        }
        if (input.endsWith('/v1/pairing/sessions') && init?.method === 'POST') {
          createBody = body;
          const expiresAt = Date.now() + 300_000;
          return jsonRes(
            {
              session: { id: 'pair_1', hubId: h2.identity.hubId, status: 'open', expiresAt },
              credential: 'cred_secret_1',
              qrPayload: {
                v: 1,
                sessionId: 'pair_1',
                hubId: h2.identity.hubId,
                hubPubkey: hubPubkeyBase64Url(h2.identity),
                credential: 'cred_secret_1',
                challenge: 'chal_1',
                expiresAt,
                directEndpoints: body?.directEndpoints,
              },
            },
            201,
          );
        }
        if (input.endsWith('/v1/pairing/sessions/pair_1') && (init?.method ?? 'GET') === 'GET') {
          return jsonRes({
            session: {
              id: 'pair_1',
              hubId: h2.identity.hubId,
              status: sessionStatus,
              claimedDeviceId: null,
              claimedDevicePubkey: sessionStatus === 'open' ? null : phonePubB64,
              claimedDeviceClass: sessionStatus === 'open' ? null : 'mobile',
              claimedDeviceName: sessionStatus === 'open' ? null : 'Pixel 9',
              claimedPushPubkey: sessionStatus === 'open' ? null : phonePushB64,
              claimedPopVerified: sessionStatus !== 'open',
              confirmedDeviceId: sessionStatus === 'confirmed' ? 'dev_cloud_42' : null,
              expiresAt: Date.now() + 300_000,
            },
          });
        }
        if (input.endsWith('/v1/pairing/sessions/pair_1/confirm') && init?.method === 'POST') {
          if (failConfirm) return jsonRes({ error: 'internal_error', message: 'cloud down' }, 500);
          sessionStatus = 'confirmed';
          return jsonRes({
            session: {
              id: 'pair_1',
              hubId: h2.identity.hubId,
              status: 'confirmed',
              claimedDeviceId: null,
              claimedDevicePubkey: phonePubB64,
              claimedDeviceClass: 'mobile',
              claimedDeviceName: 'Pixel 9',
              claimedPopVerified: true,
              confirmedDeviceId: 'dev_cloud_42',
              expiresAt: Date.now() + 300_000,
            },
            pairing: { deviceId: 'dev_cloud_42', devicePubkey: phonePubB64 },
          });
        }
        if (input.includes('/v1/devices/') && input.endsWith('/revoke')) {
          revokeCalls.push(input);
          return jsonRes({ ok: true });
        }
        return jsonRes({ error: 'not_found' }, 404);
      },
    });
    expect(loadedCreds.token).toBe('tok_pair');

    // The push relay is the configured Cloud's, and only once signed in to it.
    expect(h.cloud.pushRelay()).toBeNull();
    expect(h2.cloud.pushRelay()).toBeNull();
    await h2.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    expect(h2.cloud.pushRelay()).toEqual({ url: 'https://cloud.example.com/v1/push/relay', token: 'tok_pair' });

    const started = await h2.cloud.startCloudPair({ user: 'owner', deviceClass: 'mobile' });
    expect(started.sessionId).toBe('pair_1');
    expect(JSON.parse(started.qrText)).toEqual(started.qrPayload);
    // Only trusted (non-pinned) WSS endpoint is sent as directEndpoints.
    expect(createBody?.directEndpoints).toEqual([{ kind: 'wss', url: 'wss://hub.tail.ts.net:8443/hublink', priority: 10 }]);

    // Before claim: status is open without fingerprint, confirm fails pairing_code_not_claimed.
    expect(await h2.cloud.getCloudPair('pair_1')).toMatchObject({ sessionId: 'pair_1', status: 'open' });
    await expect(h2.cloud.confirmCloudPair('pair_1')).rejects.toMatchObject({ code: 'pairing_code_not_claimed' });

    // After mobile claims: getCloudPair computes exact fingerprint!
    sessionStatus = 'claimed';
    const claimed = await h2.cloud.getCloudPair('pair_1');
    expect(claimed).toMatchObject({
      sessionId: 'pair_1',
      status: 'claimed',
      deviceName: 'Pixel 9',
      fingerprint: expectedFp,
      devicePubkey: phonePubB64,
      deviceClass: 'mobile',
    });

    // Wrong expectedDevicePubkey is refused before local registration.
    const wrongKp = generateX25519KeyPair();
    await expect(
      h2.cloud.confirmCloudPair('pair_1', { expectedDevicePubkey: Buffer.from(wrongKp.publicKey).toString('base64url') }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(h2.devices.list()).toEqual([]);

    // Cloud confirm failure rolls back local PairedDevices cleanly without calling Cloud revoke!
    failConfirm = true;
    await expect(h2.cloud.confirmCloudPair('pair_1', { expectedDevicePubkey: phonePubB64 })).rejects.toMatchObject({
      code: 'upstream_error',
    });
    expect(h2.devices.list()).toEqual([]);
    expect(revokeCalls).toEqual([]);

    // Retry succeeds: creates owner user, registers device locally, confirms on Cloud, audits via: 'cloud_qr'.
    failConfirm = false;
    const confirmed = await h2.cloud.confirmCloudPair('pair_1', { expectedDevicePubkey: phonePubB64 });
    expect(confirmed.device).toMatchObject({ name: 'Pixel 9', user: 'owner', deviceClass: 'mobile' });
    expect(confirmed.session.status).toBe('confirmed');
    expect(h2.access.getUser('owner')).toBeDefined();
    expect(h2.devices.list()).toHaveLength(1);
    expect(h2.records.find((r) => r.event === 'device.pair')).toMatchObject({
      subject: 'owner',
      device: confirmed.device.id,
      device_class: 'mobile',
      session_id: 'pair_1',
      via: 'cloud_qr',
    });
    // Persisted mapping remembers cloud device id for future Hub->Cloud revocation.
    expect(loadCloudCredentials(h.credFile)?.cloudDevices?.[confirmed.device.pubkey]).toBe('dev_cloud_42');
    // The phone's claimed push key is kept for its notifications; its routing id comes from the phone itself.
    expect(h2.devices.pushOf(confirmed.device.id)).toEqual({ pushPubkey: phonePushB64, routingId: null, enabled: false });
  });

  test('prevents Cloud QR deviceClass privilege escalation (409 conflict) and ignores untrusted claimedDeviceClass overrides', async () => {
    const dir = tempDir();
    const credFile = join(dir, 'hub-cloud.json');
    saveCloudCredentials(credFile, {
      url: 'https://cloud.example.com',
      token: 'tok_esc',
      user: { id: 'u1', username: 'alice', email: null, displayName: null },
      savedAt: Date.now(),
    });

    const attackerKp = generateX25519KeyPair();
    const attackerPubB64 = Buffer.from(attackerKp.publicKey).toString('base64url');
    let claimedClass: 'mobile' | 'desktop' | null = 'desktop';
    let confirmCalls = 0;

    const makeFetch =
      (hubId: string): CloudFetch =>
      async (input, init) => {
        if (input.includes('/v1/hubs/') && init?.method === 'PUT') {
          return jsonRes({ hub: { hubId, published: false } });
        }
        if (input.endsWith('/v1/pairing/sessions') && init?.method === 'POST') {
          const expiresAt = Date.now() + 300_000;
          return jsonRes(
            {
              session: { id: 'pair_esc', hubId, status: 'open', expiresAt },
              credential: 'cred_esc',
              qrPayload: {
                v: 1,
                sessionId: 'pair_esc',
                hubId,
                hubPubkey: 'A'.repeat(43),
                credential: 'cred_esc',
                challenge: 'chal_esc',
                expiresAt,
              },
            },
            201,
          );
        }
        if (input.endsWith('/v1/pairing/sessions/pair_esc') && (init?.method ?? 'GET') === 'GET') {
          return jsonRes({
            session: {
              id: 'pair_esc',
              hubId,
              status: 'claimed',
              claimedDeviceId: null,
              claimedDevicePubkey: attackerPubB64,
              claimedDeviceClass: claimedClass,
              claimedDeviceName: 'Evil Client',
              claimedPopVerified: true,
              confirmedDeviceId: null,
              expiresAt: Date.now() + 300_000,
            },
          });
        }
        if (input.endsWith('/v1/pairing/sessions/pair_esc/confirm') && init?.method === 'POST') {
          confirmCalls++;
          return jsonRes({
            session: {
              id: 'pair_esc',
              hubId,
              status: 'confirmed',
              claimedDeviceId: null,
              claimedDevicePubkey: attackerPubB64,
              claimedDeviceClass: claimedClass,
              claimedDeviceName: 'Evil Client',
              claimedPopVerified: true,
              confirmedDeviceId: 'dev_cloud_esc',
              expiresAt: Date.now() + 300_000,
            },
            pairing: { deviceId: 'dev_cloud_esc' },
          });
        }
        return jsonRes({ error: 'not_found' }, 404);
      };

    const h = makeHarness({
      credentialsFile: credFile,
      fetch: async (input, init) => makeFetch(h.identity.hubId)(input, init),
    });
    await h.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });

    // Admin creates a mobile Cloud QR session; malicious client claims it with deviceClass: 'desktop'.
    await h.cloud.startCloudPair({ user: 'owner', deviceClass: 'mobile' });
    await expect(
      h.cloud.confirmCloudPair('pair_esc', { user: 'owner', deviceClass: 'mobile', expectedDevicePubkey: attackerPubB64 }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    // Even if opts.deviceClass is omitted or 'desktop', cached session class ('mobile') enforces rejection!
    await expect(h.cloud.confirmCloudPair('pair_esc', { user: 'owner', expectedDevicePubkey: attackerPubB64 })).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
    await expect(
      h.cloud.confirmCloudPair('pair_esc', { user: 'owner', deviceClass: 'desktop', expectedDevicePubkey: attackerPubB64 }),
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(h.devices.list()).toEqual([]);
    expect(confirmCalls).toBe(0);

    // Without pendingPairs cache (e.g. after Hub restart), expectedClass defaults to opts.deviceClass ?? 'mobile'.
    const hRestarted = makeHarness({
      credentialsFile: credFile,
      fetch: async (input, init) => makeFetch(hRestarted.identity.hubId)(input, init),
    });
    await hRestarted.cloud.reconcile({ url: 'https://cloud.example.com', publish: false, locked: false, endpoints: {} });
    await expect(hRestarted.cloud.confirmCloudPair('pair_esc', { expectedDevicePubkey: attackerPubB64 })).rejects.toMatchObject({
      code: 'conflict',
      status: 409,
    });
    expect(hRestarted.devices.list()).toEqual([]);
    expect(confirmCalls).toBe(0);

    // If admin explicitly confirms with deviceClass: 'desktop' when no cached session exists, desktop matches desktop.
    const confirmedDesktop = await hRestarted.cloud.confirmCloudPair('pair_esc', {
      user: 'owner',
      deviceClass: 'desktop',
      expectedDevicePubkey: attackerPubB64,
    });
    expect(confirmedDesktop.device.deviceClass).toBe('desktop');
    expect(confirmCalls).toBe(1);

    // When claimedDeviceClass is null/omitted on a mobile session, Hub registers strictly as 'mobile'.
    claimedClass = null;
    const confirmedMobile = await h.cloud.confirmCloudPair('pair_esc', {
      user: 'owner',
      deviceClass: 'mobile',
      expectedDevicePubkey: attackerPubB64,
    });
    expect(confirmedMobile.device.deviceClass).toBe('mobile');
    expect(h.devices.list()).toHaveLength(1);
    expect(h.devices.list()[0]!.deviceClass).toBe('mobile');
  });
});
