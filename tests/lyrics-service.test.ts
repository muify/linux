import { describe, expect, it } from 'vitest';
import { LyricsService } from '../src/main/lyrics-service';
import { makeLibrary, makeTrack, trackIdFor } from './helpers';
import type { LyricsResult } from '../src/shared/catalog';

describe('LyricsService', () => {
  it('fetches lyrics once per track identity and caches results', async () => {
    let calls = 0;
    const result: LyricsResult = { synced: [{ timeMs: 1000, text: 'Hello' }], plain: 'Hello', instrumental: false };
    const track = makeTrack({ id: trackIdFor(1), title: 'Song', artist: 'Band', album: 'Album', durationMs: 201500 });
    const library = makeLibrary([track]);
    const service = new LyricsService({
      fetchLyrics: async (input) => {
        calls += 1;
        expect(input).toEqual({ title: 'Song', artist: 'Band', album: 'Album', durationMs: 201500 });
        return result;
      },
      getLibrary: () => library
    });
    expect(await service.fetch(track.id)).toEqual(result);
    expect(await service.fetch(track.id)).toEqual(result);
    expect(calls).toBe(1);
    expect(await service.fetch(trackIdFor(99))).toBeNull();
  });

  it('does not cache failures forever and clears on demand', async () => {
    let calls = 0;
    const track = makeTrack({ id: trackIdFor(2), title: 'Song', artist: 'Band', album: '', durationMs: 0 });
    const library = makeLibrary([track]);
    const service = new LyricsService({
      fetchLyrics: async () => {
        calls += 1;
        return calls === 1 ? null : { synced: [], plain: 'Later', instrumental: false };
      },
      getLibrary: () => library
    });
    expect(await service.fetch(track.id)).toBeNull();
    expect(await service.fetch(track.id)).toEqual({ synced: [], plain: 'Later', instrumental: false });
    service.clear();
    expect(await service.fetch(track.id)).toEqual({ synced: [], plain: 'Later', instrumental: false });
    expect(calls).toBe(3);
  });

  it('reports instrumental lyrics as a valid result', async () => {
    const track = makeTrack({ id: trackIdFor(3), title: 'Instrumental', artist: 'Band', album: '', durationMs: 0 });
    const service = new LyricsService({
      fetchLyrics: async () => ({ synced: [], plain: '', instrumental: true }),
      getLibrary: () => makeLibrary([track])
    });
    expect(await service.fetch(track.id)).toEqual({ synced: [], plain: '', instrumental: true });
  });
});
