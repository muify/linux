import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const mainSource = readFileSync(path.join(root, 'src/main/main.ts'), 'utf8');
const installerSource = readFileSync(path.join(root, 'install.sh'), 'utf8');
const typesSource = readFileSync(path.join(root, 'src/shared/types.ts'), 'utf8');
const readmeSource = readFileSync(path.join(root, 'README.md'), 'utf8');
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8'));

describe('Linux desktop integration', () => {
  it('keeps the release and app version in sync for 1.3.14', () => {
    expect(pkg.version).toBe('1.3.14');
    expect(lock.version).toBe('1.3.14');
    expect(lock.packages[''].version).toBe('1.3.14');
    expect(typesSource).toContain("APP_VERSION = '1.3.14'");
    expect(installerSource).toContain('MUIFY_VERSION=v1.3.14');
    expect(readmeSource).toContain('Version **1.3.14**');
  });

  it('uses one reverse-DNS identity for the Electron app ID, WM_CLASS and desktop file', () => {
    const desktopId = 'com.muify.linux';
    expect(pkg.desktopName).toBe(`${desktopId}.desktop`);
    expect(pkg.build.linux.syncDesktopName).toBe(true);
    expect(pkg.build.linux.desktop.entry.StartupWMClass).toBe(desktopId);
    expect(pkg.build.appId).toBe(desktopId);
    expect(mainSource).toContain('app.disableHardwareAcceleration()');
    expect(mainSource).toContain('ensureCanonicalDesktopEntry');
    const setDesktopName = mainSource.indexOf(`app.setDesktopName('${desktopId}.desktop')`);
    const ready = mainSource.indexOf('app.whenReady');
    expect(setDesktopName).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(-1);
    expect(setDesktopName).toBeLessThan(ready);
  });

  it('ships a complete icon theme set for the window, package and installer', () => {
    for (const size of [16, 24, 32, 48, 64, 128, 192, 256, 512]) {
      expect(existsSync(path.join(root, `build/icons/${size}x${size}.png`))).toBe(true);
      expect(existsSync(path.join(root, `build/icons/muify-icon-${size}.png`))).toBe(true);
      expect(pkg.build.extraResources[0].filter).toContain(`muify-icon-${size}.png`);
    }
    expect(existsSync(path.join(root, 'build/icons/muify-icon.svg'))).toBe(true);
  });

  it('keeps the packaged runtime lean', () => {
    expect(pkg.build.electronLanguages).toEqual(['en-US']);
    expect(pkg.build.compression).toBe('normal');
    expect(pkg.build.files).toContain('!node_modules/**/*.map');
    expect(pkg.dependencies.undici).toBeTruthy();
    expect(pkg.dependencies['webrtc-polyfill']).toMatch(/^file:vendor\/webrtc-polyfill-/);
    expect(existsSync(path.join(root, 'vendor/webrtc-polyfill/index.js'))).toBe(true);
    expect(Object.keys(lock.packages)).not.toContain('node_modules/node-datachannel');
    expect(Object.keys(lock.packages)).toContain('node_modules/webrtc-polyfill');
  });

  it('installs the matching desktop entry and always provides a fallback icon', () => {
    expect(installerSource).toContain('DESKTOP_ID="com.muify.linux"');
    expect(installerSource).toContain('"$APP_DIR/${DESKTOP_ID}.desktop"');
    expect(installerSource).toContain('StartupWMClass=com.muify.linux');
    expect(installerSource).toContain('scalable/apps/muify.svg');
    expect(installerSource).toContain('muify.desktop');
  });
});
