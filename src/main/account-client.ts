import {
  ACCOUNT_CLIENT,
  ACCOUNT_DEVICE_LABEL,
  accountErrorMessage,
  cleanAccountToken,
  safeAccountBrowserUrl,
  sanitizeAccountCaptcha,
  sanitizeAccountUsage,
  sanitizeAccountUser
} from '../shared/account';
import type { AccountCaptcha, AccountUsage, AccountUser } from '../shared/account';

/** HTTP client for the Muify Cloud `/v1/auth` endpoints. */

export class AccountClientError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: string = 'network',
    readonly serverMessage = ''
  ) {
    super(message);
    this.name = 'AccountClientError';
  }
}

export interface AccountSessionPayload {
  token: string;
  user: AccountUser | null;
  usage: AccountUsage | null;
  plan: string;
}

export interface AccountMePayload {
  kind: string;
  plan: string;
  user: AccountUser | null;
  usage: AccountUsage | null;
}

export interface AccountDeviceStartPayload {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

export type AccountDevicePollPayload =
  | { status: 'pending'; interval: number }
  | ({ status: 'approved' } & AccountSessionPayload)
  | { status: 'expired' }
  | { status: 'denied'; message: string };

export interface AccountRegisterRequest {
  username: string;
  password: string;
  captchaId?: string;
  captchaAnswer?: string;
}

export interface AccountLoginRequest {
  identifier: string;
  password: string;
  captchaId?: string;
  captchaAnswer?: string;
}

export interface AccountConfigPayload {
  googleEnabled: boolean;
}

const USER_AGENT = 'Muify/1.0 (Linux; local music client)';
const REQUEST_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 500): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function fallbackCodeForStatus(status: number): string {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server_error';
  return 'request_failed';
}

function parseSessionPayload(raw: unknown): AccountSessionPayload {
  if (!isRecord(raw)) {
    throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
  }
  const token = cleanAccountToken(raw.token);
  if (!token) {
    throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
  }
  const user = sanitizeAccountUser(raw.user);
  const usage = sanitizeAccountUsage(raw.usage);
  const plan = text(raw.plan, 40) || usage?.plan || user?.plan || 'free';
  return { token, user, usage, plan };
}

export class AccountClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly label: string = ACCOUNT_DEVICE_LABEL
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private url(pathname: string): string {
    return `${this.baseUrl}${pathname}`;
  }

  private async requestJson(
    pathname: string,
    init: { method?: 'GET' | 'POST'; body?: unknown; token?: string | null } = {}
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': USER_AGENT
    };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    let bodyText = '';
    try {
      response = await this.fetchImpl(this.url(pathname), {
        method: init.method ?? 'GET',
        headers,
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: controller.signal
      });
      bodyText = await response.text();
    } catch (error) {
      if (error instanceof AccountClientError) throw error;
      if (controller.signal.aborted) {
        throw new AccountClientError(accountErrorMessage('timeout'), null, 'timeout');
      }
      throw new AccountClientError(accountErrorMessage('network'), null, 'network');
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown = null;
    if (bodyText.length > 0) {
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const envelope = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : null;
      const serverMessage = envelope ? text(envelope.message, 240) : '';
      const code = (envelope ? text(envelope.code, 80) : '') || fallbackCodeForStatus(response.status);
      throw new AccountClientError(accountErrorMessage(code, serverMessage), response.status, code, serverMessage);
    }
    if (parsed === null) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), response.status, 'invalid_response');
    }
    return parsed;
  }

  async getConfig(): Promise<AccountConfigPayload> {
    const raw = await this.requestJson('/v1/auth/config');
    if (!isRecord(raw)) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
    }
    return { googleEnabled: raw.googleEnabled === true };
  }

  async getCaptcha(): Promise<AccountCaptcha> {
    const raw = await this.requestJson('/v1/auth/captcha');
    const captcha = sanitizeAccountCaptcha(raw);
    if (!captcha) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
    }
    return captcha;
  }

  async register(input: AccountRegisterRequest): Promise<AccountSessionPayload> {
    const body: Record<string, unknown> = {
      username: input.username.trim(),
      password: input.password,
      client: ACCOUNT_CLIENT,
      label: this.label
    };
    if (input.captchaId !== undefined) body.captchaId = input.captchaId;
    if (input.captchaAnswer !== undefined) body.captchaAnswer = input.captchaAnswer;
    const raw = await this.requestJson('/v1/auth/register', { method: 'POST', body });
    return parseSessionPayload(raw);
  }

  async login(input: AccountLoginRequest): Promise<AccountSessionPayload> {
    const body: Record<string, unknown> = {
      identifier: input.identifier.trim(),
      password: input.password,
      client: ACCOUNT_CLIENT,
      label: this.label
    };
    if (input.captchaId !== undefined) body.captchaId = input.captchaId;
    if (input.captchaAnswer !== undefined) body.captchaAnswer = input.captchaAnswer;
    const raw = await this.requestJson('/v1/auth/login', { method: 'POST', body });
    return parseSessionPayload(raw);
  }

  async me(token: string): Promise<AccountMePayload> {
    const raw = await this.requestJson('/v1/auth/me', { token });
    if (!isRecord(raw)) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
    }
    const user = sanitizeAccountUser(raw.user);
    const usage = sanitizeAccountUsage(raw.usage);
    const plan = text(raw.plan, 40) || usage?.plan || user?.plan || 'free';
    return { kind: text(raw.kind, 40), plan, user, usage };
  }

  async deviceStart(label: string = this.label): Promise<AccountDeviceStartPayload> {
    const raw = await this.requestJson('/v1/auth/device/start', {
      method: 'POST',
      body: { client: ACCOUNT_CLIENT, label }
    });
    if (!isRecord(raw)) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
    }
    const deviceCode = text(raw.deviceCode, 512);
    const userCode = text(raw.userCode, 64);
    const verificationUrl = text(raw.verificationUrl, 2048);
    if (!deviceCode || !userCode || !safeAccountBrowserUrl(verificationUrl)) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
    }
    const expiresIn = Math.min(3600, Math.max(30, Math.trunc(positiveNumber(raw.expiresIn, 600))));
    const interval = Math.min(10, Math.max(1, Math.trunc(positiveNumber(raw.interval, 2))));
    return { deviceCode, userCode, verificationUrl, expiresIn, interval };
  }

  async devicePoll(deviceCode: string): Promise<AccountDevicePollPayload> {
    const raw = await this.requestJson('/v1/auth/device/poll', {
      method: 'POST',
      body: { deviceCode }
    });
    if (!isRecord(raw)) {
      throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
    }
    const status = text(raw.status, 20);
    if (status === 'pending') {
      return { status: 'pending', interval: Math.min(10, Math.max(1, Math.trunc(positiveNumber(raw.interval, 2)))) };
    }
    if (status === 'approved') {
      const payload = parseSessionPayload(raw);
      return { status: 'approved', ...payload };
    }
    if (status === 'expired') return { status: 'expired' };
    if (status === 'denied') {
      return { status: 'denied', message: text(raw.message, 240) || accountErrorMessage('account_suspended') };
    }
    throw new AccountClientError(accountErrorMessage('invalid_response'), 200, 'invalid_response');
  }

  async logout(token: string): Promise<void> {
    await this.requestJson('/v1/auth/logout', { method: 'POST', token });
  }
}
