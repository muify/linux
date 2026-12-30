import { describe, expect, it } from 'vitest';
import { AccountClient, AccountClientError } from '../src/main/account-client';
import {
  accountErrorMessage,
  accountPlanLabel,
  defaultAccountStore,
  normalizeAccountBaseUrl,
  safeAccountBrowserUrl,
  sanitizeAccountStore
} from '../src/shared/account';

const BASE = 'https://cloud.example.test';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function makeFetch(handler: (call: RecordedCall) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    };
    calls.push(call);
    return await handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const USER = {
  id: 'user-1',
  email: null,
  username: 'listener',
  displayName: 'Listener',
  plan: 'free',
  status: 'active'
};

const USAGE = {
  day: '2026-12-29',
  resetsInMs: 3_600_000,
  plan: 'free',
  streams: { used: 3, limit: 100 },
  downloads: { used: 1, limit: 2 },
  downloadBytes: 0,
  downloadQuotaBytes: null
};

describe('account shared helpers', () => {
  it('accepts https URLs and loopback http, rejecting other http hosts', () => {
    expect(normalizeAccountBaseUrl('https://muify.example.test/')).toBe('https://muify.example.test');
    expect(normalizeAccountBaseUrl('https://host.example/cloud/')).toBe('https://host.example/cloud');
    expect(normalizeAccountBaseUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(normalizeAccountBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787');
    expect(normalizeAccountBaseUrl('http://[::1]:8787')).toBe('http://[::1]:8787');
    expect(normalizeAccountBaseUrl('http://example.com')).toBeNull();
    expect(normalizeAccountBaseUrl('http://10.0.0.5:8787')).toBeNull();
    expect(normalizeAccountBaseUrl('ftp://example.com')).toBeNull();
    expect(normalizeAccountBaseUrl('https://user:pass@example.com')).toBeNull();
    expect(normalizeAccountBaseUrl('not a url')).toBeNull();
    expect(safeAccountBrowserUrl('https://muify.example/account/?device=ABCD-1234')).toBe(
      'https://muify.example/account/?device=ABCD-1234'
    );
    expect(safeAccountBrowserUrl('http://example.com/account')).toBeNull();
    expect(safeAccountBrowserUrl('javascript:alert(1)')).toBeNull();
    expect(safeAccountBrowserUrl('http://localhost:8787/account')).toBe('http://localhost:8787/account');
  });

  it('maps server error codes to inline messages', () => {
    const codes = [
      'invalid_credentials',
      'username_taken',
      'invalid_username',
      'email_taken',
      'weak_password',
      'captcha_required',
      'captcha_invalid',
      'rate_limited',
      'account_suspended',
      'google_unavailable',
      'network'
    ];
    const messages = codes.map((code) => accountErrorMessage(code));
    for (const message of messages) expect(message.length).toBeGreaterThan(10);
    expect(new Set(messages).size).toBe(codes.length);
    expect(accountErrorMessage('invalid_credentials')).toMatch(/username or password/i);
    expect(accountErrorMessage('username_taken')).toMatch(/username/i);
    expect(accountErrorMessage('email_taken')).toMatch(/already exists/i);
    expect(accountErrorMessage('captcha_required')).toMatch(/captcha/i);
    expect(accountErrorMessage('account_suspended')).toMatch(/suspended/i);
    expect(accountErrorMessage('google_unavailable')).toMatch(/google/i);
    expect(accountErrorMessage('network')).toMatch(/reach|connection|server/i);
    expect(accountErrorMessage('some_unknown_code', 'Server says no.')).toBe('Server says no.');
  });

  it('labels plans for the badge', () => {
    expect(accountPlanLabel('free')).toBe('Free');
    expect(accountPlanLabel('member')).toBe('Member');
    expect(accountPlanLabel('operator')).toBe('Operator');
    expect(accountPlanLabel('')).toBe('Free');
  });

  it('round-trips account store data and rejects corrupt values', () => {
    expect(defaultAccountStore()).toEqual({ version: 1, session: null });
    const store = {
      version: 1,
      session: {
        token: 'encrypted-blob',
        tokenEncrypted: true,
        email: 'listener@example.com',
        displayName: 'Listener',
        plan: 'member',
        user: USER,
        usage: USAGE,
        expired: false,
        updatedAt: 123456
      }
    };
    expect(sanitizeAccountStore(store)).toEqual(store);
    expect(sanitizeAccountStore({ version: 1, session: null })).toEqual({ version: 1, session: null });
    expect(sanitizeAccountStore({ ...store, version: 2 })).toBeNull();
    expect(sanitizeAccountStore({ ...store, session: { ...store.session, token: '' } })).toBeNull();
    expect(sanitizeAccountStore({ ...store, session: { ...store.session, token: 'has space' } })).toBeNull();
    expect(sanitizeAccountStore('nope')).toBeNull();
  });
});

describe('AccountClient', () => {
  it('fetches and validates a captcha challenge', async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ id: 'cap-1', prompt: '7 + 5 = ?' }));
    const client = new AccountClient(`${BASE}/`, fetchImpl, 'Muify Linux desktop');
    await expect(client.getCaptcha()).resolves.toEqual({ id: 'cap-1', prompt: '7 + 5 = ?' });
    expect(calls[0].url).toBe(`${BASE}/v1/auth/captcha`);
    expect(calls[0].method).toBe('GET');
  });

  it('reads auth config capabilities', async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ googleEnabled: true }));
    const client = new AccountClient(BASE, fetchImpl);
    await expect(client.getConfig()).resolves.toEqual({ googleEnabled: true });
    expect(calls[0].url).toBe(`${BASE}/v1/auth/config`);
    expect(calls[0].method).toBe('GET');
  });

  it('registers a native desktop session with username and captcha fields', async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse({ token: 'mfs_token_1', user: USER, usage: USAGE, csrfToken: 'csrf', session: { id: 's1' } })
    );
    const client = new AccountClient(BASE, fetchImpl, 'Test desktop');
    const payload = await client.register({
      username: ' listener ',
      password: 'correct horse battery',
      captchaId: 'cap-1',
      captchaAnswer: '12'
    });
    expect(payload).toMatchObject({ token: 'mfs_token_1', plan: 'free' });
    expect(payload.user).toMatchObject({ username: 'listener', email: null, plan: 'free' });
    expect(payload.usage?.streams).toEqual({ used: 3, limit: 100 });
    const call = calls[0];
    expect(call.url).toBe(`${BASE}/v1/auth/register`);
    expect(call.method).toBe('POST');
    expect(call.headers['Content-Type']).toBe('application/json');
    expect(call.body).toEqual({
      username: 'listener',
      password: 'correct horse battery',
      client: 'desktop',
      label: 'Test desktop',
      captchaId: 'cap-1',
      captchaAnswer: '12'
    });
  });

  it('logs in and sends optional captcha fields only when provided', async () => {
    const { fetchImpl, calls } = makeFetch(() => jsonResponse({ token: 'mfs_token_2', user: USER, usage: USAGE }));
    const client = new AccountClient(BASE, fetchImpl);
    await client.login({ identifier: 'listener', password: 'pw' });
    expect(calls[0].body).toMatchObject({ identifier: 'listener', client: 'desktop', label: 'Muify Linux desktop' });
    expect(calls[0].body).not.toHaveProperty('captchaId');
    await client.login({ identifier: 'listener', password: 'pw', captchaId: 'cap-2', captchaAnswer: '9' });
    expect(calls[1].body).toMatchObject({ captchaId: 'cap-2', captchaAnswer: '9' });
  });

  it('parses server error envelopes into AccountClientError codes', async () => {
    const cases: Array<[number, string]> = [
      [401, 'invalid_credentials'],
      [400, 'captcha_required'],
      [400, 'captcha_invalid'],
      [409, 'email_taken'],
      [400, 'weak_password'],
      [403, 'account_suspended'],
      [429, 'rate_limited'],
      [503, 'google_unavailable']
    ];
    for (const [status, code] of cases) {
      const { fetchImpl } = makeFetch(() =>
        jsonResponse({ error: { code, message: 'server detail' } }, status)
      );
      const client = new AccountClient(BASE, fetchImpl);
      const error = await client.login({ identifier: 'listener', password: 'pw' }).catch((caught) => caught);
      expect(error).toBeInstanceOf(AccountClientError);
      expect(error).toMatchObject({ status, code });
      expect(error.message).toBe(accountErrorMessage(code));
    }
  });

  it('falls back to rate_limited for a 429 without an error envelope', async () => {
    const { fetchImpl } = makeFetch(() => new Response('slow down', { status: 429 }));
    const client = new AccountClient(BASE, fetchImpl);
    const error = await client.getCaptcha().catch((caught) => caught);
    expect(error).toBeInstanceOf(AccountClientError);
    expect(error).toMatchObject({ status: 429, code: 'rate_limited' });
  });

  it('reports fetch failures as a friendly network error', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = new AccountClient(BASE, fetchImpl);
    const error = await client.getCaptcha().catch((caught) => caught);
    expect(error).toBeInstanceOf(AccountClientError);
    expect(error).toMatchObject({ status: null, code: 'network' });
    expect(error.message).toBe(accountErrorMessage('network'));
  });

  it('calls /v1/auth/me with bearer auth and returns plan, user and usage', async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse({ kind: 'user', plan: 'member', user: { ...USER, plan: 'member' }, usage: { ...USAGE, plan: 'member' } })
    );
    const client = new AccountClient(BASE, fetchImpl);
    const me = await client.me('mfs_TOKEN');
    expect(calls[0].url).toBe(`${BASE}/v1/auth/me`);
    expect(calls[0].headers.Authorization).toBe('Bearer mfs_TOKEN');
    expect(me).toMatchObject({ kind: 'user', plan: 'member' });
    expect(me.user?.plan).toBe('member');
  });

  it('starts the device flow and normalizes the verification URL', async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      jsonResponse({
        deviceCode: 'mfd_1',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://cloud.example.test/account/?device=ABCD-1234',
        expiresIn: 600,
        interval: 2
      })
    );
    const client = new AccountClient(BASE, fetchImpl);
    const started = await client.deviceStart();
    expect(started).toEqual({
      deviceCode: 'mfd_1',
      userCode: 'ABCD-1234',
      verificationUrl: 'https://cloud.example.test/account/?device=ABCD-1234',
      expiresIn: 600,
      interval: 2
    });
    expect(calls[0].url).toBe(`${BASE}/v1/auth/device/start`);
    expect(calls[0].body).toMatchObject({ client: 'desktop', label: 'Muify Linux desktop' });
  });

  it('parses device poll pending, approved, expired and denied responses', async () => {
    const responses: unknown[] = [
      { status: 'pending', interval: 2 },
      { status: 'approved', token: 'mfs_device_token', user: USER, usage: USAGE },
      { status: 'expired' },
      { status: 'denied', message: 'This account is suspended.' }
    ];
    let index = 0;
    const { fetchImpl, calls } = makeFetch(() => jsonResponse(responses[index++]));
    const client = new AccountClient(BASE, fetchImpl);
    await expect(client.devicePoll('mfd_1')).resolves.toEqual({ status: 'pending', interval: 2 });
    await expect(client.devicePoll('mfd_1')).resolves.toMatchObject({
      status: 'approved',
      token: 'mfs_device_token',
      plan: 'free'
    });
    await expect(client.devicePoll('mfd_1')).resolves.toEqual({ status: 'expired' });
    await expect(client.devicePoll('mfd_1')).resolves.toEqual({
      status: 'denied',
      message: 'This account is suspended.'
    });
    expect(calls.every((call) => call.url === `${BASE}/v1/auth/device/poll`)).toBe(true);
    expect(calls[0].body).toEqual({ deviceCode: 'mfd_1' });
  });

  it('rejects malformed auth responses', async () => {
    const { fetchImpl } = makeFetch(() => jsonResponse({ user: USER }));
    const client = new AccountClient(BASE, fetchImpl);
    const error = await client.login({ identifier: 'listener', password: 'pw' }).catch((caught) => caught);
    expect(error).toBeInstanceOf(AccountClientError);
    expect(error).toMatchObject({ code: 'invalid_response' });
  });
});
