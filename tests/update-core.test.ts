import { describe, expect, it } from 'vitest';
import {
  assetKindForName,
  chooseReleaseAsset,
  compareSemver,
  compareVersionStrings,
  downloadTargetPath,
  evaluateRelease,
  findChecksumAsset,
  formatSemver,
  installInstructions,
  isAutomaticUpdateCheckDue,
  isNewerVersion,
  isTrustedDownloadUrl,
  parseChecksumText,
  parseDigest,
  parseReleasePayload,
  parseSemver,
  planAppImageInstall,
  sanitizeAssetFileName,
  shellQuote,
  shouldDismissUpdateSwipe,
  shouldShowUpdatePrompt,
  UPDATE_CHECK_INTERVAL_MS,
  updatesDirectory
} from '../src/shared/update-core';
import type { ReleaseAsset } from '../src/shared/update-core';

const HASH = 'a'.repeat(64);
const HASH2 = 'b'.repeat(64);

function asset(name: string, extra: Partial<ReleaseAsset> = {}): ReleaseAsset {
  return { name, size: 1000, downloadUrl: `https://github.com/muify/linux/releases/download/v1.2.0/${name}`, contentType: 'application/octet-stream', digest: null, ...extra };
}

function release(overrides: Record<string, unknown> = {}) {
  return {
    tag_name: 'v1.2.0',
    name: 'Muify 1.2.0',
    body: '## Highlights\n- Faster library scans\n- New queue controls',
    draft: false,
    prerelease: false,
    published_at: '2026-12-20T10:00:00Z',
    html_url: 'https://github.com/muify/linux/releases/tag/v1.2.0',
    assets: [
      { name: 'muify-linux-v1.2.0.deb', size: 90_000_000, browser_download_url: 'https://github.com/muify/linux/releases/download/v1.2.0/muify-linux-v1.2.0.deb', content_type: 'application/vnd.debian.binary-package' },
      { name: 'muify-linux-v1.2.0.AppImage', size: 100_000_000, browser_download_url: 'https://github.com/muify/linux/releases/download/v1.2.0/muify-linux-v1.2.0.AppImage', content_type: 'application/octet-stream', digest: `sha256:${HASH2}` },
      { name: 'muify-linux-v1.2.0.AppImage.sha256', size: 100, browser_download_url: 'https://github.com/muify/linux/releases/download/v1.2.0/muify-linux-v1.2.0.AppImage.sha256', content_type: 'text/plain' }
    ],
    ...overrides
  };
}

describe('SemVer parsing and comparison', () => {
  it('parses versions with and without a v prefix and build metadata', () => {
    expect(parseSemver('v1.2.3')).toMatchObject({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver('  V0.10.20 ')).toMatchObject({ major: 0, minor: 10, patch: 20 });
    expect(parseSemver('1.2.3-beta.2+build.9')).toMatchObject({ prerelease: ['beta', 2], build: ['build', '9'] });
    expect(formatSemver(parseSemver('v1.2.3-rc.1')!)).toBe('1.2.3-rc.1');
  });

  it('rejects invalid versions', () => {
    for (const bad of ['', '1.2', 'v1', '1.2.3.4', '01.2.3', '1.2.3-01', '1.2.3-', '1.2.3+', 'latest', 'vv1.2.3', '1.2.x']) {
      expect(parseSemver(bad), bad).toBeNull();
    }
  });

  it('orders major, minor and patch versions correctly', () => {
    expect(compareVersionStrings('v1.2.3', '1.2.3')).toBe(0);
    expect(compareVersionStrings('v1.10.0', 'v1.9.9')).toBe(1);
    expect(compareVersionStrings('2.0.0', '10.0.0')).toBe(-1);
    expect(compareVersionStrings('1.2.4', '1.2.3')).toBe(1);
    expect(isNewerVersion('v1.2.0', '1.1.9')).toBe(true);
    expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('0.9.0', '1.0.0')).toBe(false);
    expect(isNewerVersion('garbage', '1.0.0')).toBe(false);
  });

  it('follows SemVer prerelease precedence', () => {
    const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      expect(compareSemver(parseSemver(ordered[i])!, parseSemver(ordered[i + 1])!), ordered[i]).toBe(-1);
    }
    // Build metadata does not affect precedence.
    expect(compareVersionStrings('1.0.0+a', '1.0.0+b')).toBe(0);
  });
});

