import { describe, expect, it } from 'vitest';
import {
  MAX_CLOUD_DOWNLOAD_BYTES,
  MAX_LOCAL_DOWNLOAD_BYTES,
  eligibleTelegramAudio,
  invalidTelegramTokenMessage,
  isAudioDocument,
  isValidTelegramToken,
  messageLinkFor,
  normalizeTelegramProxyUrl,
  normalizeTelegramServerUrl,
  normalizeTelegramToken,
  planTelegramUpdates,
  requestOffset,
  safeTelegramFileName,
  sanitizeTelegramState,
  telegramDedupeKey,
  telegramServerConfig
} from '../src/shared/telegram';
import type { TelegramChat, TelegramFileRef, TelegramState, TelegramUpdate } from '../src/shared/telegram';

const chat: TelegramChat = { id: -1001234567890, type: 'supergroup', title: 'Music Room', username: 'music_room' };
const directChat: TelegramChat = { id: 777, type: 'private', title: 'Private Person', username: null };

function file(overrides: Partial<TelegramFileRef> = {}): TelegramFileRef {
  return {
    fileId: 'file-id-1',
    fileUniqueId: 'unique-1',
    fileSize: 1024,
    fileName: 'Song.mp3',
    mimeType: 'audio/mpeg',
    durationSeconds: 120,
    title: 'Song',
    performer: 'Band',
    ...overrides
  };
}

function emptyState(): TelegramState {
  return {
    version: 1,
    token: '',
    botId: 0,
    botUsername: '',
    lastUpdateId: 0,
    chats: {},
    processedFiles: [],
    apiBaseUrl: '',
    proxyUrl: '',
    pendingLargeFiles: [],
    lastSyncAt: null,
    lastSummary: '',
    lastError: ''
  };
}

describe('Telegram token and server policy', () => {
  it('validates BotFather tokens without leaking them in messages', () => {
    const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
    expect(isValidTelegramToken(token)).toBe(true);
    expect(normalizeTelegramToken(`  ${token}  `)).toBe(token);
    expect(isValidTelegramToken('')).toBe(false);
    expect(isValidTelegramToken('not-a-token')).toBe(false);
    expect(isValidTelegramToken('123:short')).toBe(false);
    expect(invalidTelegramTokenMessage('')).toMatch(/token/i);
    expect(invalidTelegramTokenMessage('123:short')).not.toContain('short');
  });

  it('normalizes Telegram-only HTTP(S) proxy URLs', () => {
    expect(normalizeTelegramProxyUrl('')).toBe('');
    expect(normalizeTelegramProxyUrl('   ')).toBe('');
    expect(normalizeTelegramProxyUrl('http://127.0.0.1:10808/')).toBe('http://127.0.0.1:10808');
    expect(normalizeTelegramProxyUrl('https://proxy.example:8443')).toBe('https://proxy.example:8443');
    expect(normalizeTelegramProxyUrl('http://user:pass@127.0.0.1:10808')).toBe('http://user:pass@127.0.0.1:10808');
    expect(normalizeTelegramProxyUrl('socks5://127.0.0.1:10808')).toBeNull();
    expect(normalizeTelegramProxyUrl('http://127.0.0.1:10808/path')).toBeNull();
    expect(normalizeTelegramProxyUrl('not a url')).toBeNull();
    const base = emptyState();
    expect(sanitizeTelegramState({ ...base, proxyUrl: 'http://127.0.0.1:10808/' })?.proxyUrl).toBe('http://127.0.0.1:10808');
    const withoutProxy = { ...base } as Record<string, unknown>;
    delete withoutProxy.proxyUrl;
    expect(sanitizeTelegramState(withoutProxy)?.proxyUrl).toBe('');
    expect(sanitizeTelegramState({ ...base, proxyUrl: 'ftp://bad' })).toBeNull();
  });

  it('normalizes Bot API server URLs like the Android client', () => {
    expect(normalizeTelegramServerUrl('')).toBe('');
    expect(normalizeTelegramServerUrl('  https://api.telegram.org/  ')).toBe('');
    expect(normalizeTelegramServerUrl('http://192.168.1.10:8081/')).toBe('http://192.168.1.10:8081');
    expect(normalizeTelegramServerUrl('https://bot.example.com/api/')).toBe('https://bot.example.com/api');
    expect(normalizeTelegramServerUrl('ftp://example.com')).toBeNull();
    expect(normalizeTelegramServerUrl('http://user:pass@example.com')).toBeNull();
    expect(normalizeTelegramServerUrl('http://example.com?x=1')).toBeNull();
    expect(normalizeTelegramServerUrl('https://api.telegram.org/custom')).toBeNull();
    expect(normalizeTelegramServerUrl('has space')).toBeNull();
  });

  it('derives API and file bases plus download limits', () => {
    const official = telegramServerConfig('');
    expect(official).toMatchObject({
      apiBase: 'https://api.telegram.org',
      fileBase: 'https://api.telegram.org/file',
      isLocal: false,
      maxDownloadBytes: MAX_CLOUD_DOWNLOAD_BYTES
    });
    expect(MAX_CLOUD_DOWNLOAD_BYTES).toBe(20 * 1024 * 1024);
    const local = telegramServerConfig('http://127.0.0.1:8081');
    expect(local).toMatchObject({
      apiBase: 'http://127.0.0.1:8081',
      fileBase: 'http://127.0.0.1:8081/file',
      isLocal: true,
      maxDownloadBytes: MAX_LOCAL_DOWNLOAD_BYTES
    });
    expect(MAX_LOCAL_DOWNLOAD_BYTES).toBe(2_000 * 1024 * 1024);
  });
});

