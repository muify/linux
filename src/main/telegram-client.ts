import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  invalidTelegramTokenMessage,
  normalizeTelegramToken,
  parseTelegramBotInfo,
  parseTelegramRemoteFile,
  normalizeTelegramProxyUrl,
  parseTelegramUpdates,
  telegramServerConfig
} from '../shared/telegram';
import type { TelegramBotInfo, TelegramRemoteFile, TelegramUpdate } from '../shared/telegram';

/** Minimal official Telegram Bot API client (cloud or self-hosted local Bot API server). */

export type TelegramErrorReason =
  | 'invalid_token'
  | 'webhook_active'
  | 'polling_conflict'
  | 'rate_limited'
  | 'too_large'
  | 'bad_request'
  | 'server'
  | 'network'
  | 'malformed'
  | 'other';

export class TelegramClientError extends Error {
  constructor(
    readonly reason: TelegramErrorReason,
    message: string,
    readonly code: number | null = null,
    readonly retryAfterSeconds: number | null = null
  ) {
    super(message);
    this.name = 'TelegramClientError';
  }
}

export function tooLargeTelegramError(): TelegramClientError {
  return new TelegramClientError(
    'too_large',
    'That file is above the Bot API download limit (20 MB on the cloud API, 2 GB on a local Bot API server).',
    400
  );
}

function malformedTelegramError(): TelegramClientError {
  return new TelegramClientError('malformed', "Telegram sent a response Muify couldn't read. Try again.");
}

function networkTelegramError(): TelegramClientError {
  return new TelegramClientError(
    'network',
    "Couldn't reach Telegram. Check your internet connection and the Telegram proxy setting, then try again."
  );
}

export interface TelegramProxyFetchHandle {
  fetchImpl: typeof fetch;
  close: () => void;
}

/**
 * Build a fetch implementation that routes ONLY Telegram API/file requests
 * through an HTTP(S) proxy. Undici is loaded lazily so a direct connection
 * pays no startup cost.
 */
export function createTelegramProxyFetch(proxyUrl: string): TelegramProxyFetchHandle | null {
  const normalized = normalizeTelegramProxyUrl(proxyUrl);
  if (!normalized) return null;
  let agent: { close?: () => Promise<void> } | null = null;
  let undiciPromise: Promise<typeof import('undici')> | null = null;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (!undiciPromise) undiciPromise = import('undici');
    const undici = await undiciPromise;
    if (!agent) agent = new undici.ProxyAgent(normalized);
    const requestUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const response = await undici.fetch(requestUrl, {
      ...(init as Record<string, unknown>),
      dispatcher: agent
    } as never);
    return response as unknown as Response;
  }) as typeof fetch;
  return {
    fetchImpl,
    close: () => {
      const current = agent;
      agent = null;
      undiciPromise = null;
      if (current?.close) void current.close().catch(() => undefined);
    }
  };
}

function cleanDescription(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 240);
}

export function mapTelegramError(httpStatus: number, body: unknown, retryAfterHeader: number | null = null): TelegramClientError {
  const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const code =
    typeof record.error_code === 'number' && Number.isFinite(record.error_code) && record.error_code > 0
      ? Math.trunc(record.error_code)
      : httpStatus > 0
        ? httpStatus
        : 0;
  const description = cleanDescription(record.description);
  const lower = description.toLowerCase();
  const parameters =
    record.parameters && typeof record.parameters === 'object' && !Array.isArray(record.parameters)
      ? (record.parameters as Record<string, unknown>)
      : {};
  const retryRaw = typeof parameters.retry_after === 'number' ? parameters.retry_after : retryAfterHeader;
  const retryAfter = retryRaw !== null && Number.isFinite(retryRaw) && retryRaw > 0 ? Math.trunc(retryRaw) : null;

  if (code === 401 || lower.includes('unauthorized')) {
    return new TelegramClientError(
      'invalid_token',
      "Telegram rejected this bot token. Copy the token from @BotFather again and check it wasn't revoked.",
      code
    );
  }
  if (code === 409 && lower.includes('webhook')) {
    return new TelegramClientError(
      'webhook_active',
      'This bot has a webhook set, so getUpdates is blocked. Remove the webhook in @BotFather (or with deleteWebhook) and try again.',
      code
    );
  }
  if (code === 409) {
    return new TelegramClientError(
      'polling_conflict',
      'Another app or script is already polling this bot with getUpdates. Stop it and try again.',
      code
    );
  }
  if (code === 429) {
    return new TelegramClientError(
      'rate_limited',
      retryAfter !== null
        ? `Telegram is rate limiting requests. Try again in ${retryAfter}s.`
        : 'Telegram is rate limiting requests. Try again in a moment.',
      code,
      retryAfter
    );
  }
  if (code === 413 || (code === 400 && (lower.includes('too big') || lower.includes('too large')))) {
    return tooLargeTelegramError();
  }
  if (code === 400) {
    return new TelegramClientError('bad_request', description || "Telegram couldn't process that request.", code);
  }
  if (code === 403) {
    return new TelegramClientError(
      'bad_request',
      description || "Telegram refused that request. Check the bot's permissions in the chat.",
      code
    );
  }
  if (code === 404) {
    return new TelegramClientError(
      'bad_request',
      !description || description.toLowerCase() === 'not found' ? "Telegram couldn't find that bot or file." : description,
      code
    );
  }
  if (code >= 500 && code <= 599) {
    return new TelegramClientError(
      'server',
      `Telegram is having trouble right now (server error ${code}). Try again later.`,
      code
    );
  }
  return new TelegramClientError(
    'other',
    description ? `Telegram request failed (error ${code}): ${description}` : `Telegram request failed (error ${code}).`,
    code || null
  );
}

