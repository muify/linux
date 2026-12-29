import {
  ACCOUNT_DEVICE_LABEL,
  ACCOUNT_STORE_VERSION,
  accountErrorMessage,
  cleanAccountToken,
  normalizeAccountBaseUrl,
  safeAccountBrowserUrl
} from '../shared/account';
import type {
  AccountAuthResult,
  AccountCaptcha,
  AccountCaptchaResult,
  AccountDeviceStartResult,
  AccountDeviceState,
  AccountError,
  AccountLoginInput,
  AccountRegisterInput,
  AccountStatus,
  AccountStatusResult,
  AccountStoreData,
  AccountStoredSession
} from '../shared/account';
import type { CloudState } from '../shared/cloud';
import type { JsonStore } from './store';
import { AccountClient, AccountClientError } from './account-client';
import type { AccountDevicePollPayload, AccountSessionPayload } from './account-client';

/** Minimal interface of Electron's `safeStorage` used for session token protection. */
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

export interface AccountServiceDeps {
  store: JsonStore<AccountStoreData>;
  cloudStore: JsonStore<CloudState>;
  safeStorage: SafeStorageAdapter;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  now?: () => number;
  openExternal?: (url: string) => Promise<void> | void;
  onState?: (status: AccountStatus) => void;
  /** Called after a successful login/register/device approval (or session restore). */
  onSignedIn?: (info: { baseUrl: string; token: string }) => Promise<void> | void;
  /** Called when the active session token goes away (sign out, expiry). */
  onAuthChanged?: () => Promise<void> | void;
  label?: string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}

export class AccountService {
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (id: unknown) => void;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  private session: AccountStoredSession | null = null;
  private token: string | null = null;
  private device: AccountDeviceState | null = null;
  private deviceCode: string | null = null;
  private deviceTimer: unknown = null;
  private devicePollIntervalMs = 2000;
  private deviceGeneration = 0;

  constructor(private readonly deps: AccountServiceDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.fetchImpl = deps.fetchImpl ?? fetch;
    if (deps.setTimer) {
      this.setTimer = deps.setTimer;
      this.clearTimer = deps.clearTimer ?? (() => undefined);
    } else {
      this.setTimer = (fn, ms) => {
        const handle = setTimeout(fn, ms);
        (handle as unknown as { unref?: () => void }).unref?.();
        return handle;
      };
      this.clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
    }
  }

  async init(options: { refresh?: boolean } = {}): Promise<AccountStatus> {
    await this.deps.store.load();
    await this.deps.cloudStore.load();
    const stored = this.deps.store.get();
    this.session = stored.session ? { ...stored.session } : null;
    this.token = this.session ? this.decodeToken(this.session) : null;
    if (this.session && !this.token) {
      // The encrypted token could not be decrypted (for example a missing keyring):
      // keep the record but force a fresh sign-in instead of silently discarding it.
      this.session = { ...this.session, expired: true };
      await this.saveStoredSession(this.session);
    }
    await this.migrateLegacyTokenInternal();
    if (options.refresh !== false && this.token) {
      await this.refreshMeInternal();
    }
    this.emit();
    return this.getStatus();
  }

  /** Moves a legacy plaintext cloud token out of CloudState into the account store. */
  async migrateLegacyToken(): Promise<boolean> {
    const migrated = await this.migrateLegacyTokenInternal();
    if (migrated) this.emit();
    return migrated;
  }

  private async migrateLegacyTokenInternal(): Promise<boolean> {
    const cloud = this.deps.cloudStore.get();
    const legacyToken = cleanAccountToken(cloud.token);
    if (!legacyToken) return false;
    this.clearDeviceFlowInternal();
    const encoded = this.encodeToken(legacyToken);
    const session: AccountStoredSession = {
      token: encoded.token,
      tokenEncrypted: encoded.tokenEncrypted,
      email: null,
      displayName: '',
      plan: '',
      user: null,
      usage: null,
      expired: false,
      updatedAt: this.now()
    };
    this.token = legacyToken;
    await this.saveStoredSession(session);
    await this.deps.cloudStore.save({ ...cloud, token: '' });
    return true;
  }

  getStatus(): AccountStatus {
    const session = this.session;
    return {
      signedIn: Boolean(session && !session.expired && this.token),
      expired: Boolean(session?.expired),
      email: session?.email ?? null,
      displayName: session?.displayName ?? '',
      plan: session?.plan ?? '',
      user: session?.user ?? null,
      usage: session?.usage ?? null,
      baseUrl: this.storedBaseUrl(),
      device: this.device ? { ...this.device } : null,
      tokenStorage: session ? (session.tokenEncrypted ? 'encrypted' : 'file') : 'none'
    };
  }