describe('release parsing and evaluation', () => {
  it('evaluates a newer release with an AppImage and deb, preferring the AppImage', () => {
    const result = evaluateRelease('1.0.0', release());
    expect(result.status).toBe('available');
    expect(result.latestVersion).toBe('1.2.0');
    expect(result.kind).toBe('appimage');
    expect(result.asset?.name).toBe('muify-linux-v1.2.0.AppImage');
    expect(result.release?.notes).toContain('Faster library scans');
    expect(result.release?.versionString).toBe('1.2.0');
  });

  it('reports up-to-date for equal or older releases', () => {
    expect(evaluateRelease('1.2.0', release()).status).toBe('up-to-date');
    expect(evaluateRelease('v1.2.0', release()).status).toBe('up-to-date');
    expect(evaluateRelease('1.3.0', release()).status).toBe('up-to-date');
    expect(evaluateRelease('1.3.0', release()).reason).toBeNull();
  });

  it('ignores drafts, prereleases, malformed payloads and invalid versions', () => {
    expect(evaluateRelease('1.0.0', release({ draft: true }))).toMatchObject({ status: 'ignored', reason: 'draft' });
    expect(evaluateRelease('1.0.0', release({ prerelease: true }))).toMatchObject({ status: 'ignored', reason: 'prerelease' });
    expect(evaluateRelease('1.0.0', release({ tag_name: 'not-a-version' }))).toMatchObject({ status: 'ignored', reason: 'invalid-version' });
    expect(evaluateRelease('1.0.0', null)).toMatchObject({ status: 'ignored', reason: 'invalid-release' });
    expect(parseReleasePayload(release({ prerelease: true }))).toBeNull();
    expect(parseReleasePayload(release({ draft: true }))).toBeNull();
    expect(evaluateRelease('oops', release())).toMatchObject({ status: 'ignored', reason: 'invalid-current-version' });
  });


  it('ignores semver prerelease tags even when GitHub prerelease flag is false', () => {
    const beta = evaluateRelease('1.0.0', { ...release({ tag_name: 'v2.0.0-beta.1' }), prerelease: false });
    expect(beta).toMatchObject({ status: 'ignored', reason: 'prerelease' });
  });

  it('does not select ARM assets on x64', () => {
    const chosen = chooseReleaseAsset([
      asset('muify-linux-v1.2.0-arm64.AppImage'),
      asset('muify-linux-v1.2.0-x86_64.AppImage')
    ]);
    expect(chosen?.asset.name).toBe('muify-linux-v1.2.0-x86_64.AppImage');
    expect(chooseReleaseAsset([asset('muify-linux-v1.2.0-arm64.AppImage')])).toBeNull();
  });
  it('falls back to the .deb when no AppImage is attached', () => {
    const payload = release({ assets: [release().assets[0], release().assets[2]] });
    const result = evaluateRelease('1.0.0', payload);
    expect(result.status).toBe('available');
    expect(result.kind).toBe('deb');
    expect(result.asset?.name).toMatch(/\.deb$/);
  });

  it('ignores releases without a compatible installer asset', () => {
    const payload = release({ assets: [release().assets[2], asset('source.tar.gz'), asset('muify-linux-v1.2.0.AppImage.sig')] });
    const result = evaluateRelease('1.0.0', payload);
    expect(result).toMatchObject({ status: 'ignored', reason: 'no-compatible-asset', latestVersion: '1.2.0' });
    expect(result.asset).toBeNull();
  });

  it('drops assets with untrusted, non-HTTPS or traversal download URLs', () => {
    const bad = release({
      assets: [
        { name: 'evil.AppImage', size: 1, browser_download_url: 'http://github.com/muify/linux/releases/download/v1/evil.AppImage' },
        { name: 'evil2.AppImage', size: 1, browser_download_url: 'https://evil.example/evil2.AppImage' },
        { name: '../evil3.AppImage', size: 1, browser_download_url: 'https://github.com/muify/linux/releases/download/v1/x' }
      ]
    });
    const parsed = parseReleasePayload(bad)!;
    expect(parsed.assets).toEqual([]);
    expect(evaluateRelease('1.0.0', bad).status).toBe('ignored');
  });

  it('handles missing optional fields with safe defaults', () => {
    const parsed = parseReleasePayload({ tag_name: 'v2.0.0', assets: [] })!;
    expect(parsed).toMatchObject({ title: 'Muify v2.0.0', notes: '', publishedAt: '' });
    expect(parsed.htmlUrl).toBe('https://github.com/muify/linux/releases/tag/v2.0.0');
  });

  it('classifies assets and selects AppImage over deb regardless of order', () => {
    expect(assetKindForName('Muify.AppImage')).toBe('appimage');
    expect(assetKindForName('muify.deb')).toBe('deb');
    expect(assetKindForName('muify.AppImage.sha256')).toBeNull();
    const chosen = chooseReleaseAsset([asset('a.deb'), asset('b.AppImage'), asset('c.AppImage')]);
    expect(chosen?.asset.name).toBe('b.AppImage');
    expect(chooseReleaseAsset([])).toBeNull();
  });
});