describe('Telegram file policy', () => {
  it('accepts audio messages and audio documents only', () => {
    expect(isAudioDocument(file({ mimeType: 'audio/mpeg', fileName: null }))).toBe(true);
    expect(isAudioDocument(file({ mimeType: 'application/octet-stream', fileName: 'track.FLAC' }))).toBe(true);
    expect(isAudioDocument(file({ mimeType: 'text/plain', fileName: 'notes.txt' }))).toBe(false);
    const audioMessage = { chat, messageId: 1, date: 100, isChannelPost: false, audio: file() };
    expect(eligibleTelegramAudio(audioMessage)?.fileId).toBe('file-id-1');
    const documentMessage = { ...audioMessage, audio: null, document: file({ fileId: 'doc-1', fileName: 'Track.ogg', mimeType: 'audio/ogg' }) };
    expect(eligibleTelegramAudio(documentMessage)?.fileId).toBe('doc-1');
    const textMessage = { ...audioMessage, audio: null, document: file({ fileName: 'readme.txt', mimeType: 'text/plain' }) };
    expect(eligibleTelegramAudio(textMessage)).toBeNull();
  });

  it('builds safe file names from untrusted Telegram names', () => {
    expect(safeTelegramFileName(file({ fileName: '../../evil?.MP3', mimeType: 'audio/mpeg' }))).toBe('evil.mp3');
    const noName = file({ fileName: null, title: 'My Song', mimeType: null, fileUniqueId: 'u1' });
    expect(safeTelegramFileName(noName, 'music/file_1.ogg')).toBe('My Song.ogg');
    const fallback = file({ fileName: null, title: null, mimeType: 'audio/flac' });
    expect(safeTelegramFileName(fallback)).toBe('telegram-audio.flac');
    const longName = file({ fileName: `${'a'.repeat(200)}.mp3`, mimeType: 'audio/mpeg' });
    expect(safeTelegramFileName(longName).length).toBeLessThanOrEqual(104);
    expect(safeTelegramFileName(longName)).toMatch(/\.mp3$/);
  });

  it('dedupes by file_unique_id and falls back to chat/message', () => {
    expect(telegramDedupeKey({ chat, messageId: 1 }, file({ fileUniqueId: 'abc' }))).toBe('abc');
    expect(telegramDedupeKey({ chat, messageId: 9 }, file({ fileUniqueId: '' }))).toBe('chat:-1001234567890:message:9');
  });

  it('derives public and private message links', () => {
    expect(messageLinkFor(chat, 42)).toBe('https://t.me/music_room/42');
    expect(messageLinkFor({ id: -1001234567890, type: 'supergroup', title: 'Private', username: null }, 42)).toBe(
      'https://t.me/c/1234567890/42'
    );
    expect(messageLinkFor(directChat, 42)).toBeNull();
    expect(messageLinkFor(chat, 0)).toBeNull();
  });
});

