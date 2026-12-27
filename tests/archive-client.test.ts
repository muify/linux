import { describe, expect, it } from 'vitest';
import { InternetArchiveClient, licenseLabel } from '../src/main/archive-client';
import { archiveTrackLocalId } from '../src/shared/archive';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('InternetArchiveClient', () => {
  it('searches netlabels MP3 releases with licence filtering and URL-encoded query', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return jsonResponse({
        response: {
          docs: [
            {
              identifier: 'good-item',
              title: 'Good Release',
              creator: 'Good Artist',
              year: 2019,
              licenseurl: 'https://creativecommons.org/licenses/by/4.0/',
              downloads: 1200
            },
            {
              identifier: 'nc-item',
              title: 'Non-commercial Release',
              creator: 'NC Artist',
              licenseurl: 'https://creativecommons.org/licenses/by-nc/4.0/',
              downloads: 500
            },
            { identifier: 'no-license', title: 'Unknown', creator: 'Someone', downloads: 10 },
            {
              identifier: 'pd-item',
              title: 'Public Domain Release',
              creator: 'PD Artist',
              licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/',
              downloads: 800
            }
          ]
        }
      });
    }) as typeof fetch;
    const client = new InternetArchiveClient({ fetchImpl: fakeFetch });
    const permissive = await client.search('jazz piano');
    expect(permissive.map((item) => item.identifier)).toEqual(['good-item', 'pd-item']);
    expect(permissive[0]).toMatchObject({
      title: 'Good Release',
      creator: 'Good Artist',
      year: 2019,
      licenseLabel: 'CC BY 4.0',
      coverUrl: 'https://archive.org/services/img/good-item',
      pageUrl: 'https://archive.org/details/good-item',
      downloads: 1200
    });
    const firstUrl = new URL(urls[0]);
    expect(firstUrl.origin).toBe('https://archive.org');
    expect(firstUrl.pathname).toBe('/advancedsearch.php');
    const q = firstUrl.searchParams.get('q')!;
    expect(q).toContain('mediatype:audio');
    expect(q).toContain('collection:netlabels');
    expect(q).toContain('format:(MP3)');
    expect(q).toContain('jazz piano');
    expect(q).toContain('-licenseurl:(*nc* OR *nd*)');
    expect(firstUrl.searchParams.getAll('fl[]')).toEqual(expect.arrayContaining(['identifier', 'title', 'creator', 'licenseurl']));
    expect(firstUrl.searchParams.get('rows')).toBe('24');
    expect(firstUrl.searchParams.get('output')).toBe('json');

    const all = await client.search('jazz piano', { permissiveOnly: false, rows: 100, page: 2 });
    const secondUrl = new URL(urls[1]);
    const q2 = secondUrl.searchParams.get('q')!;
    expect(q2).not.toContain('-licenseurl:(*nc* OR *nd*)');
    expect(secondUrl.searchParams.get('rows')).toBe('50');
    expect(secondUrl.searchParams.get('page')).toBe('2');
    expect(all.map((item) => item.identifier)).toEqual(['good-item', 'nc-item', 'pd-item']);
  });

  it('maps licences to short labels and validates archive URLs', () => {
    expect(licenseLabel('https://creativecommons.org/licenses/by-sa/4.0/')).toBe('CC BY-SA 4.0');
    expect(licenseLabel('https://creativecommons.org/publicdomain/zero/1.0/')).toBe('CC0 1.0');
    expect(licenseLabel('https://creativecommons.org/publicdomain/mark/1.0/')).toBe('Public Domain');
    expect(licenseLabel(null)).toBe('Licence unknown');
    expect(new InternetArchiveClient().isAllowedLicense('https://example.com/license', true)).toBe(false);
    expect(new InternetArchiveClient().isAllowedLicense('https://creativecommons.org/licenses/by-nc/4.0/', true)).toBe(false);
    expect(new InternetArchiveClient().isAllowedLicense('https://creativecommons.org/licenses/by-nc/4.0/', false)).toBe(true);
  });

  it('parses an item, dedupes alternate encodings and builds downloadable tracks', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/metadata/test-release');
      return jsonResponse({
        metadata: {
          title: 'Test Release',
          creator: 'Test Artist',
          date: '2021-04-02',
          licenseurl: 'https://creativecommons.org/licenses/by-sa/4.0/',
          description: '<p>First paragraph<br>Second line &amp; more</p>'
        },
        files: [
          { name: '01 - First Track.mp3', title: 'First Track', track: '1', artist: 'Test Artist', length: '03:21', size: '5000000', format: 'VBR MP3' },
          { name: '01 - First Track_64kb.mp3', title: 'First Track', track: '1', length: '03:21', size: '1000000', format: '64Kbps MP3' },
          { name: '02 - Second Track.mp3', title: 'Second Track', track: '2', length: '241', artist: 'Featured Artist', size: '6000000', format: 'VBR MP3' },
          { name: '02 - Second Track_vbr.mp3', title: 'Second Track', track: '2', length: '241', size: '4500000', format: 'VBR MP3' },
          { name: 'tiny.mp3', title: 'Tiny', size: '1000', format: 'VBR MP3' },
          { name: 'cover.flac', title: 'FLAC', size: '50000000', format: 'FLAC' },
          { name: '__ia_thumb.jpg', size: '10000', format: 'JPEG Thumb' },
          { name: 'spectrogram.png', size: '10000', format: 'PNG' },
          { name: '03 - Third Track.mp3', title: 'Third Track', artist: 'Test Artist', size: '4000000', format: 'VBR MP3' }
        ]
      });
    }) as typeof fetch;
    const client = new InternetArchiveClient({ fetchImpl: fakeFetch });
    const item = await client.item('test-release');
    expect(item).toMatchObject({
      identifier: 'test-release',
      title: 'Test Release',
      creator: 'Test Artist',
      year: 2021,
      licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
      licenseLabel: 'CC BY-SA 4.0',
      coverUrl: 'https://archive.org/services/img/test-release',
      pageUrl: 'https://archive.org/details/test-release',
      description: 'First paragraph Second line & more'
    });
    expect(item.tracks.map((track) => track.title)).toEqual(['First Track', 'Second Track', 'Third Track']);
    expect(item.tracks[0]).toMatchObject({
      title: 'First Track',
      artists: ['Test Artist'],
      durationMs: 201000,
      trackNumber: 1,
      sizeBytes: 5000000,
      downloadUrl: 'https://archive.org/download/test-release/01%20-%20First%20Track.mp3',
      license: 'CC BY-SA 4.0',
      sourceUrl: 'https://archive.org/details/test-release'
    });
    expect(item.tracks[0].attribution).toContain('Test Artist');
    expect(item.tracks[0].attribution).toContain('CC BY-SA 4.0');
    expect(item.tracks[0].attribution).toContain('https://archive.org/details/test-release');
    expect(item.tracks[1]).toMatchObject({ durationMs: 241000, artists: ['Featured Artist'], sizeBytes: 6000000, trackNumber: 2 });
    expect(item.tracks[0].id).toBe(archiveTrackLocalId('test-release', '01 - First Track.mp3'));
    expect(item.truncated).toBe(false);
  });

  it('caps very large releases and reports truncation', async () => {
    const files = Array.from({ length: 90 }, (_, index) => ({
      name: `${String(index + 1).padStart(2, '0')} Track.mp3`,
      title: `Track ${index + 1}`,
      track: String(index + 1),
      size: '5000000',
      format: 'VBR MP3'
    }));
    const fakeFetch = (async () => jsonResponse({ metadata: { title: 'Big', creator: 'Artist', licenseurl: 'https://creativecommons.org/licenses/by/4.0/' }, files })) as typeof fetch;
    const item = await new InternetArchiveClient({ fetchImpl: fakeFetch }).item('big');
    expect(item.tracks).toHaveLength(80);
    expect(item.truncated).toBe(true);
  });

  it('throws friendly errors for missing metadata and network failures', async () => {
    const emptyFetch = (async () => jsonResponse({ files: [] })) as typeof fetch;
    await expect(new InternetArchiveClient({ fetchImpl: emptyFetch }).item('missing')).rejects.toThrow(/no metadata/i);
    const failing = (async () => {
      throw new TypeError('network down');
    }) as typeof fetch;
    await expect(new InternetArchiveClient({ fetchImpl: failing }).search('jazz')).rejects.toThrow(/couldn.t reach the internet archive/i);
  });
});
