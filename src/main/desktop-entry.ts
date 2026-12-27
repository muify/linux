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


export interface EnsureDesktopEntryOptions {
  dataHome?: string;
  /** Path of the currently running AppImage; null/relative to dev or package installs. */
  appImagePath?: string | null;
  iconSource?: string;
  iconSourceDir?: string;
}

const ICON_SIZES = [16, 24, 32, 48, 64, 128, 192, 256, 512];

function quoteExecPath(value: string): string {
  return `"${value.replace(/(["`$\\])/g, '\\$1')}"`;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, constants.X_OK);
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function copyIconIfMissing(source: string, target: string): Promise<boolean> {
  if (await exists(target)) return false;
  if (!(await exists(source))) return false;
  try {
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await fs.copyFile(source, target);
    await fs.chmod(target, 0o644);
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep the canonical `com.muify.linux.desktop` launcher pointing at the running
 * AppImage. AppImageLauncher/in-app updates can move or rename the file (and old
 * installers may leave a dead Exec path), which otherwise makes clicking "Muify"
 * do nothing.
 */
export async function ensureCanonicalDesktopEntry(options: EnsureDesktopEntryOptions = {}): Promise<boolean> {
  const appImagePath = options.appImagePath ? path.resolve(options.appImagePath) : null;
  if (!appImagePath || !(await isExecutableFile(appImagePath))) return false;
  const dataHome = options.dataHome ?? defaultDataHome();
  const appDir = path.join(dataHome, 'applications');
  const targetFile = path.join(appDir, `${DESKTOP_ID}.desktop`);
  const entry = [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Muify',
    'GenericName=Music Player',
    'Comment=Play and organize your local music library',
    `Exec=${quoteExecPath(appImagePath)} %U`,
    'Icon=muify',
    'Terminal=false',
    'Categories=AudioVideo;Audio;Player;',
    'Keywords=music;player;audio;local;offline;playlist;library;',
    'StartupNotify=true',
    `StartupWMClass=${DESKTOP_ID}`,
    ''
  ].join('\n');

  let changed = false;
  let existing: string | null = null;
  try {
    existing = await fs.readFile(targetFile, 'utf8');
  } catch {
    existing = null;
  }
  if (existing !== entry) {
    try {
      await fs.mkdir(appDir, { recursive: true });
      await fs.writeFile(`${targetFile}.tmp`, entry, { mode: 0o644 });
      await fs.rename(`${targetFile}.tmp`, targetFile);
      changed = true;
    } catch {
      // Desktop integration is best-effort; never block startup.
    }
  }

  if (options.iconSourceDir) {
    for (const size of ICON_SIZES) {
      await copyIconIfMissing(
        path.join(options.iconSourceDir, `muify-icon-${size}.png`),
        path.join(dataHome, 'icons', 'hicolor', `${size}x${size}`, 'apps', 'muify.png')
      );
    }
    await copyIconIfMissing(
      path.join(options.iconSourceDir, 'muify-icon.svg'),
      path.join(dataHome, 'icons', 'hicolor', 'scalable', 'apps', 'muify.svg')
    );
  } else if (options.iconSource) {
    await copyIconIfMissing(options.iconSource, path.join(dataHome, 'icons', 'hicolor', '512x512', 'apps', 'muify.png'));
  }
  return changed;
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
