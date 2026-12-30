#!/usr/bin/env node
'use strict';

const path = require('node:path');

function usage() {
  console.log(`Usage:
  npm run recovery:spotify -- --profile <profile-dir> --export <spotify-export-path> [--export ...]
  npm run recovery:spotify -- --profile <profile-dir> --export <spotify-export-path> --apply
  npm run recovery:spotify -- --profile <profile-dir> --restore [latest|<backup-file>] [--apply]

Options:
  --profile <dir>   Muify profile directory containing playlists.json and imports.json
  --export <path>   Original Spotify Account Data export (folder, .zip, or JSON file); repeatable
  --restore [ref]   Restore removed playlists from a recovery backup (default: latest)
  --apply           Perform the operation. Without --apply, only a dry-run preview is shown.
  --json            Print structured JSON instead of a text report.
  --help            Show this help.

Dry-run is the default and never modifies files. --apply creates a backup under
<profile>/spotify-recovery-backups before removing playlists, or restores missing
playlists from a backup without overwriting current playlists or Liked Songs.`);
}

function parseArgs(argv) {
  const args = { profileDir: null, exports: [], apply: false, restore: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--apply') args.apply = true;
    else if (arg === '--json') args.json = true;
    else if (arg === '--profile') {
      args.profileDir = argv[++i];
      if (!args.profileDir) throw new Error('--profile requires a directory path.');
    } else if (arg === '--export') {
      const value = argv[++i];
      if (!value) throw new Error('--export requires a path.');
      args.exports.push(value);
    } else if (arg === '--restore') {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.restore = next;
        i += 1;
      } else {
        args.restore = 'latest';
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function formatDate(ms) {
  return ms ? new Date(ms).toISOString() : 'unknown';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!args.profileDir) throw new Error('--profile <profile-dir> is required.');
  const recovery = require(path.join(__dirname, '..', 'dist', 'main', 'spotify-recovery.js'));

  if (args.restore !== null) {
    const options = { profileDir: args.profileDir, backupPath: args.restore };
    if (!args.apply) {
      const preview = await recovery.previewSpotifyPlaylistRestore(options);
      if (args.json) console.log(JSON.stringify(preview, null, 2));
      else {
        console.log('Spotify playlist restore preview (dry run)');
        console.log(`Profile: ${preview.profileDir}`);
        console.log(`Backup: ${preview.backupPath} (created ${formatDate(preview.backupCreatedAt)})`);
        console.log(`Would restore: ${preview.restoreCandidates.length} playlists`);
        for (const item of preview.restoreCandidates) {
          console.log(`  ${item.id}  ${item.name}  ${item.trackCount} tracks`);
        }
        console.log(`Already present: ${preview.alreadyPresent}`);
        console.log(`Playlists after restore: ${preview.totalPlaylistsAfter}`);
        console.log(`Liked Songs preserved: ${preview.likedTracks}`);
        console.log('No files were changed. Re-run with --apply to restore from this backup.');
      }
      return;
    }
    const result = await recovery.applySpotifyPlaylistRestore(options);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('Spotify playlist restore complete');
      console.log(`Profile: ${result.profileDir}`);
      console.log(`Backup: ${result.backupPath}`);
      console.log(`Restored: ${result.restoredCount} playlists`);
      console.log(`Already present: ${result.alreadyPresent}`);
      console.log(`Playlists now: ${result.totalPlaylistsAfter}`);
      console.log(`Liked Songs preserved: ${result.likedTracks}`);
    }
    return;
  }

  if (args.exports.length === 0) throw new Error('At least one --export path is required for cleanup.');
  const options = { profileDir: args.profileDir, exportPaths: args.exports };
  if (!args.apply) {
    const preview = await recovery.previewSpotifyPlaylistCleanup(options);
    if (args.json) console.log(JSON.stringify(preview, null, 2));
    else {
      console.log('Spotify playlist cleanup preview (dry run)');
      console.log(`Profile: ${preview.profileDir}`);
      console.log(`Export source(s): ${preview.exportLabels.join(', ')}`);
      console.log(`Verified Account Data import timestamps: ${preview.importTimestamps.map(formatDate).join(', ')}`);
      console.log(`Candidates to remove: ${preview.candidates.length}`);
      for (const item of preview.candidates) {
        console.log(`  ${item.id}  ${item.name}  ${item.trackCount} tracks`);
      }
      console.log(`Excluded as modified or unverified: ${preview.excluded.length}`);
      for (const item of preview.excluded) {
        console.log(`  ${item.id}  ${item.name}  ${item.trackCount} tracks  (${item.reasons.join(', ')})`);
      }
      console.log(`Missing expected playlists: ${preview.missingExpected}`);
      console.log(`Playlists before/after: ${preview.totalPlaylists} -> ${preview.remainingPlaylists}`);
      console.log(`Liked Songs preserved: ${preview.likedTracks}`);
      console.log(`Backup directory: ${preview.backupDir}`);
      console.log('No files were changed. Re-run with --apply to create a backup and remove these playlists.');
    }
    return;
  }

  const result = await recovery.applySpotifyPlaylistCleanup(options);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log('Spotify playlist cleanup complete');
    console.log(`Profile: ${result.profileDir}`);
    console.log(`Removed playlists: ${result.removedCount}`);
    console.log(`Removed playlist memberships: ${result.removedTrackMemberships}`);
    console.log(`Excluded as modified or unverified: ${result.excluded.length}`);
    console.log(`Playlists before/after: ${result.totalPlaylists} -> ${result.remainingPlaylists}`);
    console.log(`Liked Songs preserved: ${result.likedTracks}`);
    console.log(`Backup: ${result.backupPath}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