  /** Synchronous provider used by CloudService and the cloud audio proxy. */
  getActiveToken(): string | null {
    if (!this.session || this.session.expired || !this.token) return null;
    return this.token;
  }

  async setBaseUrl(raw: string): Promise<AccountStatusResult> {
    const normalized = normalizeAccountBaseUrl(raw);
    if (!normalized) {
      return {
        ok: false,
        status: this.getStatus(),
        error: { code: 'invalid_url', message: accountErrorMessage('invalid_url') }
      };
    }
    const cloud = this.deps.cloudStore.get();
    if (cloud.baseUrl !== normalized) {
      this.clearDeviceFlowInternal();
      try {
        await this.deps.cloudStore.save({ ...cloud, baseUrl: normalized });
      } catch {
        return {
          ok: false,
          status: this.getStatus(),
          error: { code: 'storage', message: 'Couldn’t save the Server URL. Try again.' }
        };
      }
      try {
        await this.deps.onAuthChanged?.();
      } catch {
        // Cloud status refresh is best-effort.
      }
    }
    this.emit();
    return { ok: true, status: this.getStatus() };
  }

  async getCaptcha(): Promise<AccountCaptchaResult> {
    const base = this.requireBaseUrl();
    if ('error' in base) return { ok: false, status: this.getStatus(), error: base.error };
    try {
      const captcha = await this.clientFor(base.baseUrl).getCaptcha();
      return { ok: true, status: this.getStatus(), captcha };
    } catch (error) {
      return { ok: false, status: this.getStatus(), error: this.toAccountError(error) };
    }
  }

  async register(input: AccountRegisterInput): Promise<AccountAuthResult> {
    const base = this.requireBaseUrl();
    if ('error' in base) return { ok: false, status: this.getStatus(), error: base.error };
    const client = this.clientFor(base.baseUrl);
    try {
      const payload = await client.register({
        email: typeof input.email === 'string' ? input.email : '',
        password: typeof input.password === 'string' ? input.password : '',
        captchaId: this.optionalText(input.captchaId),
        captchaAnswer: this.optionalText(input.captchaAnswer),
        displayName: this.optionalText(input.displayName)
      });
      await this.completeSignIn(payload);
      return { ok: true, status: this.getStatus() };
    } catch (error) {
      return await this.authErrorResult(client, error);
    }
  }

  async login(input: AccountLoginInput): Promise<AccountAuthResult> {
    const base = this.requireBaseUrl();
    if ('error' in base) return { ok: false, status: this.getStatus(), error: base.error };
    const client = this.clientFor(base.baseUrl);
    try {
      const payload = await client.login({
        email: typeof input.email === 'string' ? input.email : '',
        password: typeof input.password === 'string' ? input.password : '',
        captchaId: this.optionalText(input.captchaId),
        captchaAnswer: this.optionalText(input.captchaAnswer)
      });
      await this.completeSignIn(payload);
      return { ok: true, status: this.getStatus() };
    } catch (error) {
      return await this.authErrorResult(client, error);
    }
  }

  private async authErrorResult(client: AccountClient, error: unknown): Promise<AccountAuthResult> {
    const mapped = this.toAccountError(error);
    let captcha: AccountCaptcha | undefined;
    if (
      error instanceof AccountClientError &&
      (error.code === 'captcha_required' || error.code === 'captcha_invalid')
    ) {
      try {
        captcha = await client.getCaptcha();
      } catch {
        // The original auth error is still useful even if a fresh captcha fails.
      }
    }
    return {
      ok: false,
      status: this.getStatus(),
      error: mapped,
      ...(captcha ? { captcha } : {})
    };
  }

  async startDeviceFlow(): Promise<AccountDeviceStartResult> {
    const base = this.requireBaseUrl();
    if ('error' in base) return { ok: false, status: this.getStatus(), error: base.error };
    this.clearDeviceFlowInternal();
    const client = this.clientFor(base.baseUrl);
    let started;
    try {
      started = await client.deviceStart(this.deps.label ?? ACCOUNT_DEVICE_LABEL);
    } catch (error) {
      return { ok: false, status: this.getStatus(), error: this.toAccountError(error) };
    }
    const verificationUrl = safeAccountBrowserUrl(started.verificationUrl);
    if (!verificationUrl) {
      return {
        ok: false,
        status: this.getStatus(),
        error: { code: 'invalid_response', message: accountErrorMessage('invalid_response') }
      };
    }
    this.devicePollIntervalMs = started.interval * 1000;
    const generation = ++this.deviceGeneration;
    this.deviceCode = started.deviceCode;
    this.device = {
      userCode: started.userCode,
      verificationUrl,
      expiresAt: this.now() + started.expiresIn * 1000,
      status: 'pending'
    };
    if (this.deps.openExternal) {
      try {
        await this.deps.openExternal(verificationUrl);
      } catch {
        // The user can still open the displayed verification URL manually.
      }
    }
    if (generation === this.deviceGeneration) {
      this.scheduleDevicePoll(generation, this.devicePollIntervalMs);
    }
    this.emit();
    return { ok: true, status: this.getStatus() };
  }

