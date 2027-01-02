/**
 * Pure sizing rules for the resizable library sidebar and Now Playing panel.
 * Kept free of DOM APIs so bounds, coordination, clamping, persistence and
 * RTL/edge-aware drag and keyboard math can be unit tested directly.
 */

export const SIDEBAR_WIDTH_STORAGE_KEY = 'muify.sidebarWidth';
export const NOW_PLAYING_WIDTH_STORAGE_KEY = 'muify.nowPlayingWidth';
export const SIDEBAR_DEFAULT_WIDTH = 244;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 420;
export const NOW_PLAYING_DEFAULT_WIDTH = 320;
export const NOW_PLAYING_MIN_WIDTH = 260;
export const NOW_PLAYING_MAX_WIDTH = 460;
export const PANE_RESIZE_KEYBOARD_STEP = 16;

// Mirrors the measured shell geometry: .app-body has 8px inline padding on
// each side and 8px gaps between columns; above 1120px Now Playing is docked
// as a grid column instead of floating over the main panel.
const APP_HORIZONTAL_PADDING = 16;
const APP_BODY_GAP = 8;
const MAIN_PANEL_MIN_WIDTH = 520;
const NOW_PLAYING_DOCKED_BREAKPOINT = 1120;
const FALLBACK_VIEWPORT_WIDTH = 1440;

export type PaneResizeEdge = 'inline-start' | 'inline-end';

export interface PaneWidthBounds {
  min: number;
  max: number;
}

export interface PaneWidthStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const SIDEBAR_BASE_BOUNDS: PaneWidthBounds = {
  min: SIDEBAR_MIN_WIDTH,
  max: SIDEBAR_MAX_WIDTH
};

export const NOW_PLAYING_BASE_BOUNDS: PaneWidthBounds = {
  min: NOW_PLAYING_MIN_WIDTH,
  max: NOW_PLAYING_MAX_WIDTH
};

export interface PaneLayout {
  sidebarWidth: number;
  nowPlayingWidth: number;
  sidebarBounds: PaneWidthBounds;
  nowPlayingBounds: PaneWidthBounds;
  nowPlayingDocked: boolean;
}

function normalizeViewport(viewportWidth: number): number {
  return Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : FALLBACK_VIEWPORT_WIDTH;
}

function normalizeWidth(width: number, fallback: number): number {
  return Number.isFinite(width) ? Math.round(width) : fallback;
}

export function isNowPlayingDocked(viewportWidth: number, nowPlayingOpen: boolean): boolean {
  return nowPlayingOpen && normalizeViewport(viewportWidth) > NOW_PLAYING_DOCKED_BREAKPOINT;
}

export function clampPaneWidth(width: number, bounds: PaneWidthBounds, fallback: number): number {
  const min = Math.min(bounds.min, bounds.max);
  const max = Math.max(bounds.min, bounds.max);
  const value = normalizeWidth(width, fallback);
  return Math.min(max, Math.max(min, value));
}

export function parseStoredPaneWidth(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed);
}

export function loadPaneWidth(
  storage: PaneWidthStorage | null,
  key: string,
  fallback: number,
  bounds: PaneWidthBounds
): number {
  try {
    const stored = parseStoredPaneWidth(storage?.getItem(key) ?? null);
    return clampPaneWidth(stored ?? fallback, bounds, fallback);
  } catch {
    return clampPaneWidth(fallback, bounds, fallback);
  }
}

export function savePaneWidth(storage: PaneWidthStorage | null, key: string, width: number): void {
  if (!Number.isFinite(width) || width <= 0) return;
  try {
    storage?.setItem(key, String(Math.round(width)));
  } catch {
    // Persistence is best-effort; resizing still works for this session.
  }
}

export function sidebarWidthBounds(
  viewportWidth: number,
  nowPlayingOpen: boolean,
  nowPlayingWidth = NOW_PLAYING_DEFAULT_WIDTH
): PaneWidthBounds {
  const viewport = normalizeViewport(viewportWidth);
  const docked = isNowPlayingDocked(viewport, nowPlayingOpen);
  const consumedByNowPlaying = docked
    ? Math.max(NOW_PLAYING_MIN_WIDTH, normalizeWidth(nowPlayingWidth, NOW_PLAYING_DEFAULT_WIDTH))
    : 0;
  const reserved =
    APP_HORIZONTAL_PADDING +
    MAIN_PANEL_MIN_WIDTH +
    APP_BODY_GAP * (docked ? 2 : 1) +
    consumedByNowPlaying;
  const availableMax = Math.floor(viewport - reserved);
  const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, availableMax));
  return { min: SIDEBAR_MIN_WIDTH, max };
}

