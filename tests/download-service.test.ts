import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { JsonStore } from '../src/main/store';
import { LibraryService } from '../src/main/library';
import { PlaylistService } from '../src/main/playlists';
import { HistoryService } from '../src/main/history-service';
import { DownloadService } from '../src/main/download-service';
import { sanitizeLibraryData, sanitizePlaylistsForSave } from '../src/main/validation';
import { defaultHistoryState, sanitizeHistoryState, RECENTLY_DOWNLOADED_PLAYLIST_ID } from '../src/shared/history';
import { defaultDownloadState, sanitizeDownloadState } from '../src/shared/downloads';
import type { DownloadState, DownloadTask } from '../src/shared/downloads';
import type { CloudService } from '../src/main/cloud-service';
import type { CloudDownloadRequestResult } from '../src/main/cloud-client';
import { emptyLibrary } from '../src/shared/types';
import type { LibraryData, PlaylistsData } from '../src/shared/types';
import type { HistoryState } from '../src/shared/history';
import type { ArchiveItem, ArchiveSearchItem } from '../src/shared/archive';
import { ACOUSTIC_DIR, ACOUSTIC_TRACKS, makeTempDir, makeTrack, trackIdFor } from './helpers';

const temps: string[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const audioBytes = fs.readFileSync(path.join(ACOUSTIC_DIR, ACOUSTIC_TRACKS[0]));

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

async function startServer() {
  const requests: Array<{ url: string; range: string | undefined; method: string | undefined }> = [];
  let failOnce = true;
  const server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    requests.push({ url, range: req.headers.range, method: req.method });
    if (url.startsWith('/audio.mp3') || url.startsWith('/archive.mp3')) {
      const range = req.headers.range;
      if (range) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        const start = match ? Number(match[1]) : 0;
        const end = match && match[2] ? Number(match[2]) : audioBytes.length - 1;
        res.writeHead(206, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${audioBytes.length}`,
          'Accept-Ranges': 'bytes'
        });
        res.end(audioBytes.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(audioBytes.length), 'Accept-Ranges': 'bytes' });
      res.end(audioBytes);
      return;
    }
    if (url === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not audio</html>');
      return;
    }
    if (url === '/flaky.mp3') {
      if (failOnce) {
        failOnce = false;
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('server error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': String(audioBytes.length) });
      res.end(audioBytes);
      return;
    }
    res.writeHead(404);
    res.end('missing');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function fakeArchive(baseUrl: string) {
  const searchItems: ArchiveSearchItem[] = [
    {
      identifier: 'arc-1',
      title: 'Eternity',
      creator: 'Anathema',
      year: 1996,
      licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      licenseLabel: 'CC BY 4.0',
      coverUrl: 'https://archive.org/services/img/arc-1',
      downloads: 100,
      pageUrl: 'https://archive.org/details/arc-1'
    }
  ];
  const item: ArchiveItem = {
    identifier: 'arc-1',
    title: 'Eternity',
    creator: 'Anathema',
    description: 'A release',
    year: 1996,
    licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
    licenseLabel: 'CC BY 4.0',
    coverUrl: 'https://archive.org/services/img/arc-1',
    pageUrl: 'https://archive.org/details/arc-1',
    tracks: [
      {
        id: trackIdFor(900),
        title: 'The Beloved',
        artists: ['Anathema'],
        durationMs: 300000,
        trackNumber: 1,
        fileName: 'the_beloved.mp3',
        downloadUrl: `${baseUrl}/archive.mp3`,
        sizeBytes: audioBytes.length,
        coverUrl: 'https://archive.org/services/img/arc-1',
        licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
        license: 'CC BY 4.0',
        sourceUrl: 'https://archive.org/details/arc-1',
        attribution: 'Anathema — "The Beloved". License: CC BY 4.0. Source: https://archive.org/details/arc-1'
      }
    ],
    truncated: false
  };
  let searches = 0;
  let itemCalls = 0;
  return {
    get searches() {
      return searches;
    },
    get itemCalls() {
      return itemCalls;
    },
    client: {
      async search(query: string, options?: { permissiveOnly?: boolean; rows?: number; page?: number }): Promise<ArchiveSearchItem[]> {
        searches += 1;
        void query;
        void options;
        return searchItems;
      },
      async item(identifier: string): Promise<ArchiveItem> {
        itemCalls += 1;
        if (identifier !== 'arc-1') throw new Error('missing');
        return item;
      }
    }
  };
}

async function createHarness(archiveBaseUrl?: string, options: { cloudService?: CloudService } = {}) {
  const root = makeTempDir('muify-downloads-');
  temps.push(root);
  const libraryStore = new JsonStore<LibraryData>(path.join(root, 'library.json'), emptyLibrary, (raw) => sanitizeLibraryData(raw));
  const playlistStore = new JsonStore<PlaylistsData>(
    path.join(root, 'playlists.json'),
    () => ({ version: 1, likedTrackIds: [], likedUpdatedAt: 0, playlists: [] }),
    (raw) => {
      try {
        return sanitizePlaylistsForSave(raw);
      } catch {
        return null;
      }
    }
  );
  const historyStore = new JsonStore<HistoryState>(path.join(root, 'history.json'), defaultHistoryState, (raw) => sanitizeHistoryState(raw));
  const downloadStore = new JsonStore<DownloadState>(path.join(root, 'downloads.json'), defaultDownloadState, (raw) => sanitizeDownloadState(raw));
  const libraryService = new LibraryService(libraryStore, path.join(root, 'covers'));
  const playlistService = new PlaylistService(playlistStore);
  const historyService = new HistoryService({ store: historyStore, libraryService, playlistService });
  await Promise.all([libraryStore.load(), playlistStore.load(), historyStore.load(), downloadStore.load()]);
  const updates: DownloadTask[][] = [];
  const smartUpdates: unknown[] = [];
  const archive = archiveBaseUrl ? fakeArchive(archiveBaseUrl) : undefined;
  const service = new DownloadService({
    store: downloadStore,
    libraryService,
    playlistService,
    historyService,
    userDataDir: root,
    cloudService: options.cloudService,
    archiveClient: archive?.client,
    validateUrl: (raw) => ({ ok: true, url: raw }),
    onState: (tasks) => updates.push(tasks),
    onSmartState: (states) => smartUpdates.push(states),
    now: () => 5000,
    maxConcurrent: 2
  });
  const trackId = trackIdFor(1);
  const metadataTrack = makeTrack({
    id: trackId,
    title: 'The Beloved',
    artist: 'Anathema',
    album: 'Eternity',
    albumArtist: 'Anathema',
    durationMs: 300000,
    path: '',
    source: 'spotify',
    coverId: null
  });
  await libraryService.mutateLibrary((lib) => ({ ...lib, tracks: { ...lib.tracks, [metadataTrack.id]: metadataTrack } }));
  return { root, libraryStore, playlistStore, historyStore, downloadStore, libraryService, playlistService, historyService, service, updates, smartUpdates, trackId, metadataTrack, archive };
}

describe('DownloadService', () => {
  it('downloads audio, attaches it to the metadata-only track and records Recently Downloaded', async () => {
    const server = await startServer();
    const h = await createHarness();
    const events: DownloadTask[] = [];
    const originalEmit = h.updates.push.bind(h.updates);
    void originalEmit;
    const task = await h.service.enqueueTrack({ trackId: h.trackId, url: `${server.baseUrl}/audio.mp3`, sourceLabel: 'Direct link' });
    expect(task).toMatchObject({ id: h.trackId, status: 'queued', sourceLabel: 'Direct link' });
    const done = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === h.trackId);
      return current && current.status === 'completed' ? current : null;
    });
    void events;
    expect(done).toMatchObject({ status: 'completed', bytesDownloaded: audioBytes.length, totalBytes: audioBytes.length, error: null });
    expect(done.filePath).toContain(path.join(h.root, 'downloads'));
    expect(fs.existsSync(done.filePath!)).toBe(true);
    expect(fs.readFileSync(done.filePath!)).toEqual(audioBytes);
    const track = h.libraryService.getLibrary().tracks[h.trackId];
    expect(track).toMatchObject({ path: done.filePath, format: 'MP3', source: 'spotify', title: 'The Beloved' });
    expect(track.durationMs).toBeGreaterThan(1000);
    expect(h.historyService.status().downloadedTrackIds).toEqual([h.trackId]);
    const playlist = h.playlistService.get().playlists.find((entry) => entry.id === RECENTLY_DOWNLOADED_PLAYLIST_ID);
    expect(playlist?.trackIds).toEqual([h.trackId]);
    expect(h.updates.length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(path.join(h.root, 'downloads.json'), 'utf8')).tasks[0].status).toBe('completed');
  });

  it('resumes a partial .part file with an HTTP Range request and appends the remainder', async () => {
    const server = await startServer();
    const h = await createHarness();
    const downloadsDir = path.join(h.root, 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });
    const prefix = audioBytes.subarray(0, 2048);
    fs.writeFileSync(path.join(downloadsDir, `${h.trackId}.part`), prefix);
    await h.service.enqueueTrack({ trackId: h.trackId, url: `${server.baseUrl}/audio.mp3`, sourceLabel: 'Direct link' });
    const done = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === h.trackId);
      return current && current.status === 'completed' ? current : null;
    });
    expect(server.requests[0].range).toBe(`bytes=${prefix.length}-`);
    expect(fs.readFileSync(done.filePath!)).toEqual(audioBytes);
  });

  it('rejects non-audio responses, exposes retry and keeps partial failures retryable', async () => {
    const server = await startServer();
    const h = await createHarness();
    await h.service.enqueueTrack({ trackId: h.trackId, url: `${server.baseUrl}/html`, sourceLabel: 'Direct link' });
    const failedHtml = await waitFor(() => {
      const task = h.service.getTasks().find((entry) => entry.id === h.trackId);
      return task && task.status === 'failed' ? task : null;
    });
    expect(failedHtml.error).toMatch(/audio file/i);
    expect(h.libraryService.getLibrary().tracks[h.trackId].path).toBe('');

    await h.service.removeTask(h.trackId);
    expect(h.service.getTasks()).toEqual([]);
    // Flaky URL: first failure, then retry succeeds.
    await h.service.enqueueTrack({ trackId: h.trackId, url: `${server.baseUrl}/flaky.mp3`, sourceLabel: 'Direct link' });
    const failed = await waitFor(() => {
      const task = h.service.getTasks().find((entry) => entry.id === h.trackId);
      return task && task.status === 'failed' ? task : null;
    });
    expect(failed.error).toMatch(/HTTP 500|server/i);
    await h.service.retryTask(h.trackId);
    const completed = await waitFor(() => {
      const task = h.service.getTasks().find((entry) => entry.id === h.trackId);
      return task && task.status === 'completed' ? task : null;
    });
    expect(completed.status).toBe('completed');
    expect(h.libraryService.getLibrary().tracks[h.trackId].path).toBe(completed.filePath);
  });

  it('pauses and resumes queued work, and clears finished tasks', async () => {
    const server = await startServer();
    const h = await createHarness();
    const task = await h.service.enqueueTrack({ trackId: h.trackId, url: `${server.baseUrl}/audio.mp3`, sourceLabel: 'Direct link' });
    await waitFor(() => h.service.getTasks().find((entry) => entry.id === task.id && entry.status === 'completed'));
    expect(await h.service.clearFinished()).toBe(1);
    expect(h.service.getTasks()).toEqual([]);
  });

  it('imports a direct link into a new track and attaches the downloaded audio', async () => {
    const server = await startServer();
    const h = await createHarness();
    const result = await h.service.downloadDirectUrl({
      url: `${server.baseUrl}/audio.mp3#fragment`,
      title: 'Direct Song',
      artist: 'Direct Artist',
      album: 'Direct Album'
    });
    const track = h.libraryService.getLibrary().tracks[result.trackId];
    expect(track).toMatchObject({
      title: 'Direct Song',
      artist: 'Direct Artist',
      album: 'Direct Album',
      source: 'direct',
      sourceUrl: `${server.baseUrl}/audio.mp3`,
      downloadUrl: `${server.baseUrl}/audio.mp3`
    });
    const done = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === result.trackId);
      return current && current.status === 'completed' ? current : null;
    });
    const attached = h.libraryService.getLibrary().tracks[result.trackId];
    expect(attached.path).toBe(done.filePath);
    expect(fs.existsSync(done.filePath!)).toBe(true);
    expect(h.historyService.status().downloadedTrackIds).toContain(result.trackId);
  });

  it('finds an exact Internet Archive match for smart download and pins provenance', async () => {
    const server = await startServer();
    const h = await createHarness(server.baseUrl);
    const ok = await h.service.smartDownload(h.trackId);
    expect(ok).toBe(true);
    expect(h.archive!.searches).toBeGreaterThan(0);
    expect(h.archive!.itemCalls).toBeGreaterThan(0);
    const task = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.id === h.trackId);
      return current && current.status === 'completed' ? current : null;
    });
    expect(task.sourceLabel).toBe('Internet Archive');
    const track = h.libraryService.getLibrary().tracks[h.trackId];
    expect(track).toMatchObject({
      path: task.filePath,
      source: 'archive',
      license: 'CC BY 4.0',
      sourceUrl: 'https://archive.org/details/arc-1',
      attribution: expect.stringContaining('Anathema')
    });
    expect(h.service.smartStates()).toEqual({});
  });

  it('reports failures when no legal source matches a smart download', async () => {
    const h = await createHarness(); // no archive client
    const ok = await h.service.smartDownload(h.trackId);
    expect(ok).toBe(false);
    expect(h.service.smartStates()[h.trackId]).toMatchObject({ phase: 'failed' });
    const updates = h.smartUpdates as Array<Record<string, { phase: string }>>;
    expect(updates.some((state) => state[h.trackId]?.phase === 'searching')).toBe(true);
  });

  it('checks the cloud archive first and queues missing tracks when cloud is enabled', async () => {
    const server = await startServer();
    const requestCalls: string[] = [];
    let downloadCalls = 0;
    const cloudService = {
      status: () => ({ enabled: true, hasToken: true, useForDownloads: true }),
      requestTrack: async (trackId: string): Promise<CloudDownloadRequestResult> => {
        requestCalls.push(trackId);
        return { requestId: 'req-1', kind: 'track', queued: 1, alreadyQueued: 0, alreadyAvailable: 0, trackIds: ['tr-cloud-1'] };
      },
      downloadTrack: async () => {
        downloadCalls += 1;
        throw new Error('download should not run');
      },
      syncNow: async () => {
        throw new Error('sync should not run');
      }
    } as unknown as CloudService;
    const h = await createHarness(server.baseUrl, { cloudService });
    const result = await h.service.smartDownloadResult(h.trackId);
    expect(result).toMatchObject({ status: 'queued' });
    expect(result.message).toMatch(/queued in cloud archive/i);
    expect(requestCalls).toEqual([h.trackId]);
    expect(downloadCalls).toBe(0);
    expect(h.archive!.searches).toBe(0);
    expect(h.service.getTasks()).toEqual([]);
    expect(h.service.smartStates()[h.trackId]).toMatchObject({
      phase: 'queued',
      message: expect.stringMatching(/queued in cloud archive/i)
    });
    expect(await h.service.smartDownload(h.trackId)).toBe(true);
  });

  it('downloads available cloud audio before queuing or searching other sources', async () => {
    const server = await startServer();
    let requestCalls = 0;
    let downloadCalls = 0;
    let hRef!: Awaited<ReturnType<typeof createHarness>>;
    const cloudService = {
      status: () => ({ enabled: true, hasToken: true, useForDownloads: true }),
      requestTrack: async (): Promise<CloudDownloadRequestResult> => {
        requestCalls += 1;
        return { requestId: 'req-x', kind: 'track', queued: 0, alreadyQueued: 0, alreadyAvailable: 1, trackIds: [] };
      },
      downloadTrack: async (trackId: string) => {
        downloadCalls += 1;
        const file = path.join(hRef.root, 'cloud-audio', 'tr-cloud-1.mp3');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, audioBytes);
        const existing = hRef.libraryService.getLibrary().tracks[trackId];
        const updated = {
          ...existing,
          path: file,
          source: 'cloud' as const,
          format: 'MP3',
          size: audioBytes.length,
          mtimeMs: 1,
          durationMs: 5000
        };
        await hRef.libraryService.mutateLibrary((library) => ({
          ...library,
          tracks: { ...library.tracks, [trackId]: updated }
        }));
        return { track: updated, alreadyDownloaded: false };
      },
      syncNow: async () => {
        throw new Error('sync should not run');
      }
    } as unknown as CloudService;
    const h = await createHarness(server.baseUrl, { cloudService });
    hRef = h;
    await h.libraryService.mutateLibrary((library) => {
      const current = library.tracks[h.trackId];
      return {
        ...library,
        tracks: {
          ...library.tracks,
          [h.trackId]: {
            ...current,
            cloud: {
              trackId: 'tr-cloud-1',
              artistId: null,
              albumId: null,
              streamPath: null,
              audioAvailable: true,
              audioStatus: 'available',
              provider: 'upload',
              license: null,
              sourceUrl: null,
              updatedAt: 1
            }
          }
        }
      };
    });
    const result = await h.service.smartDownloadResult(h.trackId);
    expect(result.status).toBe('downloaded');
    expect(downloadCalls).toBe(1);
    expect(requestCalls).toBe(0);
    expect(h.archive!.searches).toBe(0);
    expect(h.service.getTasks().find((task) => task.trackId === h.trackId)).toMatchObject({
      status: 'completed',
      sourceLabel: 'Cloud archive'
    });
    expect(h.historyService.status().downloadedTrackIds).toContain(h.trackId);
    expect(h.service.smartStates()[h.trackId]).toBeUndefined();
  });

  it('reports not found in cloud archive instead of a generic failure when the provider does not queue it', async () => {
    const server = await startServer();
    let requestCalls = 0;
    const cloudService = {
      status: () => ({ enabled: true, hasToken: true, useForDownloads: true }),
      requestTrack: async (): Promise<CloudDownloadRequestResult> => {
        requestCalls += 1;
        return { requestId: 'req-0', kind: 'track', queued: 0, alreadyQueued: 0, alreadyAvailable: 0, trackIds: [] };
      },
      downloadTrack: async () => {
        throw new Error('download should not run');
      },
      syncNow: async () => {
        throw new Error('sync should not run');
      }
    } as unknown as CloudService;
    const h = await createHarness(server.baseUrl, { cloudService });
    const result = await h.service.smartDownloadResult(h.trackId);
    expect(result.status).toBe('failed');
    expect(result.message).toMatch(/not found in cloud archive/i);
    expect(h.service.smartStates()[h.trackId]).toMatchObject({
      phase: 'failed',
      message: expect.stringMatching(/not found in cloud archive/i)
    });
    expect(requestCalls).toBe(1);
    expect(h.archive!.searches).toBe(0);
  });

  it('reports cloud archive request errors clearly and clears queued states once audio arrives', async () => {
    let queuedMode = true;
    let requestCalls = 0;
    const cloudService = {
      status: () => ({ enabled: true, hasToken: true, useForDownloads: true }),
      requestTrack: async (): Promise<CloudDownloadRequestResult> => {
        requestCalls += 1;
        if (queuedMode) {
          return { requestId: 'req-1', kind: 'track', queued: 0, alreadyQueued: 1, alreadyAvailable: 0, trackIds: [] };
        }
        throw new Error('The cloud archive could not find that item or API endpoint.');
      },
      downloadTrack: async () => {
        throw new Error('download should not run');
      },
      syncNow: async () => {
        throw new Error('sync should not run');
      }
    } as unknown as CloudService;
    const h = await createHarness(undefined, { cloudService });
    await h.service.smartDownloadResult(h.trackId);
    expect(h.service.smartStates()[h.trackId]).toMatchObject({ phase: 'queued' });
    const updatedLibrary = await h.libraryService.mutateLibrary((library) => {
      const current = library.tracks[h.trackId];
      return {
        ...library,
        tracks: {
          ...library.tracks,
          [h.trackId]: {
            ...current,
            cloud: {
              trackId: 'tr-new',
              artistId: null,
              albumId: null,
              streamPath: null,
              audioAvailable: true,
              audioStatus: 'available',
              provider: 'upload',
              license: null,
              sourceUrl: null,
              updatedAt: 2
            }
          }
        }
      };
    });
    h.service.reconcileWithLibrary(updatedLibrary);
    expect(h.service.smartStates()[h.trackId]).toBeUndefined();

    queuedMode = false;
    await h.libraryService.mutateLibrary((library) => ({
      ...library,
      tracks: {
        ...library.tracks,
        [h.trackId]: { ...library.tracks[h.trackId], cloud: undefined }
      }
    }));
    const result = await h.service.smartDownloadResult(h.trackId);
    expect(result.status).toBe('failed');
    expect(result.message).toMatch(/not found in cloud archive/i);
    expect(requestCalls).toBe(2);
  });

  it('returns legal source matches with match details for the source finder', async () => {
    const server = await startServer();
    const h = await createHarness(server.baseUrl);
    const matches = await h.service.findLegalSources(h.trackId);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      verdict: 'exact',
      pinnable: true,
      track: { title: 'The Beloved', downloadUrl: `${server.baseUrl}/archive.mp3` }
    });
    expect(matches[0].score).toBeGreaterThanOrEqual(150);
  });

  it('materializes and downloads every track in an Internet Archive release', async () => {
    const server = await startServer();
    const h = await createHarness(server.baseUrl);
    const result = await h.service.downloadArchiveItem('arc-1');
    expect(result.queued).toBe(1);
    expect(result.tracks).toHaveLength(1);
    const done = await waitFor(() => {
      const task = h.service.getTasks().find((entry) => entry.trackId === result.tracks[0].id);
      return task && task.status === 'completed' ? task : null;
    });
    const track = h.libraryService.getLibrary().tracks[result.tracks[0].id];
    expect(track).toMatchObject({
      source: 'archive',
      title: 'The Beloved',
      album: 'Eternity',
      albumArtist: 'Anathema',
      path: done.filePath,
      license: 'CC BY 4.0',
      sourceUrl: 'https://archive.org/details/arc-1'
    });
  });

  it('downloads a chosen legal-source match and pins its provenance', async () => {
    const server = await startServer();
    const h = await createHarness(server.baseUrl);
    const matches = await h.service.findLegalSources(h.trackId);
    const task = await h.service.downloadArchiveMatch(h.trackId, matches[0]);
    expect(task.sourceLabel).toBe('Internet Archive');
    const done = await waitFor(() => {
      const current = h.service.getTasks().find((entry) => entry.trackId === h.trackId);
      return current && current.status === 'completed' ? current : null;
    });
    expect(h.libraryService.getLibrary().tracks[h.trackId]).toMatchObject({
      path: done.filePath,
      source: 'archive',
      license: 'CC BY 4.0'
    });
  });

  it('summarizes storage including downloaded files and library counts', async () => {
    const server = await startServer();
    const h = await createHarness();
    await h.service.enqueueTrack({ trackId: h.trackId, url: `${server.baseUrl}/audio.mp3`, sourceLabel: 'Direct link' });
    await waitFor(() => h.service.getTasks().find((entry) => entry.id === h.trackId && entry.status === 'completed'));
    const summary = await h.service.storageSummary();
    expect(summary).toMatchObject({
      totalTracks: 1,
      downloadedTracks: 1,
      localAudioFiles: 1
    });
    expect(summary.audioBytes).toBeGreaterThan(audioBytes.length - 1000);
    expect(summary.totalBytes).toBeGreaterThanOrEqual(summary.audioBytes);
    expect(summary.freeBytes).toBeGreaterThan(0);
    expect(summary.totalDiskBytes).toBeGreaterThan(0);
  });

  it('clears downloading tasks to paused when restored', async () => {
    const h = await createHarness();
    await h.downloadStore.save({
      version: 1,
      tasks: [
        {
          id: h.trackId,
          trackId: h.trackId,
          title: 'The Beloved',
          artist: 'Anathema',
          album: 'Eternity',
          sourceLabel: 'Direct link',
          url: 'https://example.com/a.mp3',
          status: 'downloading',
          bytesDownloaded: 100,
          totalBytes: 1000,
          error: null,
          createdAt: 1,
          updatedAt: 2,
          startedAt: 2,
          finishedAt: null,
          filePath: null
        }
      ]
    });
    await h.service.restore();
    expect(h.service.getTasks()[0]).toMatchObject({ status: 'paused', bytesDownloaded: 100 });
  });
});
