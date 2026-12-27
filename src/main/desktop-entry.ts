import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DESKTOP_ID = 'com.muify.linux';

export interface DesktopMigrationOptions {
  dataHome?: string;
  iconSource?: string;
}

function defaultDataHome(): string {
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function migrateLegacyDesktopEntry(options: DesktopMigrationOptions = {}): Promise<boolean> {
  const dataHome = options.dataHome ?? defaultDataHome();
  const appDir = path.join(dataHome, 'applications');
  const legacyFile = path.join(appDir, 'muify.desktop');
  const targetFile = path.join(appDir, `${DESKTOP_ID}.desktop`);

  let legacy: string;
  try {
    legacy = await fs.readFile(legacyFile, 'utf8');
  } catch {
    return false;
  }
  if (!/^Name=Muify$/m.test(legacy)) return false;
  const execMatch = legacy.match(/^Exec=(.+)$/m);
  const execLine = execMatch?.[1]?.trim();
  if (!execLine || !/muify/i.test(execLine)) return false;

  if (await exists(targetFile)) {
    await fs.unlink(legacyFile).catch(() => {});
    return true;
  }

  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Muify',
    'GenericName=Music Player',
    'Comment=Play and organize your local music library',
    `Exec=${execLine}`,
    'Icon=muify',
    'Terminal=false',
    'Categories=AudioVideo;Audio;Player;',
    'Keywords=music;player;audio;local;offline;playlist;library;',
    'StartupNotify=true',
    `StartupWMClass=${DESKTOP_ID}`,
    ''
  ].join('\n');

  const iconDir = path.join(dataHome, 'icons', 'hicolor', '512x512', 'apps');
  const iconFile = path.join(iconDir, 'muify.png');
  if (!(await exists(iconFile)) && options.iconSource && (await exists(options.iconSource))) {
    await fs.mkdir(iconDir, { recursive: true }).catch(() => {});
    await fs.copyFile(options.iconSource, iconFile).catch(() => {});
  }

  await fs.mkdir(appDir, { recursive: true });
  await fs.writeFile(`${targetFile}.tmp`, entry, { mode: 0o644 });
  await fs.rename(`${targetFile}.tmp`, targetFile);
  await fs.unlink(legacyFile).catch(() => {});
  return true;
}