export function nowPlayingWidthBounds(
  viewportWidth: number,
  nowPlayingOpen: boolean,
  sidebarWidth = SIDEBAR_DEFAULT_WIDTH
): PaneWidthBounds {
  const viewport = normalizeViewport(viewportWidth);
  if (!isNowPlayingDocked(viewport, nowPlayingOpen)) {
    return { ...NOW_PLAYING_BASE_BOUNDS };
  }
  const reserved =
    APP_HORIZONTAL_PADDING +
    MAIN_PANEL_MIN_WIDTH +
    APP_BODY_GAP * 2 +
    Math.max(SIDEBAR_MIN_WIDTH, normalizeWidth(sidebarWidth, SIDEBAR_DEFAULT_WIDTH));
  const availableMax = Math.floor(viewport - reserved);
  const max = Math.max(NOW_PLAYING_MIN_WIDTH, Math.min(NOW_PLAYING_MAX_WIDTH, availableMax));
  return { min: NOW_PLAYING_MIN_WIDTH, max };
}

export function resolvePaneLayout(
  viewportWidth: number,
  nowPlayingOpen: boolean,
  preferredSidebarWidth: number,
  preferredNowPlayingWidth: number
): PaneLayout {
  const viewport = normalizeViewport(viewportWidth);
  const docked = isNowPlayingDocked(viewport, nowPlayingOpen);
  let sidebarWidth = clampPaneWidth(preferredSidebarWidth, SIDEBAR_BASE_BOUNDS, SIDEBAR_DEFAULT_WIDTH);
  let nowPlayingWidth = clampPaneWidth(preferredNowPlayingWidth, NOW_PLAYING_BASE_BOUNDS, NOW_PLAYING_DEFAULT_WIDTH);

  if (docked) {
    const paneBudget = Math.max(
      SIDEBAR_MIN_WIDTH + NOW_PLAYING_MIN_WIDTH,
      viewport - APP_HORIZONTAL_PADDING - APP_BODY_GAP * 2 - MAIN_PANEL_MIN_WIDTH
    );
    if (sidebarWidth + nowPlayingWidth > paneBudget) {
      // Keep Now Playing at its minimum when possible, then give the remaining
      // budget to the library sidebar; preferred values are preserved by callers.
      nowPlayingWidth = Math.max(NOW_PLAYING_MIN_WIDTH, paneBudget - sidebarWidth);
      if (sidebarWidth + nowPlayingWidth > paneBudget) {
        sidebarWidth = Math.max(SIDEBAR_MIN_WIDTH, paneBudget - nowPlayingWidth);
        nowPlayingWidth = Math.max(
          NOW_PLAYING_MIN_WIDTH,
          Math.min(NOW_PLAYING_MAX_WIDTH, paneBudget - sidebarWidth)
        );
      }
    }
  } else {
    sidebarWidth = clampPaneWidth(
      sidebarWidth,
      sidebarWidthBounds(viewport, false),
      SIDEBAR_DEFAULT_WIDTH
    );
  }

  return {
    sidebarWidth,
    nowPlayingWidth,
    sidebarBounds: sidebarWidthBounds(viewport, nowPlayingOpen, nowPlayingWidth),
    nowPlayingBounds: docked ? nowPlayingWidthBounds(viewport, true, sidebarWidth) : { ...NOW_PLAYING_BASE_BOUNDS },
    nowPlayingDocked: docked
  };
}

function growsWithPositiveDelta(rtl: boolean, edge: PaneResizeEdge): boolean {
  return edge === 'inline-end' ? !rtl : rtl;
}

export function dragPaneWidth(
  startWidth: number,
  deltaX: number,
  rtl: boolean,
  edge: PaneResizeEdge,
  bounds: PaneWidthBounds
): number {
  const delta = growsWithPositiveDelta(rtl, edge) ? deltaX : -deltaX;
  return clampPaneWidth(startWidth + delta, bounds, startWidth);
}

export function keyboardPaneWidth(
  currentWidth: number,
  key: string,
  rtl: boolean,
  edge: PaneResizeEdge,
  bounds: PaneWidthBounds
): number | null {
  if (key === 'Home') return clampPaneWidth(bounds.min, bounds, bounds.min);
  if (key === 'End') return clampPaneWidth(bounds.max, bounds, bounds.max);
  const growsOnArrowRight = growsWithPositiveDelta(rtl, edge);
  let direction = 0;
  if (key === 'ArrowRight') direction = growsOnArrowRight ? 1 : -1;
  else if (key === 'ArrowLeft') direction = growsOnArrowRight ? -1 : 1;
  else return null;
  return clampPaneWidth(
    currentWidth + direction * PANE_RESIZE_KEYBOARD_STEP,
    bounds,
    currentWidth
  );
}
