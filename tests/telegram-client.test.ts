import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { TelegramBotClient, TelegramClientError } from '../src/main/telegram-client';
import { makeTempDir } from './helpers';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('TelegramBotClient', () => {
  it('rejects malformed tokens before making a request', async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response('{}');
    }) as typeof fetch;
    const client = new TelegramBotClient('', fakeFetch);
    await expect(client.getMe('bad')).rejects.toMatchObject({ reason: 'invalid_token' });
    expect(called).toBe(false);
  });

  it('calls getMe and getUpdates with offset, limit and allowed updates', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
      if (String(url).endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 42, username: 'muify_bot', first_name: 'Muify' } }));
      }
      return new Response(
        JSON.stringify({
          ok: true,
          result: [
            { update_id: 10, message: { chat: { id: 5, type: 'private', first_name: 'U' }, message_id: 1, date: 100, audio: { file_id: 'f1', file_unique_id: 'u1', file_size: 123, mime_type: 'audio/mpeg' } } },
            { update_id: 11, edited_message: { whatever: true } }
          ]
        })
      );
    }) as typeof fetch;
    const client = new TelegramBotClient('', fakeFetch);
    const me = await client.getMe(TOKEN);
    expect(me).toEqual({ id: 42, username: 'muify_bot', firstName: 'Muify' });
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${TOKEN}/getMe`);
    const updates = await client.getUpdates(TOKEN, 10, 100);
    expect(calls[1].url).toBe(`https://api.telegram.org/bot${TOKEN}/getUpdates`);
    expect(calls[1].body).toMatchObject({ offset: 10, limit: 100, timeout: 0, allowed_updates: ['message', 'channel_post', 'my_chat_member'] });
    expect(updates).toHaveLength(2);
    expect(updates[0].message?.audio?.fileId).toBe('f1');
    const noOffset = await client.getUpdates(TOKEN, null, 50);
    expect(noOffset).toHaveLength(2);
    expect(calls[2].body).not.toHaveProperty('offset');
  });

  it('maps Telegram errors to safe messages without the token', async () => {
    const cases: Array<[number, Record<string, unknown>, RegExp, string]> = [
      [401, { ok: false, error_code: 401, description: 'Unauthorized' }, /rejected this bot token/i, 'invalid_token'],
      [409, { ok: false, error_code: 409, description: 'Conflict: can\'t use getUpdates method while webhook is active' }, /webhook/i, 'webhook_active'],
      [409, { ok: false, error_code: 409, description: 'terminated by other getUpdates request' }, /polling/i, 'polling_conflict'],
      [429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 12 } }, /12s/, 'rate_limited'],
      [400, { ok: false, error_code: 400, description: 'Bad Request: file is too big' }, /20 MB/i, 'too_large'],
      [502, { ok: false, error_code: 502, description: 'Bad Gateway' }, /server error 502/i, 'server'],
      [400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' }, /chat not found/i, 'bad_request']
    ];
    for (const [status, body, pattern, reason] of cases) {
      const fakeFetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
      const client = new TelegramBotClient('', fakeFetch);
      try {
        await client.getUpdates(TOKEN);
        throw new Error('expected rejection');
      } catch (error) {
        expect(error).toBeInstanceOf(TelegramClientError);
        expect((error as TelegramClientError).reason).toBe(reason);
        expect((error as Error).message).toMatch(pattern);
        expect((error as Error).message).not.toContain(TOKEN);
      }
    }
    const networkFetch = (async () => {
      throw new TypeError(`connect failed https://api.telegram.org/bot${TOKEN}/getUpdates`);
    }) as typeof fetch;
    try {
      await new TelegramBotClient('', networkFetch).getUpdates(TOKEN);
      throw new Error('expected rejection');
    } catch (error) {
      expect((error as Error).message).toMatch(/couldn.t reach telegram/i);
      expect((error as Error).message).not.toContain(TOKEN);
    }
  });

  it('uses a local Bot API server base for requests and file downloads', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      if (String(url).includes('/getFile')) {
        return new Response(JSON.stringify({ ok: true, result: { file_id: 'f1', file_unique_id: 'u1', file_size: 5, file_path: 'music/file_1.mp3' } }));
      }
      return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }) as typeof fetch;
    const client = new TelegramBotClient('http://127.0.0.1:8081', fakeFetch);
    const remote = await client.getFile(TOKEN, 'f1');
    expect(remote.filePath).toBe('music/file_1.mp3');
    expect(urls[0]).toBe(`http://127.0.0.1:8081/bot${TOKEN}/getFile`);
    const root = makeTempDir('muify-tg-');
    temps.push(root);
    const dest = path.join(root, 'song.mp3');
    const result = await client.downloadFile(TOKEN, 'music/file_1.mp3', dest, 100);
    expect(result.sizeBytes).toBe(5);
    expect(urls[1]).toBe(`http://127.0.0.1:8081/file/bot${TOKEN}/music/file_1.mp3`);
    expect(fs.readFileSync(dest)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
  });

  it('enforces download size limits and rejects unsafe file paths', async () => {
    const fakeFetch = (async () =>
      new Response(new Uint8Array(20), { status: 200, headers: { 'Content-Length': '20' } })) as typeof fetch;
    const client = new TelegramBotClient('', fakeFetch);
    const root = makeTempDir('muify-tg-');
    temps.push(root);
    const dest = path.join(root, 'song.mp3');
    await expect(client.downloadFile(TOKEN, 'music/a.mp3', dest, 10)).rejects.toMatchObject({ reason: 'too_large' });
    expect(fs.existsSync(dest)).toBe(false);
    await expect(client.downloadFile(TOKEN, '../evil.mp3', dest, 10)).rejects.toMatchObject({ reason: 'bad_request' });
    await expect(client.downloadFile(TOKEN, '', dest, 10)).rejects.toMatchObject({ reason: 'bad_request' });
  });
});