  async cancelDeviceFlow(): Promise<AccountStatus> {
    this.clearDeviceFlowInternal();
    this.emit();
    return this.getStatus();
  }

  async openDevicePage(): Promise<boolean> {
    const url = this.device ? safeAccountBrowserUrl(this.device.verificationUrl) : null;
    if (!url || !this.deps.openExternal) return false;
    try {
      await this.deps.openExternal(url);
      return true;
    } catch {
      return false;
    }
  }

  async signOut(): Promise<AccountStatus> {
    this.clearDeviceFlowInternal();
    const token = this.token;
    const base = this.requireBaseUrl();
    if (token && 'baseUrl' in base) {
      try {
        await this.clientFor(base.baseUrl).logout(token);
      } catch {
        // Local sign-out must succeed even when the server cannot be reached.
      }
    }
    this.session = null;
    this.token = null;
    await this.deps.store.save({ version: ACCOUNT_STORE_VERSION, session: null });
    try {
      await this.deps.onAuthChanged?.();
    } catch {
      // Cloud status refresh is best-effort.
    }
    this.emit();
    return this.getStatus();
  }

  async refreshMe(): Promise<AccountStatus> {
    await this.refreshMeInternal();
    this.emit();
    return this.getStatus();
  }

  /** Marks the active session expired after the Cloud API rejects it with 401. */
  async markExpired(): Promise<void> {
    const changed = await this.markExpiredInternal();
    if (!changed) return;
    try {
      await this.deps.onAuthChanged?.();
    } catch {
      // Cloud status refresh is best-effort.
    }
    this.emit();
  }

  private async completeSignIn(payload: AccountSessionPayload): Promise<void> {
    const user = payload.user;
    const usage = payload.usage;
    const encoded = this.encodeToken(payload.token);
    const session: AccountStoredSession = {
      token: encoded.token,
      tokenEncrypted: encoded.tokenEncrypted,
      email: user?.email ?? null,
      displayName: user?.displayName ?? '',
      plan: user?.plan || payload.plan || usage?.plan || 'free',
      user,
      usage,
      expired: false,
      updatedAt: this.now()
    };
    this.clearDeviceFlowInternal();
    this.token = payload.token;
    await this.saveStoredSession(session);
    this.emit();
    try {
      await this.deps.onSignedIn?.({ baseUrl: this.storedBaseUrl(), token: payload.token });
    } catch {
      // Enabling the cloud archive is best-effort after a successful sign-in.
    }
    await this.refreshMeInternal();
    this.emit();
  }

  private async refreshMeInternal(): Promise<void> {
    const sessionBefore = this.session;
    const token = this.token;
    if (!sessionBefore || !token) return;
    const base = this.requireBaseUrl();
    if ('error' in base) return;
    try {
      const me = await this.clientFor(base.baseUrl).me(token);
      if (!this.session || this.token !== token) return;
      const next: AccountStoredSession = {
        ...this.session,
        email: me.user?.email ?? this.session.email,
        displayName: me.user?.displayName || this.session.displayName,
        plan: me.plan || me.user?.plan || this.session.plan || 'free',
        user: me.user ?? this.session.user,
        usage: me.usage ?? this.session.usage,
        expired: false,
        updatedAt: this.now()
      };
      await this.saveStoredSession(next);
    } catch (error) {
      if (error instanceof AccountClientError && (error.status === 401 || error.code === 'unauthorized')) {
        await this.markExpiredInternal();
      }
      // Network errors keep the cached profile and retry on the next refresh.
    }
  }

  private async markExpiredInternal(): Promise<boolean> {
    if (!this.session || this.session.expired) return false;
    const next: AccountStoredSession = { ...this.session, expired: true, updatedAt: this.now() };
    await this.saveStoredSession(next);
    return true;
  }

  private async saveStoredSession(session: AccountStoredSession): Promise<void> {
    this.session = session;
    await this.deps.store.save({ version: ACCOUNT_STORE_VERSION, session });
  }

  private scheduleDevicePoll(generation: number, delayMs: number): void {
    this.clearDeviceTimer();
    this.deviceTimer = this.setTimer(() => {
      this.deviceTimer = null;
      void this.pollDevice(generation);
    }, delayMs);
  }

