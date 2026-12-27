import { describe, expect, it } from 'vitest';
import { isAllowedWebUrl } from '../src/main/validation';

describe('web source link allowlist', () => {
  it('allows known source and licence hosts over https', () => {
    expect(isAllowedWebUrl('https://archive.org/details/compugraphics')).toBe(true);
    expect(isAllowedWebUrl('https://en.wikipedia.org/wiki/Anathema_(band)')).toBe(true);
    expect(isAllowedWebUrl('https://creativecommons.org/licenses/by/4.0/')).toBe(true);
    expect(isAllowedWebUrl('https://musicbrainz.org/artist/abc')).toBe(true);
    expect(isAllowedWebUrl('https://open.spotify.com/track/x')).toBe(false);
    expect(isAllowedWebUrl('https://github.com/muify/linux/releases')).toBe(true);
  });

  it('rejects non-https, credentials, ports and lookalike hosts', () => {
    expect(isAllowedWebUrl('http://archive.org/details/x')).toBe(false);
    expect(isAllowedWebUrl('https://archive.org.evil.example/x')).toBe(false);
    expect(isAllowedWebUrl('https://user:pass@archive.org/x')).toBe(false);
    expect(isAllowedWebUrl('https://archive.org:8443/x')).toBe(false);
    expect(isAllowedWebUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedWebUrl(null)).toBe(false);
  });
});