describe('planTelegramUpdates', () => {
  it('tracks joins, ignores pre-join posts, dedupes and parks oversized files', () => {
    const updates: TelegramUpdate[] = [
      {
        updateId: 1,
        chatMember: {
          chat,
          date: 1000,
          status: 'joined',
          oldStatus: 'left',
          memberUserId: 42,
          memberIsBot: true
        }
      },
      { updateId: 2, message: { chat, messageId: 10, date: 999, isChannelPost: false, audio: file({ fileId: 'old', fileUniqueId: 'old' }) } },
      { updateId: 3, message: { chat, messageId: 11, date: 1000, isChannelPost: false, audio: file() } },
      { updateId: 4, message: { chat, messageId: 12, date: 1001, isChannelPost: false, audio: file({ fileId: 'dup' }) } },
      { updateId: 5, message: { chat, messageId: 13, date: 1002, isChannelPost: false, document: file({ fileUniqueId: 'txt', fileName: 'notes.txt', mimeType: 'text/plain' }) } },
      {
        updateId: 6,
        message: {
          chat,
          messageId: 14,
          date: 1003,
          isChannelPost: false,
          audio: file({ fileId: 'big', fileUniqueId: 'big', fileSize: 30 * 1024 * 1024 })
        }
      },
      {
        updateId: 7,
        message: {
          chat: directChat,
          messageId: 1,
          date: 1500,
          isChannelPost: false,
          audio: file({ fileId: 'second', fileUniqueId: 'second' })
        }
      },
      { updateId: 8 }
    ];
    const plan = planTelegramUpdates(emptyState(), updates, 42, MAX_CLOUD_DOWNLOAD_BYTES);
    expect(plan.ignoredBeforeJoin).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.ignoredInactive).toBe(0);
    expect(plan.downloads.map((download) => download.dedupeKey)).toEqual(['unique-1', 'second']);
    expect(plan.downloads[0]).toMatchObject({
      chatId: chat.id,
      chatTitle: 'Music Room',
      messageId: 11,
      messageLink: 'https://t.me/music_room/11',
      file: { fileId: 'file-id-1' }
    });
    expect(plan.pendingLarge).toHaveLength(1);
    expect(plan.pendingLarge[0].dedupeKey).toBe('big');
    expect(plan.state.lastUpdateId).toBe(8);
    expect(plan.state.chats[String(chat.id)]).toMatchObject({
      joinedAt: 1000,
      joinedAtConfirmed: true,
      active: true,
      title: 'Music Room',
      username: 'music_room'
    });
    expect(plan.state.chats[String(directChat.id)]).toMatchObject({
      joinedAt: 1500,
      joinedAtConfirmed: false,
      active: true,
      title: 'Private Person'
    });
    expect(plan.state.processedFiles).toEqual(['unique-1', 'second']);
    expect(plan.state.pendingLargeFiles.map((entry) => entry.dedupeKey)).toEqual(['big']);
  });

  it('suppresses posts after the bot leaves and keeps the join date across promotion', () => {
    const initial = planTelegramUpdates(
      emptyState(),
      [
        {
          updateId: 1,
          chatMember: { chat, date: 1000, status: 'joined', oldStatus: 'left', memberUserId: 42, memberIsBot: true }
        }
      ],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    ).state;
    const promoted = planTelegramUpdates(
      initial,
      [
        {
          updateId: 2,
          chatMember: { chat, date: 1100, status: 'joined', oldStatus: 'joined', memberUserId: 42, memberIsBot: true }
        }
      ],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    ).state;
    expect(promoted.chats[String(chat.id)].joinedAt).toBe(1000);
    const left = planTelegramUpdates(
      promoted,
      [
        {
          updateId: 3,
          chatMember: { chat, date: 1200, status: 'left', oldStatus: 'joined', memberUserId: 42, memberIsBot: true }
        },
        { updateId: 4, message: { chat, messageId: 1, date: 1300, isChannelPost: false, audio: file({ fileUniqueId: 'after-leave' }) } }
      ],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    );
    expect(left.ignoredInactive).toBe(1);
    expect(left.downloads).toHaveLength(0);
    expect(left.state.chats[String(chat.id)].active).toBe(false);
  });

  it('keeps earlier posts before a later leave and ignores messages from other bots membership events', () => {
    const initial = planTelegramUpdates(
      emptyState(),
      [
        {
          updateId: 1,
          chatMember: { chat, date: 1000, status: 'joined', oldStatus: 'left', memberUserId: 42, memberIsBot: true }
        }
      ],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    ).state;
    const plan = planTelegramUpdates(
      initial,
      [
        { updateId: 2, message: { chat, messageId: 1, date: 1050, isChannelPost: false, audio: file({ fileUniqueId: 'before-leave' }) } },
        {
          updateId: 3,
          chatMember: { chat, date: 1100, status: 'left', oldStatus: 'joined', memberUserId: 42, memberIsBot: true }
        },
        {
          updateId: 4,
          chatMember: { chat: directChat, date: 1150, status: 'joined', oldStatus: 'left', memberUserId: 99, memberIsBot: true }
        }
      ],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    );
    expect(plan.downloads.map((download) => download.dedupeKey)).toEqual(['before-leave']);
    expect(plan.state.chats[String(directChat.id)]).toBeUndefined();
  });

  it('ignores already handled update ids and advances nothing for empty input', () => {
    const state = emptyState();
    expect(planTelegramUpdates(state, [], 42, MAX_CLOUD_DOWNLOAD_BYTES).state).toBe(state);
    const first = planTelegramUpdates(
      state,
      [{ updateId: 5, message: { chat, messageId: 1, date: 1, isChannelPost: false, audio: file() } }],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    );
    expect(first.state.lastUpdateId).toBe(5);
    const repeat = planTelegramUpdates(
      first.state,
      [{ updateId: 5, message: { chat, messageId: 1, date: 1, isChannelPost: false, audio: file() } }],
      42,
      MAX_CLOUD_DOWNLOAD_BYTES
    );
    expect(repeat.downloads).toHaveLength(0);
    expect(requestOffset(0)).toBeNull();
    expect(requestOffset(5)).toBe(6);
  });

  it('treats a file exactly at the limit as downloadable', () => {
    const plan = planTelegramUpdates(
      emptyState(),
      [
        {
          updateId: 1,
          message: {
            chat,
            messageId: 1,
            date: 1,
            isChannelPost: false,
            audio: file({ fileSize: MAX_CLOUD_DOWNLOAD_BYTES, fileUniqueId: 'limit' })
          }
        }
      ],
      0,
      MAX_CLOUD_DOWNLOAD_BYTES
    );
    expect(plan.downloads).toHaveLength(1);
    expect(plan.pendingLarge).toHaveLength(0);
  });
});
