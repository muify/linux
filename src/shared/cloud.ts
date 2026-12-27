import { sanitizeCloudStats } from './cloud-merge';
import type { CloudStats } from './cloud-merge';
import type { Track } from './types';

/** Shared cloud archive state, status and validation helpers. */

export type { CloudStats };

export const DEFAULT_CLOUD_BASE_URL = 'https://muify.45-135-242-168.nip.io';

export interface CloudState {
  version: 1;
  enabled: boolean;
  baseUrl: string;
  /** Bearer token. Stored only in app-private cloud.json and never returned to the renderer. */
  token: string;
  useForDownloads: boolean;
  includeUnavailableTracks: boolean;
  lastSyncAt: number | null;
  lastSummary: string;
  lastError: string;
  stats: CloudStats | null;
}

export interface CloudSyncProgress {
  running: boolean;
  phase: string;
  message: string;
  artistsFetched: number;
  albumsFetched: number;
  tracksFetched: number;
  downloaded: number;
}

export interface CloudStatus {
  enabled: boolean;
  hasToken: boolean;
  baseUrl: string;
  useForDownloads: boolean;
  includeUnavailableTracks: boolean;
  lastSyncAt: number | null;
  lastSummary: string;
  lastError: string;
  stats: CloudStats | null;
  linkedTrackCount: number;
  syncing: boolean;
  progress: CloudSyncProgress;
}

export interface CloudSyncResult {
  summary: string;
  downloaded: number;
  failed: number;
  stats: CloudStats;
  tracksAdded?: number;
  tracksUpdated?: number;
  tracksRemoved?: number;
}

export interface CloudDownloadResult {
  track: Track;
  alreadyDownloaded: boolean;
}

export interface CloudRequestResult {
  requestId: string;
  kind: string;
  queued: number;
  alreadyQueued: number;
  alreadyAvailable: number;
  trackIds?: string[];
}

export function idleCloudProgress(): CloudSyncProgress {
  return { running: false, phase: '', message: '', artistsFetched: 0, albumsFetched: 0, tracksFetched: 0, downloaded: 0 };
}

export function defaultCloudState(): CloudState {
  return {
    version: 1,
    enabled: false,
    baseUrl: DEFAULT_CLOUD_BASE_URL,
    token: '',
    useForDownloads: false,
    includeUnavailableTracks: false,
    lastSyncAt: null,
    lastSummary: '',
    lastError: '',
    stats: null
  };
}

export function normalizeCloudBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  if (/\s/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (!url.hostname) return null;
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${pathname}`;
}

export function cleanCloudToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function optionString(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

export function sanitizeCloudState(raw: unknown): CloudState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  if (typeof value.enabled !== 'boolean' || typeof value.useForDownloads !== 'boolean') return null;
  const baseUrl = normalizeCloudBaseUrl(value.baseUrl);
  if (!baseUrl) return null;
  const token = typeof value.token === 'string' ? value.token : '';
  if (token.length > 0 && cleanCloudToken(token) === null) return null;
  const lastSyncAt =
    value.lastSyncAt === null || value.lastSyncAt === undefined
      ? null
      : typeof value.lastSyncAt === 'number' && Number.isFinite(value.lastSyncAt)
        ? value.lastSyncAt
        : null;
  return {
    version: 1,
    enabled: value.enabled,
    baseUrl,
    token,
    useForDownloads: value.useForDownloads,
    includeUnavailableTracks: value.includeUnavailableTracks === true,
    lastSyncAt,
    lastSummary: optionString(value.lastSummary, 500),
    lastError: optionString(value.lastError, 600),
    stats: sanitizeCloudStats(value.stats)
  };
}

export function cloudStatusFromState(state: CloudState, linkedTrackCount: number, syncing = false, progress = idleCloudProgress()): CloudStatus {
  return {
    enabled: state.enabled,
    hasToken: state.token.length > 0,
    baseUrl: state.baseUrl,
    useForDownloads: state.useForDownloads,
    includeUnavailableTracks: state.includeUnavailableTracks,
    lastSyncAt: state.lastSyncAt,
    lastSummary: state.lastSummary,
    lastError: state.lastError,
    stats: state.stats,
    linkedTrackCount,
    syncing,
    progress
  };
}
