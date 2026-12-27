import { describe, expect, it } from 'vitest';
import {
  buildMagnet,
  classifyTorrentQuality,
  decodeBencode,
  defaultTorrentSelection,
  extractMagnetInfoHash,
  inspectTorrentBytes,
  isValidMagnetUri,
  magnetDisplayName,
  rankTorrentHits
} from '../src/shared/torrent';
import { TorrentSearchClient } from '../src/main/torrent-client';

function bencode(value: unknown): Buffer {
  if (typeof value === 'number') return Buffer.from(`i${Math.trunc(value)}e`, 'ascii');
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([Buffer.from(`${bytes.length}:`, 'ascii'), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(`${value.length}:`, 'ascii'), value]);
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
  if (value && typeof value === 'object') {
    const parts: Buffer[] = [Buffer.from('d')];
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      parts.push(bencode(key), bencode((value as Record<string, unknown>)[key]));
    }
    parts.push(Buffer.from('e'));
    return Buffer.concat(parts);
  }
  throw new Error('unsupported');
}

describe('torrent pure helpers', () => {
  it('parses and builds magnets with hex and base32 info hashes', () => {
    const hex = '0123456789abcdef0123456789abcdef01234567';
    const magnet = buildMagnet(hex, 'Anathema - Eternity [FLAC]');
    expect(magnet).toContain(`urn:btih:${hex}`);
    expect(magnet).toContain('dn=Anathema%20-%20Eternity%20%5BFLAC%5D');
    expect(extractMagnetInfoHash(magnet)).toBe(hex);
    expect(isValidMagnetUri(magnet)).toBe(true);
    const base32 = 'AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH';
    expect(extractMagnetInfoHash(`magnet:?xt=urn:btih:${base32}`)).toBe(hex);
    expect(isValidMagnetUri('http://example.com/a.torrent')).toBe(false);
    expect(extractMagnetInfoHash('magnet:?xt=urn:btih:short')).toBeNull();
    expect(magnetDisplayName(magnet)).toBe('Anathema - Eternity [FLAC]');
    expect(magnetDisplayName('magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toMatch(/Torrent aaaaaaaaaaaa/);
  });

  it('decodes bencode and inspects a .torrent file with audio selection defaults', () => {
    const torrent = bencode({
      announce: 'udp://tracker.example:1337/announce',
      'announce-list': [['udp://tracker.example:1337/announce'], ['https://backup.example/announce']],
      info: {
        name: 'Anathema - Eternity',
        'piece length': 16384,
        pieces: Buffer.alloc(20),
        files: [
          { length: 30000000, path: ['01 - Sentient.flac'] },
          { length: 5000000, path: ['01 - Sentient.mp3'] },
          { length: 20000000, path: ['02 - Angelica.flac'] },
          { length: 4000, path: ['cover.jpg'] },
          { length: 4000, path: ['readme.txt'] }
        ]
      }
    });
    const decoded = decodeBencode(torrent) as Record<string, unknown>;
    expect(decoded.announce).toBe('udp://tracker.example:1337/announce');
    const preview = inspectTorrentBytes(torrent);
    expect(preview.name).toBe('Anathema - Eternity');
    expect(preview.totalBytes).toBe(55008000);
    expect(preview.files.map((file) => file.path)).toEqual([
      '01 - Sentient.flac',
      '01 - Sentient.mp3',
      '02 - Angelica.flac',
      'cover.jpg',
      'readme.txt'
    ]);
    expect(preview.files.filter((file) => file.audio).map((file) => file.path)).toEqual([
      '01 - Sentient.flac',
      '01 - Sentient.mp3',
      '02 - Angelica.flac'
    ]);
    expect(defaultTorrentSelection(preview.files)).toEqual([0, 2]);
    expect(preview.trackers).toEqual(['udp://tracker.example:1337/announce', 'https://backup.example/announce']);
    expect(() => inspectTorrentBytes(Buffer.from('not bencode'))).toThrow();
  });

  it('classifies release quality and filters suspicious or video releases', () => {
    expect(classifyTorrentQuality('Anathema Eternity (24bit/96kHz) FLAC')).toBe('hi_res');
    expect(classifyTorrentQuality('Anathema - Eternity [FLAC] [CD Rip]')).toBe('lossless');
    expect(classifyTorrentQuality('Anathema Eternity 320 mp3')).toBe('mp3');
    expect(classifyTorrentQuality('Anathema Eternity 256 AAC')).toBe('high');
    expect(classifyTorrentQuality('Movie 2024 1080p x264 BluRay')).toBe('other');
    expect(classifyTorrentQuality('Album cracked keygen')).toBe('other');
    const hits = [
      { id: 'a', providerId: 'thepiratebay', providerName: 'TPB', title: 'Anathema Eternity 128 mp3', infoHash: 'a'.repeat(40), sizeBytes: 40000000, seeders: 200, leechers: 2, quality: classifyTorrentQuality('Anathema Eternity 128 mp3'), category: '', sourceUrl: null, publishedAt: null, magnetUri: buildMagnet('a'.repeat(40), 'x') },
      { id: 'b', providerId: 'torrents_csv', providerName: 'Torrents-CSV', title: 'Anathema Eternity FLAC', infoHash: 'b'.repeat(40), sizeBytes: 500000000, seeders: 20, leechers: 1, quality: classifyTorrentQuality('Anathema Eternity FLAC'), category: '', sourceUrl: null, publishedAt: null, magnetUri: buildMagnet('b'.repeat(40), 'y') },
      { id: 'c', providerId: 'knaben', providerName: 'Knaben', title: 'Anathema Eternity 24bit 96kHz', infoHash: 'c'.repeat(40), sizeBytes: 1200000000, seeders: 1, leechers: 0, quality: classifyTorrentQuality('Anathema Eternity 24bit 96kHz'), category: '', sourceUrl: null, publishedAt: null, magnetUri: buildMagnet('c'.repeat(40), 'z') },
      { id: 'd', providerId: 'thepiratebay', providerName: 'TPB', title: 'Anathema cracked keygen', infoHash: 'd'.repeat(40), sizeBytes: 120000, seeders: 50, leechers: 0, quality: classifyTorrentQuality('Anathema cracked keygen'), category: '', sourceUrl: null, publishedAt: null, magnetUri: buildMagnet('d'.repeat(40), 'w') }
    ];
    const ranked = rankTorrentHits(hits);
    expect(ranked.map((hit) => hit.infoHash[0])).toEqual(['c', 'b', 'a']);
  });
});

describe('TorrentSearchClient', () => {
  it('queries public indexes, merges by info hash, caches and tolerates provider failures', async () => {
    const hashFlac = '1'.repeat(40);
    const hashMp3 = '2'.repeat(40);
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const href = String(input);
      calls.push(href);
      const url = new URL(href);
      if (url.hostname === 'apibay.org') {
        return new Response(
          JSON.stringify([
            { id: '10', name: 'Anathema - Eternity [FLAC]', info_hash: hashFlac, seeders: '25', leechers: '2', size: '500000000', added: '1700000000', category: '101' },
            { id: '11', name: 'Movie 1080p', info_hash: '3'.repeat(40), seeders: '50', leechers: '1', size: '1000', added: '1700000000', category: '201' },
            { id: '0', name: 'No results returned', info_hash: '', seeders: '0', leechers: '0', size: '0', added: '0', category: '0' }
          ])
        );
      }
      if (url.hostname === 'torrents-csv.com') {
        return new Response(
          JSON.stringify({
            torrents: [
              { infohash: hashFlac, name: 'Anathema - Eternity [FLAC]', size_bytes: 500000000, created_unix: 1700000000, seeders: 30, leechers: 1 },
              { infohash: hashMp3, name: 'Anathema - Eternity 320 mp3', size_bytes: 100000000, created_unix: 1700000000, seeders: 40, leechers: 2 }
            ]
          })
        );
      }
      if (url.hostname === 'bt4gprx.com') {
        return new Response(`<rss><channel><item>
          <title><![CDATA[Anathema Eternity FLAC BT4G]]></title>
          <link>magnet:?xt=urn:btih:${hashFlac}&amp;dn=x</link>
          <guid>https://bt4gprx.com/magnet/abc</guid>
          <description><![CDATA[Category: Audio<br/>Size: 480 MB]]></description>
          <pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>
        </item></channel></rss>`);
      }
      if (url.hostname === 'knaben.org') {
        return new Response(`<table>
          <tr data-id="${hashMp3}">
            <td>Audio</td>
            <td><a title="Anathema Eternity mp3" href="magnet:?xt=urn:btih:${hashMp3}&amp;dn=k">Anathema</a></td>
            <td title="90000000 Bytes">90 MB</td>
            <td>x</td>
            <td>12</td>
            <td>1</td>
            <td>KnabenSource</td>
          </tr>
        </table>`);
      }
      throw new TypeError('network down');
    }) as typeof fetch;
    const client = new TorrentSearchClient({ fetchImpl: fakeFetch, now: () => 10_000, timeoutMs: 1000 });
    const result = await client.search('anathema');
    expect(result.errors).toEqual([]);
    expect(result.hits.map((hit) => hit.infoHash)).toEqual([hashFlac, hashMp3]);
    expect(result.hits[0]).toMatchObject({
      providerId: 'torrents_csv',
      title: 'Anathema - Eternity [FLAC]',
      seeders: 30,
      quality: 'lossless',
      sizeBytes: 500000000
    });
    expect(result.hits[1]).toMatchObject({ providerId: 'torrents_csv', title: 'Anathema - Eternity 320 mp3', quality: 'mp3', seeders: 40 });
    expect(calls.some((url) => url.includes('flac'))).toBe(true);
    const callCount = calls.length;
    const cached = await client.search('anathema');
    expect(cached).toEqual(result);
    expect(calls.length).toBe(callCount);

    // A provider failure is reported but results from the others remain.
    const partialFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.hostname === 'apibay.org') throw new TypeError('down');
      if (url.hostname === 'torrents-csv.com') {
        return new Response(JSON.stringify({ torrents: [{ infohash: hashFlac, name: 'FLAC release', size_bytes: 10, seeders: 2 }] }));
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const partial = await new TorrentSearchClient({ fetchImpl: partialFetch, now: () => 10_000, timeoutMs: 1000 }).search('flac album');
    expect(partial.hits).toHaveLength(1);
    expect(partial.errors.length).toBeGreaterThan(0);
  });
});
