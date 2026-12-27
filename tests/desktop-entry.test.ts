import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateLegacyDesktopEntry } from '../src/main/desktop-entry';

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
