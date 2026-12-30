import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountService } from '../src/main/account-service';
import type { SafeStorageAdapter } from '../src/main/account-service';
import { JsonStore } from '../src/main/store';
import { defaultAccountStore, sanitizeAccountStore } from '../src/shared/account';
import type { AccountStatus, AccountStoreData } from '../src/shared/account';
import { DEFAULT_CLOUD_BASE_URL, defaultCloudState, sanitizeCloudState } from '../src/shared/cloud';
import type { CloudState } from '../src/shared/cloud';
import { makeTempDir } from './helpers';

const temps: string[] = [];
afterEach(async () => {
  await new Promise<void>((resolve) => setTimeout(resolve, 30));
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

interface FakeUser {
  id: string;
  email: string | null;
  username: string;
  password: string;
  displayName: string;
  plan: string;
  status: string;
}

interface FakeSession {
  kind: 'user' | 'api_key';
  user: FakeUser;
}

interface FakeDevice {
  deviceCode: string;
  userCode: string;
  status: 'pending' | 'approved' | 'expired' | 'denied';
  verificationUrl: string;
  email: string | null;
  used: boolean;
}

interface RecordedCall {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function statsJson() {
  return {
    updatedAt: 50,
    artists: { total: 1, followed: 1, saved: 0, metadataDone: 1, metadataPending: 0, metadataError: 0, verified: 0, autoVerified: 1, needsReview: 0, unverified: 0 },
    albums: { total: 1 },
    tracks: { total: 1, withAudio: 1, queued: 0, downloading: 0, failed: 0, needsSource: 0, noAudio: 0 },
    audio: { bytes: 12345 },
    archive: { completionPercent: 100, metadataPercent: 100 },
    jobs: { queued: 0, running: 0, done: 1, failed: 0, needsSource: 0 }
  };
}

function answerFor(prompt: string): string {
  const match = /^(\d+)\s*\+\s*(\d+)\s*=\s*\?$/.exec(prompt);
  if (!match) throw new Error(`Unexpected captcha prompt: ${prompt}`);
  return String(Number(match[1]) + Number(match[2]));
}

class FakeCloudServer {
  readonly baseUrl = 'https://cloud.example.test';
  readonly calls: RecordedCall[] = [];
  readonly issuedTokens: string[] = [];
  readonly users = new Map<string, FakeUser>();
  readonly usernameUsers = new Map<string, FakeUser>();
  readonly sessions = new Map<string, FakeSession>();
  readonly captchas = new Map<string, { answer: string; used: boolean }>();
  readonly devices = new Map<string, FakeDevice>();
  googleEnabled = false;
  requireLoginCaptcha = false;
  failRequests = false;
  private tokenSeq = 0;
  private captchaSeq = 0;
  private deviceSeq = 0;
  private userSeq = 0;
  private readonly pairs: Array<[number, number]> = [
    [7, 5],
    [3, 4],
    [8, 2],
    [6, 9]
  ];

  addUser(email: string, password: string, plan = 'free', displayName?: string, status = 'active'): FakeUser {
    const normalized = email.trim().toLowerCase();
    const user: FakeUser = {
      id: `user-${++this.userSeq}`,
      email: normalized,
      username: '',
      password,
      displayName: displayName ?? normalized.split('@')[0],
      plan,
      status
    };
    this.users.set(normalized, user);
    return user;
  }

  addUsernameUser(username: string, password: string, plan = 'free', displayName?: string, status = 'active'): FakeUser {
    const trimmed = username.trim();
    const normalized = trimmed.toLowerCase();
    const user: FakeUser = {
      id: `user-${++this.userSeq}`,
      email: null,
      username: trimmed,
      password,
      displayName: displayName ?? trimmed,
      plan,
      status
    };
    this.usernameUsers.set(normalized, user);
    return user;
  }

  addApiKey(token: string): FakeUser {
    const user: FakeUser = {
      id: `key-${++this.userSeq}`,
      email: null,
      username: '',
      password: '',
      displayName: 'API key',
      plan: 'member',
      status: 'active'
    };
    this.sessions.set(token, { kind: 'api_key', user });
    this.issuedTokens.push(token);
    return user;
  }

  issueSessionFor(email: string): string {
    const user = this.users.get(email.trim().toLowerCase());
    if (!user) throw new Error(`Unknown user: ${email}`);
    return this.issueSession(user);
  }

  private issueSession(user: FakeUser): string {
    this.tokenSeq += 1;
    const token = `mfs_${this.tokenSeq}_secret_token`;
    this.sessions.set(token, { kind: 'user', user });
    this.issuedTokens.push(token);
    return token;
  }

  revokeAllSessions(): void {
    this.sessions.clear();
  }

  approveDevice(userCode: string, email: string): void {
    const device = this.deviceByUserCode(userCode);
    device.status = 'approved';
    device.email = email.trim().toLowerCase();
  }

  expireDevice(userCode: string): void {
    this.deviceByUserCode(userCode).status = 'expired';
  }

  denyDevice(userCode: string): void {
    this.deviceByUserCode(userCode).status = 'denied';
  }

  private deviceByUserCode(userCode: string): FakeDevice {
    for (const device of this.devices.values()) {
      if (device.userCode === userCode) return device;
    }
    throw new Error(`Unknown user code: ${userCode}`);
  }

  callsFor(pathname: string): RecordedCall[] {
    return this.calls.filter((call) => call.path === pathname);
  }

  private usageFor(user: FakeUser) {
    const member = user.plan === 'member';
    return {
      day: '2026-12-29',
      resetsInMs: 3_600_000,
      plan: user.plan,
      streams: { used: member ? 12 : 2, limit: member ? null : 100 },
      downloads: { used: member ? 3 : 1, limit: member ? null : 2 },
      downloadBytes: member ? 5 * 1024 ** 3 : 0,
      downloadQuotaBytes: member ? 50 * 1024 ** 3 : null
    };
  }

  private publicUser(user: FakeUser) {
    return {
      id: user.id,
      email: user.email,
      username: user.username || null,
      displayName: user.displayName,
      plan: user.plan,
      status: user.status
    };
  }

  private sessionPayload(token: string, user: FakeUser) {
    return {
      token,
      user: this.publicUser(user),
      usage: this.usageFor(user),
      csrfToken: 'csrf-token',
      session: { id: 'session-1', client: 'desktop', expiresAt: 999999, absoluteExpiresAt: 999999 }
    };
  }

  private verifyCaptcha(body: Record<string, unknown>): boolean {
    const id = typeof body.captchaId === 'string' ? body.captchaId : '';
    const answer = body.captchaAnswer === undefined || body.captchaAnswer === null ? '' : String(body.captchaAnswer).trim();
    const record = this.captchas.get(id);
    if (!record || record.used || record.answer !== answer) return false;
    record.used = true;
    return true;
  }

  private header(call: RecordedCall, name: string): string {
    const lowered = name.toLowerCase();
    for (const [key, value] of Object.entries(call.headers)) {
      if (key.toLowerCase() === lowered) return value;
    }
    return '';
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  private error(status: number, code: string, message: string): Response {
    return this.json({ error: { code, message } }, status);
  }

  async handle(input: string, init?: RequestInit): Promise<Response> {
    if (this.failRequests) throw new TypeError('fetch failed');
    const pathname = new URL(input).pathname;
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    const call: RecordedCall = { path: pathname, method, headers, body };
    this.calls.push(call);

    if (method === 'GET' && pathname === '/v1/auth/config') {
      return this.json({ googleEnabled: this.googleEnabled, minPasswordLength: 10, captchaRequired: true });
    }

    if (method === 'GET' && pathname === '/v1/auth/captcha') {
      this.captchaSeq += 1;
      const [a, b] = this.pairs[(this.captchaSeq - 1) % this.pairs.length];
      const id = `cap-${this.captchaSeq}`;
      const prompt = `${a} + ${b} = ?`;
      this.captchas.set(id, { answer: String(a + b), used: false });
      return this.json({ id, prompt });
    }

    if (method === 'POST' && pathname === '/v1/auth/register') {
      const rawUsername = String(body?.username ?? '').trim();
      const username = rawUsername.toLowerCase();
      const email = String(body?.email ?? '').trim().toLowerCase();
      const password = String(body?.password ?? '');
      if (rawUsername && !/^[\p{L}\p{N}._-]{3,32}$/u.test(rawUsername)) {
        return this.error(400, 'invalid_username', 'Username must be 3-32 characters.');
      }
      if (password.length < 10) {
        return this.error(400, 'weak_password', 'Password must be at least 10 characters.');
      }
      if (!this.verifyCaptcha(body ?? {})) {
        return this.error(400, 'captcha_invalid', 'That captcha answer is wrong or expired. Try a new one.');
      }
      if (rawUsername) {
        if (this.usernameUsers.has(username)) {
          return this.error(409, 'username_taken', 'That username is already taken.');
        }
        const user = this.addUsernameUser(rawUsername, password);
        return this.json(this.sessionPayload(this.issueSession(user), user));
      }
      if (this.users.has(email)) {
        return this.error(409, 'email_taken', 'If that email already has an account, sign in instead.');
      }
      const user = this.addUser(email, password);
      return this.json(this.sessionPayload(this.issueSession(user), user));
    }

    if (method === 'POST' && pathname === '/v1/auth/login') {
      const identifier = String(body?.identifier ?? body?.email ?? '').trim().toLowerCase();
      const password = String(body?.password ?? '');
      if (this.requireLoginCaptcha) {
        if (!body?.captchaId || body.captchaAnswer === undefined || body.captchaAnswer === null) {
          return this.error(400, 'captcha_required', 'Enter the captcha answer to continue.');
        }
        if (!this.verifyCaptcha(body)) {
          return this.error(400, 'captcha_invalid', 'That captcha answer is wrong or expired. Try a new one.');
        }
      }
      const user = identifier.includes('@')
        ? this.users.get(identifier)
        : this.usernameUsers.get(identifier);
      if (!user || user.password !== password) {
        return this.error(401, 'invalid_credentials', 'That username or password does not match.');
      }
      if (user.status !== 'active') {
        return this.error(403, 'account_suspended', 'This account is suspended.');
      }
      return this.json(this.sessionPayload(this.issueSession(user), user));
    }

    if (method === 'GET' && pathname === '/v1/auth/me') {
      const authorization = this.header(call, 'authorization');
      const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
      const session = this.sessions.get(token);
      if (!session) {
        return this.error(401, 'unauthorized', 'Missing or invalid bearer token');
      }
      return this.json({
        kind: session.kind,
        plan: session.user.plan,
        csrfToken: 'csrf-token',
        user: this.publicUser(session.user),
        usage: this.usageFor(session.user),
        sessions: []
      });
    }

    if (method === 'POST' && pathname === '/v1/auth/device/start') {
      if (body?.client !== 'desktop') {
        return this.error(400, 'invalid_client', 'client must be desktop or android.');
      }
      this.deviceSeq += 1;
      const deviceCode = `mfd_${this.deviceSeq}`;
      const userCode = `CODE-${this.deviceSeq}`;
      const verificationUrl = `${this.baseUrl}/account/?device=${userCode}`;
      this.devices.set(deviceCode, {
        deviceCode,
        userCode,
        status: 'pending',
        verificationUrl,
        email: null,
        used: false
      });
      return this.json({ deviceCode, userCode, verificationUrl, expiresIn: 600, interval: 2 });
    }

    if (method === 'POST' && pathname === '/v1/auth/device/poll') {
      const deviceCode = String(body?.deviceCode ?? '');
      const device = this.devices.get(deviceCode);
      if (!device) return this.error(400, 'invalid_code', 'Unknown device code.');
      if (device.used || device.status === 'expired') return this.json({ status: 'expired' });
      if (device.status === 'pending') return this.json({ status: 'pending', interval: 2 });
      if (device.status === 'denied') return this.json({ status: 'denied', message: 'This account is suspended.' });
      const user = device.email ? this.users.get(device.email) : undefined;
      if (!user || user.status !== 'active') return this.json({ status: 'expired' });
      device.used = true;
      const token = this.issueSession(user);
      return this.json({ status: 'approved', ...this.sessionPayload(token, user) });
    }

    if (method === 'POST' && pathname === '/v1/auth/logout') {
      const authorization = this.header(call, 'authorization');
      const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
      this.sessions.delete(token);
      return this.json({ ok: true });
    }

    if (method === 'GET' && pathname === '/v1/stats') {
      return this.json(statsJson());
    }

    return new Response('not found', { status: 404 });
  }
}

function fakeSafeStorage(options: { available?: boolean; backend?: string } = {}): SafeStorageAdapter & {
  encrypted: string[];
} {
  const encrypted: string[] = [];
  return {
    encrypted,
    isEncryptionAvailable: () => options.available ?? true,
    encryptString: (plainText: string) => {
      encrypted.push(plainText);
      return Buffer.from(`enc:${plainText}`, 'utf8');
    },
    decryptString: (buffer: Buffer) => {
      const value = buffer.toString('utf8');
      if (!value.startsWith('enc:')) throw new Error('Unable to decrypt');
      return value.slice(4);
    },
    getSelectedStorageBackend: () => options.backend ?? 'gnome_libsecret'
  };
}

function createTimers() {
  let sequence = 0;
  let current = 0;
  const pending = new Map<number, { fn: () => void; at: number }>();
  const delays: number[] = [];
  return {
    delays,
    now: () => current,
    setTimer: (fn: () => void, ms: number) => {
      delays.push(ms);
      sequence += 1;
      pending.set(sequence, { fn, at: current + ms });
      return sequence;
    },
    clearTimer: (id: unknown) => {
      pending.delete(id as number);
    },
    count: () => pending.size,
    advance: async (ms: number) => {
      current += ms;
      const due = [...pending.entries()].filter(([, entry]) => entry.at <= current);
      for (const [id, entry] of due) {
        pending.delete(id);
        entry.fn();
      }
      await flush();
    }
  };
}

async function createHarness(
  options: {
    server?: FakeCloudServer;
    safeStorage?: SafeStorageAdapter;
    platform?: NodeJS.Platform;
    cloudState?: Partial<CloudState>;
  } = {}
) {
  const root = makeTempDir('muify-account-');
  temps.push(root);
  const server = options.server ?? new FakeCloudServer();
  const cloudStore = new JsonStore<CloudState>(
    path.join(root, 'cloud.json'),
    defaultCloudState,
    (raw) => sanitizeCloudState(raw)
  );
  const accountStore = new JsonStore<AccountStoreData>(
    path.join(root, 'account.json'),
    defaultAccountStore,
    (raw) => sanitizeAccountStore(raw)
  );
  await Promise.all([cloudStore.load(), accountStore.load()]);
  await cloudStore.save({
    ...defaultCloudState(),
    baseUrl: server.baseUrl,
    ...(options.cloudState ?? {})
  });
  const states: AccountStatus[] = [];
  const signedIn: Array<{ baseUrl: string; token: string }> = [];
  const opened: string[] = [];
  let authChanged = 0;
  const timers = createTimers();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
    server.handle(String(input), init)) as typeof fetch;
  const service = new AccountService({
    store: accountStore,
    cloudStore,
    safeStorage: options.safeStorage ?? fakeSafeStorage(),
    fetchImpl,
    platform: options.platform ?? 'linux',
    now: timers.now,
    openExternal: (url) => {
      opened.push(url);
    },
    onState: (status) => states.push(status),
    onSignedIn: (info) => {
      signedIn.push(info);
    },
    onAuthChanged: () => {
      authChanged += 1;
    },
    label: 'Test desktop',
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer
  });
  return {
    root,
    server,
    cloudStore,
    accountStore,
    service,
    timers,
    states,
    signedIn,
    opened,
    authChanged: () => authChanged
  };
}

describe('AccountService', () => {
  it('registers with a captcha, encrypts the session in account.json and never stores it in cloud.json', async () => {
    const h = await createHarness();
    await h.service.init({ refresh: false });

    const first = await h.service.getCaptcha();
    expect(first.ok).toBe(true);
    expect(first.captcha).toEqual({ id: 'cap-1', prompt: '7 + 5 = ?' });

    const wrong = await h.service.register({
      username: 'listener',
      password: 'correct horse battery',
      captchaId: first.captcha!.id,
      captchaAnswer: '99'
    });
    expect(wrong.ok).toBe(false);
    expect(wrong.error?.code).toBe('captcha_invalid');
    expect(wrong.captcha).toBeDefined();
    expect(wrong.captcha!.id).not.toBe(first.captcha!.id);
    expect(wrong.captcha!.prompt).toBe('3 + 4 = ?');

    const created = await h.service.register({
      username: 'listener',
      password: 'correct horse battery',
      captchaId: wrong.captcha!.id,
      captchaAnswer: answerFor(wrong.captcha!.prompt)
    });
    expect(created.ok).toBe(true);
    expect(created.status).toMatchObject({
      signedIn: true,
      expired: false,
      email: null,
      username: 'listener',
      displayName: 'listener',
      plan: 'free',
      googleEnabled: false,
      tokenStorage: 'encrypted'
    });
    expect(created.status.usage?.streams).toEqual({ used: 2, limit: 100 });
    expect(created.status.usage?.downloads).toEqual({ used: 1, limit: 2 });

    const token = h.server.issuedTokens[0];
    expect(h.service.getActiveToken()).toBe(token);
    expect(JSON.stringify(created)).not.toContain(token);
    expect(JSON.stringify(h.states)).not.toContain(token);

    const registerCall = h.server.callsFor('/v1/auth/register')[1];
    expect(registerCall.body).toMatchObject({
      username: 'listener',
      client: 'desktop',
      label: 'Test desktop',
      captchaId: 'cap-2',
      captchaAnswer: '7'
    });

    const persistedAccount = JSON.parse(fs.readFileSync(path.join(h.root, 'account.json'), 'utf8'));
    expect(persistedAccount.session).toMatchObject({
      tokenEncrypted: true,
      email: null,
      displayName: 'listener',
      plan: 'free',
      expired: false
    });
    expect(persistedAccount.session.token).not.toBe(token);
    expect(Buffer.from(persistedAccount.session.token, 'base64').toString('utf8')).toBe(`enc:${token}`);
    expect(persistedAccount.session).not.toHaveProperty('rawToken');

    const persistedCloud = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8'));
    expect(persistedCloud.token).toBe('');

    const meCalls = h.server.callsFor('/v1/auth/me');
    expect(meCalls.length).toBeGreaterThanOrEqual(1);
    const authHeader = Object.entries(meCalls[0].headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1];
    expect(authHeader).toBe(`Bearer ${token}`);
    expect(h.signedIn).toEqual([{ baseUrl: DEFAULT_CLOUD_BASE_URL, token }]);
  });

  it('stores the token in the 0600 account file when Linux safeStorage reports basic_text', async () => {
    const server = new FakeCloudServer();
    server.addUser('listener@example.com', 'correct horse battery');
    const h = await createHarness({
      server,
      safeStorage: fakeSafeStorage({ backend: 'basic_text' }),
      platform: 'linux'
    });
    await h.service.init({ refresh: false });
    const result = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(result.ok).toBe(true);
    expect(result.status.tokenStorage).toBe('file');

    const token = server.issuedTokens[0];
    const accountPath = path.join(h.root, 'account.json');
    const persistedAccount = JSON.parse(fs.readFileSync(accountPath, 'utf8'));
    expect(persistedAccount.session.tokenEncrypted).toBe(false);
    expect(persistedAccount.session.token).toBe(token);
    expect(fs.statSync(accountPath).mode & 0o777).toBe(0o600);
    const persistedCloud = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8'));
    expect(persistedCloud.token).toBe('');
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it('handles captcha_required and captcha_invalid on login with a fresh captcha each time', async () => {
    const server = new FakeCloudServer();
    server.addUser('listener@example.com', 'correct horse battery');
    server.requireLoginCaptcha = true;
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });

    const requested = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(requested.ok).toBe(false);
    expect(requested.error?.code).toBe('captcha_required');
    expect(requested.captcha?.prompt).toBe('7 + 5 = ?');

    const invalid = await h.service.login({
      identifier: 'listener@example.com',
      password: 'correct horse battery',
      captchaId: requested.captcha!.id,
      captchaAnswer: 'not the answer'
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.error?.code).toBe('captcha_invalid');
    expect(invalid.captcha).toBeDefined();
    expect(invalid.captcha!.id).not.toBe(requested.captcha!.id);

    const signedIn = await h.service.login({
      identifier: 'listener@example.com',
      password: 'correct horse battery',
      captchaId: invalid.captcha!.id,
      captchaAnswer: answerFor(invalid.captcha!.prompt)
    });
    expect(signedIn.ok).toBe(true);
    expect(signedIn.status.signedIn).toBe(true);
    expect(h.server.callsFor('/v1/auth/captcha')).toHaveLength(2);
    expect(h.server.callsFor('/v1/auth/me').length).toBeGreaterThanOrEqual(1);
  });

  it('maps invalid credentials, suspended accounts and network failures', async () => {
    const server = new FakeCloudServer();
    const user = server.addUser('listener@example.com', 'correct horse battery');
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });

    const wrong = await h.service.login({ identifier: 'listener@example.com', password: 'wrong password!!' });
    expect(wrong.ok).toBe(false);
    expect(wrong.error?.code).toBe('invalid_credentials');
    expect(wrong.error?.message).toMatch(/username or password/i);

    user.status = 'suspended';
    const suspended = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(suspended.ok).toBe(false);
    expect(suspended.error?.code).toBe('account_suspended');
    expect(suspended.error?.message).toMatch(/suspended/i);

    server.failRequests = true;
    const offline = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(offline.ok).toBe(false);
    expect(offline.error?.code).toBe('network');
    expect(h.service.getStatus().signedIn).toBe(false);
  });

  it('runs the device-link flow, opens the browser once, polls every 2s and stores the approved token', async () => {
    const server = new FakeCloudServer();
    server.addUser('device@example.com', 'correct horse battery');
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });

    const started = await h.service.startDeviceFlow();
    expect(started.ok).toBe(true);
    expect(started.status.device).toMatchObject({
      userCode: 'CODE-1',
      verificationUrl: `${server.baseUrl}/account/?device=CODE-1`,
      status: 'pending'
    });
    expect(h.opened).toEqual([`${server.baseUrl}/account/?device=CODE-1`]);
    expect(h.timers.delays).toEqual([2000]);
    expect(h.timers.count()).toBe(1);
    expect(server.callsFor('/v1/auth/device/start')[0].body).toMatchObject({
      client: 'desktop',
      label: 'Test desktop'
    });

    await h.timers.advance(2000);
    expect(server.callsFor('/v1/auth/device/poll')).toHaveLength(1);
    expect(h.service.getStatus().device?.status).toBe('pending');
    expect(h.timers.delays).toEqual([2000, 2000]);
    expect(h.timers.count()).toBe(1);

    server.approveDevice('CODE-1', 'device@example.com');
    await h.timers.advance(2000);
    await waitFor(() => h.signedIn.length === 1 && server.callsFor('/v1/auth/me').length >= 1);
    expect(server.callsFor('/v1/auth/device/poll')).toHaveLength(2);
    const status = h.service.getStatus();
    expect(status).toMatchObject({ signedIn: true, email: 'device@example.com', device: null });
    expect(h.timers.count()).toBe(0);
    expect(h.service.getActiveToken()).toBe(server.issuedTokens[0]);
    expect(h.signedIn).toHaveLength(1);
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'account.json'), 'utf8'));
    expect(persisted.session.tokenEncrypted).toBe(true);
  });

  it('stops device polling on expiry, denial and cancel', async () => {
    const server = new FakeCloudServer();
    server.addUser('device@example.com', 'correct horse battery');
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });

    await h.service.startDeviceFlow();
    server.expireDevice('CODE-1');
    await h.timers.advance(2000);
    expect(h.service.getStatus().device).toMatchObject({ status: 'expired' });
    expect(h.timers.count()).toBe(0);
    await h.timers.advance(10_000);
    expect(server.callsFor('/v1/auth/device/poll')).toHaveLength(1);

    await h.service.startDeviceFlow();
    server.denyDevice('CODE-2');
    await h.timers.advance(2000);
    expect(h.service.getStatus().device).toMatchObject({ status: 'denied' });
    expect(h.service.getStatus().device?.message).toMatch(/suspended/i);
    expect(h.timers.count()).toBe(0);

    await h.service.startDeviceFlow();
    expect(h.timers.count()).toBe(1);
    const cancelled = await h.service.cancelDeviceFlow();
    expect(cancelled.device).toBeNull();
    expect(h.timers.count()).toBe(0);
    await h.timers.advance(10_000);
    expect(server.callsFor('/v1/auth/device/poll')).toHaveLength(2);
    expect(h.service.getStatus().signedIn).toBe(false);
  });

  it('migrates a legacy plaintext cloud token into the encrypted account store and clears CloudState', async () => {
    const server = new FakeCloudServer();
    server.addUser('migrated@example.com', 'correct horse battery', 'member', 'Migrated');
    const legacyToken = server.issueSessionFor('migrated@example.com');
    const h = await createHarness({
      server,
      cloudState: { enabled: true, token: legacyToken }
    });

    const status = await h.service.init();
    expect(status).toMatchObject({
      signedIn: true,
      expired: false,
      email: 'migrated@example.com',
      plan: 'member',
      tokenStorage: 'encrypted'
    });
    expect(status.usage?.downloadQuotaBytes).toBe(50 * 1024 ** 3);
    expect(h.service.getActiveToken()).toBe(legacyToken);
    expect(h.cloudStore.get()).toMatchObject({ enabled: true, token: '' });
    const account = JSON.parse(fs.readFileSync(path.join(h.root, 'account.json'), 'utf8'));
    expect(account.session.tokenEncrypted).toBe(true);
    expect(account.session.token).not.toBe(legacyToken);
    expect(account.session.plan).toBe('member');
    const persistedCloud = JSON.parse(fs.readFileSync(path.join(h.root, 'cloud.json'), 'utf8'));
    expect(persistedCloud.token).toBe('');
    const meCall = server.callsFor('/v1/auth/me')[0];
    expect(Object.entries(meCall.headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1]).toBe(
      `Bearer ${legacyToken}`
    );
    expect(JSON.stringify(status)).not.toContain(legacyToken);
  });

  it('migrates a legacy token to a 0600 account file when OS encryption is unavailable', async () => {
    const server = new FakeCloudServer();
    server.addApiKey('mfy_legacy_api_key_123456');
    const h = await createHarness({
      server,
      safeStorage: fakeSafeStorage({ available: false }),
      cloudState: { enabled: true, token: 'mfy_legacy_api_key_123456' }
    });
    const status = await h.service.init();
    expect(status).toMatchObject({
      signedIn: true,
      plan: 'member',
      email: null,
      displayName: 'API key',
      tokenStorage: 'file'
    });
    const accountPath = path.join(h.root, 'account.json');
    const account = JSON.parse(fs.readFileSync(accountPath, 'utf8'));
    expect(account.session.tokenEncrypted).toBe(false);
    expect(account.session.token).toBe('mfy_legacy_api_key_123456');
    expect(fs.statSync(accountPath).mode & 0o777).toBe(0o600);
    expect(h.cloudStore.get().token).toBe('');
  });

  it('marks the session expired on 401 from /me and lets the user sign in again', async () => {
    const server = new FakeCloudServer();
    server.addUser('listener@example.com', 'correct horse battery');
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });
    const first = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(first.ok).toBe(true);
    const firstToken = h.service.getActiveToken();
    expect(firstToken).toBeTruthy();

    server.revokeAllSessions();
    const expired = await h.service.refreshMe();
    expect(expired).toMatchObject({ signedIn: false, expired: true, email: 'listener@example.com' });
    expect(h.service.getActiveToken()).toBeNull();
    const persisted = JSON.parse(fs.readFileSync(path.join(h.root, 'account.json'), 'utf8'));
    expect(persisted.session.expired).toBe(true);
    expect(persisted.session.email).toBe('listener@example.com');

    const second = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(second.ok).toBe(true);
    expect(second.status).toMatchObject({ signedIn: true, expired: false });
    expect(h.service.getActiveToken()).not.toBe(firstToken);

    await h.service.markExpired();
    expect(h.service.getStatus()).toMatchObject({ signedIn: false, expired: true });
    expect(h.service.getActiveToken()).toBeNull();
  });

  it('restores an encrypted session on the next start and refreshes /me', async () => {
    const server = new FakeCloudServer();
    server.addUser('listener@example.com', 'correct horse battery');
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });
    const login = await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    expect(login.ok).toBe(true);
    const token = server.issuedTokens[0];
    const meBefore = server.callsFor('/v1/auth/me').length;

    const cloudStore2 = new JsonStore<CloudState>(
      path.join(h.root, 'cloud.json'),
      defaultCloudState,
      (raw) => sanitizeCloudState(raw)
    );
    const accountStore2 = new JsonStore<AccountStoreData>(
      path.join(h.root, 'account.json'),
      defaultAccountStore,
      (raw) => sanitizeAccountStore(raw)
    );
    await Promise.all([cloudStore2.load(), accountStore2.load()]);
    const restarted = new AccountService({
      store: accountStore2,
      cloudStore: cloudStore2,
      safeStorage: fakeSafeStorage(),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) =>
        server.handle(String(input), init)) as typeof fetch,
      platform: 'linux',
      label: 'Test desktop'
    });
    const status = await restarted.init();
    expect(status).toMatchObject({
      signedIn: true,
      expired: false,
      email: 'listener@example.com',
      tokenStorage: 'encrypted'
    });
    expect(restarted.getActiveToken()).toBe(token);
    expect(server.callsFor('/v1/auth/me').length).toBeGreaterThan(meBefore);
  });

  it('signs out locally and revokes the server session', async () => {
    const server = new FakeCloudServer();
    server.addUser('listener@example.com', 'correct horse battery');
    const h = await createHarness({ server });
    await h.service.init({ refresh: false });
    await h.service.login({ identifier: 'listener@example.com', password: 'correct horse battery' });
    const token = h.service.getActiveToken()!;
    const before = h.authChanged();

    const status = await h.service.signOut();
    expect(status).toMatchObject({ signedIn: false, expired: false, email: null, usage: null });
    expect(h.service.getActiveToken()).toBeNull();
    expect(h.authChanged()).toBeGreaterThan(before);
    const logoutCall = server.callsFor('/v1/auth/logout')[0];
    expect(Object.entries(logoutCall.headers).find(([key]) => key.toLowerCase() === 'authorization')?.[1]).toBe(
      `Bearer ${token}`
    );
    expect(server.sessions.has(token)).toBe(false);
    const account = JSON.parse(fs.readFileSync(path.join(h.root, 'account.json'), 'utf8'));
    expect(account.session).toBeNull();
  });

  it('always uses the built-in cloud endpoint and migrates legacy custom base URLs', async () => {
    const h = await createHarness({ cloudState: { baseUrl: 'http://example.com' } });
    await h.service.init({ refresh: false });

    expect(h.service.getStatus().baseUrl).toBe(DEFAULT_CLOUD_BASE_URL);
    expect(h.cloudStore.get().baseUrl).toBe(DEFAULT_CLOUD_BASE_URL);
    expect('setBaseUrl' in h.service).toBe(false);

    const captcha = await h.service.getCaptcha();
    expect(captcha.ok).toBe(true);
    expect(h.server.callsFor('/v1/auth/captcha')).toHaveLength(1);
  });

  it('reads Google sign-in availability from /v1/auth/config', async () => {
    const server = new FakeCloudServer();
    server.googleEnabled = true;
    const h = await createHarness({ server });
    const status = await h.service.init({ refresh: false });
    expect(status.googleEnabled).toBe(true);
    expect(server.callsFor('/v1/auth/config')).toHaveLength(1);
  });
});
