import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureCanonicalDesktopEntry, migrateLegacyDesktopEntry } from '../src/main/desktop-entry';

const roots: string[] = [];

async function tempHome(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muify-desktop-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('legacy desktop entry migration', () => {
  it('migrates the v1.0.0 muify.desktop entry to the reverse-DNS identity', async () => {
    const home = await tempHome();
    const apps = path.join(home, 'applications');
    await fs.mkdir(apps, { recursive: true });
    await fs.writeFile(
      path.join(apps, 'muify.desktop'),
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Muify',
        'Exec="/home/reza/.local/bin/muify"',
        'Icon=muify',
        'StartupWMClass=Muify',
        ''
      ].join('\n')
    );

    const migrated = await migrateLegacyDesktopEntry({ dataHome: home });
    expect(migrated).toBe(true);

    const target = await fs.readFile(path.join(apps, 'com.muify.linux.desktop'), 'utf8');
    expect(target).toContain('Exec="/home/reza/.local/bin/muify"');
    expect(target).toContain('StartupWMClass=com.muify.linux');
    expect(target).toContain('Icon=muify');
    await expect(fs.access(path.join(apps, 'muify.desktop'))).rejects.toThrow();
  });

  it('copies a fallback icon when the legacy icon is missing', async () => {
    const home = await tempHome();
    const apps = path.join(home, 'applications');
    await fs.mkdir(apps, { recursive: true });
    await fs.writeFile(
      path.join(apps, 'muify.desktop'),
      '[Desktop Entry]\nName=Muify\nExec=/usr/bin/muify\nIcon=muify\n'
    );
    const source = path.join(home, 'source-icon.png');
    await fs.writeFile(source, 'png-bytes');

    expect(await migrateLegacyDesktopEntry({ dataHome: home, iconSource: source })).toBe(true);
    const icon = await fs.readFile(path.join(home, 'icons/hicolor/512x512/apps/muify.png'), 'utf8');
    expect(icon).toBe('png-bytes');
  });

  it('ignores desktop files that are not Muify', async () => {
    const home = await tempHome();
    const apps = path.join(home, 'applications');
    await fs.mkdir(apps, { recursive: true });
    await fs.writeFile(path.join(apps, 'muify.desktop'), '[Desktop Entry]\nName=Something Else\nExec=other\n');

    expect(await migrateLegacyDesktopEntry({ dataHome: home })).toBe(false);
    await expect(fs.access(path.join(apps, 'com.muify.linux.desktop'))).rejects.toThrow();
  });
});

describe('canonical desktop entry ensure', () => {
  it('repairs a stale canonical entry so it launches the running AppImage', async () => {
    const home = await tempHome();
    const apps = path.join(home, 'applications');
    await fs.mkdir(apps, { recursive: true });
    const appImage = path.join(home, 'muify_Installed_AppImage');
    await fs.writeFile(appImage, 'appimage', { mode: 0o755 });
    await fs.writeFile(
      path.join(apps, 'com.muify.linux.desktop'),
      '[Desktop Entry]\nType=Application\nName=Muify\nExec="/home/reza/.local/bin/muify"\nIcon=muify\nStartupWMClass=com.muify.linux\n'
    );
    const changed = await ensureCanonicalDesktopEntry({ dataHome: home, appImagePath: appImage });
    expect(changed).toBe(true);
    const target = await fs.readFile(path.join(apps, 'com.muify.linux.desktop'), 'utf8');
    expect(target).toContain(`Exec="${appImage}" %U`);
    expect(target).toContain('Name=Muify\n');
    expect(target).toContain('StartupWMClass=com.muify.linux');
    expect(target).not.toContain('/home/reza/.local/bin/muify');
    expect(await ensureCanonicalDesktopEntry({ dataHome: home, appImagePath: appImage })).toBe(false);
  });

  it('creates the canonical entry and icon set for an AppImage install', async () => {
    const home = await tempHome();
    const appImage = path.join(home, 'Muify.AppImage');
    await fs.writeFile(appImage, 'appimage', { mode: 0o755 });
    const sourceIcons = path.join(home, 'resources-icons');
    await fs.mkdir(sourceIcons, { recursive: true });
    for (const size of [16, 32, 512]) {
      await fs.writeFile(path.join(sourceIcons, `muify-icon-${size}.png`), `icon-${size}`);
    }
    expect(await ensureCanonicalDesktopEntry({ dataHome: home, appImagePath: appImage, iconSourceDir: sourceIcons })).toBe(true);
    const target = await fs.readFile(path.join(home, 'applications', 'com.muify.linux.desktop'), 'utf8');
    expect(target).toContain(`Exec="${appImage}" %U`);
    expect(target).toContain('Icon=muify');
    expect(await fs.readFile(path.join(home, 'icons/hicolor/16x16/apps/muify.png'), 'utf8')).toBe('icon-16');
    expect(await fs.readFile(path.join(home, 'icons/hicolor/512x512/apps/muify.png'), 'utf8')).toBe('icon-512');
  });

  it('does nothing without an existing AppImage path', async () => {
    const home = await tempHome();
    const apps = path.join(home, 'applications');
    await fs.mkdir(apps, { recursive: true });
    const stale = '[Desktop Entry]\nName=Muify\nExec="/missing/muify"\n';
    await fs.writeFile(path.join(apps, 'com.muify.linux.desktop'), stale);
    expect(await ensureCanonicalDesktopEntry({ dataHome: home, appImagePath: null })).toBe(false);
    expect(await ensureCanonicalDesktopEntry({ dataHome: home, appImagePath: path.join(home, 'missing') })).toBe(false);
    expect(await fs.readFile(path.join(apps, 'com.muify.linux.desktop'), 'utf8')).toBe(stale);
  });
});