const ALLOWED_UPDATES = ['message', 'channel_post', 'my_chat_member'];

export class TelegramBotClient {
  constructor(
    private readonly apiBaseUrl = '',
    private fetchImpl: typeof fetch = fetch
  ) {}

  private server() {
    return telegramServerConfig(this.apiBaseUrl);
  }

  private requireToken(raw: string): string {
    const token = normalizeTelegramToken(raw);
    if (!token) throw new TelegramClientError('invalid_token', invalidTelegramTokenMessage(raw));
    return token;
  }

  private async apiRequest(token: string, method: string, payload: Record<string, unknown>): Promise<unknown> {
    const normalizedToken = this.requireToken(token);
    const url = `${this.server().apiBase}/bot${normalizedToken}/${method}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload)
      });
    } catch {
      throw networkTelegramError();
    }
    let text = '';
    try {
      text = await response.text();
    } catch {
      text = '';
    }
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
    if (!record) {
      if (response.status < 200 || response.status >= 300) throw mapTelegramError(response.status, null);
      throw malformedTelegramError();
    }
    if (record.ok === true) return record.result;
    if (typeof record.error_code === 'number' || response.status < 200 || response.status >= 300) {
      throw mapTelegramError(response.status, record);
    }
    throw malformedTelegramError();
  }

  async getMe(token: string): Promise<TelegramBotInfo> {
    const result = parseTelegramBotInfo(await this.apiRequest(token, 'getMe', {}));
    if (!result) throw malformedTelegramError();
    return result;
  }

  async getUpdates(
    token: string,
    offset: number | null = null,
    limit = 100,
    timeoutSeconds = 0
  ): Promise<TelegramUpdate[]> {
    const payload: Record<string, unknown> = {
      limit: Math.max(1, Math.min(100, Math.trunc(limit))),
      timeout: Math.max(0, Math.min(50, Math.trunc(timeoutSeconds))),
      allowed_updates: ALLOWED_UPDATES
    };
    if (offset !== null && Number.isFinite(offset) && offset > 0) payload.offset = Math.trunc(offset);
    const result = await this.apiRequest(token, 'getUpdates', payload);
    if (!Array.isArray(result)) throw malformedTelegramError();
    return parseTelegramUpdates(result);
  }

  async getFile(token: string, fileId: string): Promise<TelegramRemoteFile> {
    const result = parseTelegramRemoteFile(await this.apiRequest(token, 'getFile', { file_id: fileId }));
    if (!result) throw malformedTelegramError();
    return result;
  }

  async downloadFile(
    token: string,
    filePath: string,
    destination: string,
    maxBytes: number
  ): Promise<{ sizeBytes: number }> {
    const normalizedToken = this.requireToken(token);
    const segments = filePath.trim().split('/').filter((segment) => segment.length > 0);
    if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
      throw new TelegramClientError('bad_request', 'Telegram returned an invalid file path.');
    }
    const encodedPath = segments.map((segment) => encodeURIComponent(segment)).join('/');
    const url = `${this.server().fileBase}/bot${normalizedToken}/${encodedPath}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET', headers: { 'User-Agent': 'Muify/1.0 (Linux; local music client)' } });
    } catch {
      throw networkTelegramError();
    }
    if (!response.ok) {
      let body: unknown = null;
      try {
        body = JSON.parse(await response.text());
      } catch {
        body = null;
      }
      const retryHeader = Number(response.headers.get('retry-after') ?? '');
      throw mapTelegramError(response.status, body, Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : null);
    }
    const contentLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) throw tooLargeTelegramError();
    if (!response.body) throw malformedTelegramError();
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const handle = await fs.open(destination, 'w', 0o600);
    let total = 0;
    let failed = false;
    try {
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          failed = true;
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          throw tooLargeTelegramError();
        }
        await handle.write(value);
      }
      if (total <= 0) {
        failed = true;
        throw new TelegramClientError('bad_request', 'Telegram returned an empty file, so it was skipped.');
      }
      return { sizeBytes: total };
    } catch (error) {
      failed = true;
      if (error instanceof TelegramClientError) throw error;
      throw networkTelegramError();
    } finally {
      await handle.close().catch(() => undefined);
      if (failed) {
        await fs.unlink(destination).catch(() => undefined);
      }
    }
  }
}