describe('download URLs, checksums and paths', () => {
  it('accepts only trusted GitHub HTTPS download URLs', () => {
    expect(isTrustedDownloadUrl('https://github.com/muify/linux/releases/download/v1/a.AppImage')).toBe(true);
    expect(isTrustedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/2')).toBe(true);
    expect(isTrustedDownloadUrl('https://release-assets.githubusercontent.com/x')).toBe(true);
    expect(isTrustedDownloadUrl('http://github.com/x')).toBe(false);
    expect(isTrustedDownloadUrl('https://github.com.evil.test/x')).toBe(false);
    expect(isTrustedDownloadUrl('https://user@github.com/x')).toBe(false);
    expect(isTrustedDownloadUrl('https://github.com:444/x')).toBe(false);
    expect(isTrustedDownloadUrl('file:///etc/passwd')).toBe(false);
    expect(isTrustedDownloadUrl(42)).toBe(false);
  });

  it('sanitizes asset file names and blocks path traversal in update paths', () => {
    expect(sanitizeAssetFileName('muify-linux-v1.2.0-x86_64.AppImage')).toBe('muify-linux-v1.2.0-x86_64.AppImage');
    expect(sanitizeAssetFileName('a b.deb')).toBe('a b.deb');
    for (const bad of ['', '..', '.', 'a/b', 'a\\b', '../evil.AppImage', 'bad\u0000name', 'x'.repeat(201)]) {
      expect(sanitizeAssetFileName(bad), bad).toBeNull();
    }
    expect(updatesDirectory('/home/me/.config/Muify/')).toBe('/home/me/.config/Muify/updates');
    expect(downloadTargetPath('/data/ud', 'muify.AppImage')).toBe('/data/ud/updates/muify.AppImage');
    expect(downloadTargetPath('/data/ud', '../library.json')).toBeNull();
    expect(downloadTargetPath('/data/ud', 'sub/file.deb')).toBeNull();
  });

  it('finds the best checksum asset and parses checksum files', () => {
    const assets = [
      asset('muify-linux-v1.2.0.AppImage'),
      asset('muify-linux-v1.2.0.deb'),
      asset('muify-linux-v1.2.0.deb.sha256'),
      asset('muify-linux-v1.2.0.AppImage.sha256')
    ];
    expect(findChecksumAsset(assets, 'muify-linux-v1.2.0.AppImage')?.name).toBe('muify-linux-v1.2.0.AppImage.sha256');
    expect(findChecksumAsset(assets, 'muify-linux-v1.2.0.deb')?.name).toBe('muify-linux-v1.2.0.deb.sha256');
    expect(findChecksumAsset([asset('x.AppImage'), asset('sha256sums.txt')], 'x.AppImage')?.name).toBe('sha256sums.txt');
    expect(findChecksumAsset([asset('x.AppImage')], 'x.AppImage')).toBeNull();

    expect(parseChecksumText(`${HASH}  muify-linux-v1.2.0.AppImage\n${HASH2} *muify-linux-v1.2.0.deb\n`, 'muify-linux-v1.2.0.deb')).toBe(HASH2);
    expect(parseChecksumText(`${HASH}  ./dist/muify-linux-v1.2.0.AppImage\n${HASH2}  other.deb`, 'muify-linux-v1.2.0.AppImage')).toBe(HASH);
    expect(parseChecksumText(`${HASH}\n`)).toBe(HASH);
    expect(parseChecksumText('# comment\n\n' + HASH2 + '\n', 'anything.AppImage')).toBe(HASH2);
    expect(parseChecksumText(`${HASH}  a.deb\n${HASH2}  b.deb\n`, 'c.deb')).toBeNull();
    expect(parseChecksumText('not a checksum')).toBeNull();
    expect(parseDigest(`sha256:${HASH}`)).toBe(HASH);
    expect(parseDigest(`SHA256:${HASH2}`)).toBe(HASH2);
    expect(parseDigest('md5:abc')).toBeNull();
  });

  it('plans atomic AppImage replacement next to the running AppImage', () => {
    const plan = planAppImageInstall('/home/me/Applications/Muify.AppImage', 4242);
    expect(plan).toEqual({
      targetPath: '/home/me/Applications/Muify.AppImage',
      stagingPath: '/home/me/Applications/.Muify.AppImage.muify-update-4242.part',
      backupPath: '/home/me/Applications/.Muify.AppImage.muify-previous-4242'
    });
    expect(planAppImageInstall('relative/Muify.AppImage', 1)).toBeNull();
    expect(planAppImageInstall('/home/me/Muify.deb', 1)).toBeNull();
    expect(planAppImageInstall('/home/me/Muify.tar.gz', 1)).toBeNull();
    expect(planAppImageInstall('/home/me/Muify.AppImage', 0)).toBeNull();
    // install.sh puts the AppImage at ~/.local/bin/muify (no .AppImage suffix).
    expect(planAppImageInstall('/home/me/.local/bin/muify', 7, 'ab12cd34')).toEqual({
      targetPath: '/home/me/.local/bin/muify',
      stagingPath: '/home/me/.local/bin/.muify.muify-update-7-ab12cd34.part',
      backupPath: '/home/me/.local/bin/.muify.muify-previous-7-ab12cd34'
    });
  });

  it('builds clear install instructions and safe shell quoting', () => {
    expect(shellQuote('/tmp/a b.deb')).toBe("'/tmp/a b.deb'");
    expect(shellQuote('plain-file.deb')).toBe('plain-file.deb');
    expect(shellQuote("it's.deb")).toBe("'it'\\''s.deb'");
    const deb = installInstructions('deb', '/home/me/Downloads/muify-linux-v1.2.0.deb');
    expect(deb.command).toBe('sudo apt install /home/me/Downloads/muify-linux-v1.2.0.deb');
    expect(deb.steps.join(' ')).toMatch(/library and playlists stay/i);
    const appimage = installInstructions('appimage', '/home/me/My Apps/muify.AppImage');
    expect(appimage.command).toBe("chmod +x '/home/me/My Apps/muify.AppImage' && '/home/me/My Apps/muify.AppImage'");
  });
});

describe('update prompt swipe dismissal', () => {
  it('dismisses horizontal drags in either direction once past the distance threshold', () => {
    expect(shouldDismissUpdateSwipe(56, 0, 0, 0, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(-56, 0, 0, 0, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(55.9, 0, 0, 0, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(-55.9, 0, 0, 0, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(20, 10, 0, 0, 56, 520)).toBe(false);
  });

  it('dismisses downward drags and downward flings but never upward drags', () => {
    expect(shouldDismissUpdateSwipe(0, 56, 0, 0, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(8, 57, 0, 0, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(0, 20, 0, 300, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(0, 20, 0, 520, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(0, 0, 0, 900, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(0, -56, 0, 0, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(0, -20, 0, -900, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(0, -20, 0, 900, 56, 520)).toBe(false);
  });

  it('dismisses horizontal flings in either direction and ignores slow drags', () => {
    expect(shouldDismissUpdateSwipe(12, 0, 520, 0, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(-12, 0, -520, 0, 56, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(12, 0, 519, 0, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(-12, 0, -519, 0, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(30, 30, 200, 200, 56, 520)).toBe(false);
  });

  it('honours custom thresholds and rejects non-finite input', () => {
    expect(shouldDismissUpdateSwipe(24, 0, 0, 0, 20, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(0, 24, 0, 0, 20, 520)).toBe(true);
    expect(shouldDismissUpdateSwipe(0, 0, 0, 400, 56, 300)).toBe(false);
    expect(shouldDismissUpdateSwipe(0, 1, 0, 400, 56, 300)).toBe(true);
    expect(shouldDismissUpdateSwipe(Number.NaN, 0, 0, 0, 56, 520)).toBe(false);
    expect(shouldDismissUpdateSwipe(100, 0, 0, Number.POSITIVE_INFINITY, 56, 520)).toBe(false);
  });

  it('also accepts a gesture object and optional thresholds', () => {
    expect(shouldDismissUpdateSwipe({ offsetX: 0, offsetY: 0, velocityX: -600, velocityY: 0 })).toBe(true);
    expect(shouldDismissUpdateSwipe({ offsetX: 0, offsetY: -80, velocityX: 0, velocityY: -600 })).toBe(false);
    expect(
      shouldDismissUpdateSwipe({
        offsetX: 0,
        offsetY: 0,
        velocityX: 0,
        velocityY: 400,
        distanceThreshold: 56,
        flingThreshold: 300
      })
    ).toBe(false);
    expect(shouldDismissUpdateSwipe(80, 0, 0, 0)).toBe(true);
  });
});


describe('update prompt visibility and automatic check schedule', () => {
  it('shows a prompt only for a non-blank, non-dismissed version', () => {
    expect(shouldShowUpdatePrompt('1.2.1', null)).toBe(true);
    expect(shouldShowUpdatePrompt('1.2.1', '')).toBe(true);
    expect(shouldShowUpdatePrompt('1.2.1', '1.2.0')).toBe(true);
    expect(shouldShowUpdatePrompt(' 1.2.1 ', '1.2.1')).toBe(false);
    expect(shouldShowUpdatePrompt(null, null)).toBe(false);
    expect(shouldShowUpdatePrompt('', '')).toBe(false);
    expect(shouldShowUpdatePrompt('   ', '1.2.1')).toBe(false);
  });

  it('runs automatic checks only when enabled and an hour has elapsed', () => {
    const now = 1_800_000_000_000;
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(60 * 60 * 1000);
    expect(isAutomaticUpdateCheckDue(false, null, now)).toBe(false);
    expect(isAutomaticUpdateCheckDue(false, now - UPDATE_CHECK_INTERVAL_MS, now)).toBe(false);
    expect(isAutomaticUpdateCheckDue(true, null, now)).toBe(true);
    expect(isAutomaticUpdateCheckDue(true, now - 1000, now)).toBe(false);
    expect(isAutomaticUpdateCheckDue(true, now - UPDATE_CHECK_INTERVAL_MS + 1, now)).toBe(false);
    expect(isAutomaticUpdateCheckDue(true, now - UPDATE_CHECK_INTERVAL_MS, now)).toBe(true);
    expect(isAutomaticUpdateCheckDue(true, now + 60_000, now)).toBe(true);
  });
});
