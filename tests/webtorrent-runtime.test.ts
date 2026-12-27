import { describe, expect, it } from 'vitest';

describe('WebTorrent runtime packaging', () => {
  it('loads WebTorrent without bundling the native WebRTC addon', async () => {
    const specifier = 'webtorrent';
    const module = (await import(specifier)) as { default: { WEBRTC_SUPPORT?: boolean } };
    const WebTorrent = module.default;
    expect(typeof WebTorrent).toBe('function');
    expect(WebTorrent.WEBRTC_SUPPORT).toBe(false);
  });
});
