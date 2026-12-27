import { describe, expect, it } from 'vitest';
import { coverIdForUrl, sha1Hex } from '../src/shared/covers';

describe('remote cover ids', () => {
  it('hashes URLs to stable, validation-safe cover file names', () => {
    const url = 'https://cdn-images.dzcdn.net/images/cover/abc123/500x500-000000-80-0-0.jpg';
    const id = coverIdForUrl(url);
    expect(id).toMatch(/^[a-f0-9]{40}\.(jpg|jpeg|png|webp|gif)$/);
    expect(coverIdForUrl(url)).toBe(id);
    expect(coverIdForUrl('https://cdn-images.dzcdn.net/images/cover/abc123/500x500.jpg')).not.toBe(id);
  });

  it('keeps the extension from the URL path and defaults to jpg', () => {
    expect(coverIdForUrl('https://example.com/art.png?size=large')).toMatch(/^[a-f0-9]{40}\.png$/);
    expect(coverIdForUrl('https://example.com/art.webp')).toMatch(/^[a-f0-9]{40}\.webp$/);
    expect(coverIdForUrl('https://example.com/image')).toMatch(/^[a-f0-9]{40}\.jpg$/);
  });

  it('rejects non-http and malformed URLs', () => {
    expect(coverIdForUrl('')).toBeNull();
    expect(coverIdForUrl('not a url')).toBeNull();
    expect(coverIdForUrl('file:///etc/passwd')).toBeNull();
    expect(coverIdForUrl('javascript:alert(1)')).toBeNull();
    expect(coverIdForUrl('https://user:pass@example.com/a.jpg')).toBeNull();
    expect(coverIdForUrl('http://example.com/a.jpg')).toBeNull();
    expect(coverIdForUrl('https://127.0.0.1/a.jpg')).toBeNull();
    expect(coverIdForUrl('https://localhost/a.jpg')).toBeNull();
    expect(coverIdForUrl('https://192.168.1.5/a.jpg')).toBeNull();
    expect(coverIdForUrl('https://[::1]/a.jpg')).toBeNull();
  });

  it('implements SHA-1 for stable ids', () => {
    expect(sha1Hex('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
    expect(sha1Hex('')).toBe('da39a3ee5e6b4b0d3255bfef95601890afd80709');
  });
});