  private async pollDevice(generation: number): Promise<void> {
    if (generation !== this.deviceGeneration) return;
    const device = this.device;
    const deviceCode = this.deviceCode;
    if (!device || !deviceCode || device.status !== 'pending') return;
    if (this.now() >= device.expiresAt) {
      this.finishDevice('expired');
      return;
    }
    const base = this.requireBaseUrl();
    if ('error' in base) {
      this.scheduleDevicePoll(generation, 2000);
      return;
    }
    let result: AccountDevicePollPayload;
    try {
      result = await this.clientFor(base.baseUrl).devicePoll(deviceCode);
    } catch (error) {
      if (generation !== this.deviceGeneration || this.deviceCode !== deviceCode) return;
      if (error instanceof AccountClientError && error.code === 'invalid_code') {
        this.finishDevice('expired', error.message);
        return;
      }
      if (this.now() >= device.expiresAt) {
        this.finishDevice('expired');
        return;
      }
      // Transient network / rate-limit failures keep polling until the code expires.
      const remaining = Math.max(250, device.expiresAt - this.now());
      this.scheduleDevicePoll(generation, Math.min(this.devicePollIntervalMs, remaining));
      return;
    }
    if (generation !== this.deviceGeneration || this.deviceCode !== deviceCode || !this.device) return;
    if (result.status === 'pending') {
      this.devicePollIntervalMs = result.interval * 1000;
      if (this.now() >= this.device.expiresAt) {
        this.finishDevice('expired');
      } else {
        this.scheduleDevicePoll(generation, this.devicePollIntervalMs);
      }
      return;
    }
    if (result.status === 'approved') {
      await this.completeSignIn(result);
      return;
    }
    if (result.status === 'expired') {
      this.finishDevice('expired');
      return;
    }
    this.finishDevice('denied', result.message);
  }

  private finishDevice(status: 'expired' | 'denied', message?: string): void {
    if (!this.device) return;
    this.device = {
      ...this.device,
      status,
      ...(message ? { message: message.slice(0, 240) } : {})
    };
    this.deviceCode = null;
    this.deviceGeneration += 1;
    this.clearDeviceTimer();
    this.emit();
  }

  private clearDeviceFlowInternal(): void {
    this.clearDeviceTimer();
    this.device = null;
    this.deviceCode = null;
    this.devicePollIntervalMs = 2000;
    this.deviceGeneration += 1;
  }

  private clearDeviceTimer(): void {
    if (this.deviceTimer === null) return;
    const timer = this.deviceTimer;
    this.deviceTimer = null;
    this.clearTimer(timer);
  }

  private requireBaseUrl(): { baseUrl: string } | { error: AccountError } {
    const raw = this.storedBaseUrl();
    const normalized = normalizeAccountBaseUrl(raw);
    if (!normalized) {
      return { error: { code: 'invalid_url', message: accountErrorMessage('invalid_url') } };
    }
    return { baseUrl: normalized };
  }

  private storedBaseUrl(): string {
    try {
      return this.deps.cloudStore.get().baseUrl;
    } catch {
      return '';
    }
  }

  private clientFor(baseUrl: string): AccountClient {
    return new AccountClient(baseUrl, this.fetchImpl, this.deps.label ?? ACCOUNT_DEVICE_LABEL);
  }

  private canEncryptToken(): boolean {
    try {
      if (!this.deps.safeStorage.isEncryptionAvailable()) return false;
      const platform = this.deps.platform ?? process.platform;
      if (platform === 'linux' && typeof this.deps.safeStorage.getSelectedStorageBackend === 'function') {
        if (this.deps.safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private encodeToken(rawToken: string): { token: string; tokenEncrypted: boolean } {
    if (this.canEncryptToken()) {
      try {
        const encrypted = this.deps.safeStorage.encryptString(rawToken);
        if (encrypted && encrypted.length > 0) {
          return { token: Buffer.from(encrypted).toString('base64'), tokenEncrypted: true };
        }
      } catch {
        // Fall through to the 0600 account file when OS encryption fails.
      }
    }
    return { token: rawToken, tokenEncrypted: false };
  }

  private decodeToken(session: AccountStoredSession): string | null {
    if (!session.tokenEncrypted) return cleanAccountToken(session.token);
    try {
      const encrypted = Buffer.from(session.token, 'base64');
      if (encrypted.length === 0) return null;
      return cleanAccountToken(this.deps.safeStorage.decryptString(encrypted));
    } catch {
      return null;
    }
  }

  private optionalText(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private toAccountError(error: unknown): AccountError {
    if (error instanceof AccountClientError) return { code: error.code, message: error.message };
    if (error instanceof Error && error.message.trim().length > 0) {
      return { code: 'unexpected', message: error.message.trim().slice(0, 240) };
    }
    return { code: 'unexpected', message: accountErrorMessage('network') };
  }

  private emit(): void {
    this.deps.onState?.(this.getStatus());
  }
}

