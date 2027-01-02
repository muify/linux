import { describe, expect, it } from 'vitest';
import {
  NOW_PLAYING_BASE_BOUNDS,
  NOW_PLAYING_DEFAULT_WIDTH,
  NOW_PLAYING_MAX_WIDTH,
  NOW_PLAYING_MIN_WIDTH,
  NOW_PLAYING_WIDTH_STORAGE_KEY,
  PANE_RESIZE_KEYBOARD_STEP,
  SIDEBAR_BASE_BOUNDS,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_WIDTH_STORAGE_KEY,
  clampPaneWidth,
  dragPaneWidth,
  isNowPlayingDocked,
  keyboardPaneWidth,
  loadPaneWidth,
  nowPlayingWidthBounds,
  parseStoredPaneWidth,
  resolvePaneLayout,
  savePaneWidth,
  sidebarWidthBounds
} from '../src/renderer/src/pane-resize';
import type { PaneWidthStorage } from '../src/renderer/src/pane-resize';

function memoryStorage(initial: Record<string, string> = {}): PaneWidthStorage & { values: Record<string, string> } {
  const values = { ...initial };
  return {
    values,
    getItem: (key) => (key in values ? values[key] : null),
    setItem: (key, value) => {
      values[key] = value;
    }
  };
}

describe('pane width bounds', () => {
  it('exposes sensible base ranges for both sidebars', () => {
    expect(SIDEBAR_DEFAULT_WIDTH).toBe(244);
    expect(SIDEBAR_BASE_BOUNDS).toEqual({ min: SIDEBAR_MIN_WIDTH, max: SIDEBAR_MAX_WIDTH });
    expect(NOW_PLAYING_DEFAULT_WIDTH).toBe(320);
    expect(NOW_PLAYING_BASE_BOUNDS).toEqual({ min: NOW_PLAYING_MIN_WIDTH, max: NOW_PLAYING_MAX_WIDTH });
  });

  it('keeps the original responsive breakpoint semantics', () => {
    expect(isNowPlayingDocked(1440, true)).toBe(true);
    expect(isNowPlayingDocked(1121, true)).toBe(true);
    expect(isNowPlayingDocked(1120, true)).toBe(false);
    expect(isNowPlayingDocked(1440, false)).toBe(false);
  });

  it('reserves main content and the docked Now Playing width for the library sidebar', () => {
    expect(sidebarWidthBounds(1440, false)).toEqual({ min: 200, max: 420 });
    expect(sidebarWidthBounds(1440, true, 320)).toEqual({ min: 200, max: 420 });
    expect(sidebarWidthBounds(1200, true, 404)).toEqual({ min: 200, max: 244 });
    expect(sidebarWidthBounds(1121, true, 260)).toEqual({ min: 200, max: 309 });
    expect(sidebarWidthBounds(1121, true, 320)).toEqual({ min: 200, max: 249 });
    // At 1120px and below Now Playing floats, so only the library sidebar consumes grid width.
    expect(sidebarWidthBounds(1120, true, 460)).toEqual({ min: 200, max: 420 });
    expect(sidebarWidthBounds(960, true, 460)).toEqual({ min: 200, max: 416 });
    expect(sidebarWidthBounds(Number.NaN, false)).toEqual({ min: 200, max: 420 });
  });

  it('constrains Now Playing width against the library sidebar and main content', () => {
    expect(nowPlayingWidthBounds(1440, true, 244)).toEqual({ min: 260, max: 460 });
    expect(nowPlayingWidthBounds(1200, true, 244)).toEqual({ min: 260, max: 404 });
    expect(nowPlayingWidthBounds(1200, true, 388)).toEqual({ min: 260, max: 260 });
    expect(nowPlayingWidthBounds(1121, true, 244)).toEqual({ min: 260, max: 325 });
    expect(nowPlayingWidthBounds(1120, true, 244)).toEqual({ min: 260, max: 460 });
  });
});

describe('coordinated pane layout', () => {
  it('keeps both preferred widths when they fit with a usable main panel', () => {
    expect(resolvePaneLayout(1440, true, 380, 420)).toMatchObject({
      sidebarWidth: 380,
      nowPlayingWidth: 420,
      nowPlayingDocked: true
    });
    expect(resolvePaneLayout(1440, true, 420, 460)).toMatchObject({
      sidebarWidth: 420,
      nowPlayingWidth: 460
    });
  });

  it('shrinks Now Playing first on tight windows without overwriting preferences', () => {
    const layout = resolvePaneLayout(1200, true, 244, 460);
    expect(layout.sidebarWidth).toBe(244);
    expect(layout.nowPlayingWidth).toBe(404);
    expect(layout.sidebarBounds).toEqual({ min: 200, max: 244 });
    expect(layout.nowPlayingBounds).toEqual({ min: 260, max: 404 });
    // Preferred values are inputs; the resolver never stores the effective clamp.
    expect(resolvePaneLayout(1440, true, 244, 460).nowPlayingWidth).toBe(460);
  });

  it('shrinks the library only when Now Playing is already at its minimum', () => {
    const layout = resolvePaneLayout(1121, true, 400, 400);
    expect(layout.sidebarWidth).toBe(309);
    expect(layout.nowPlayingWidth).toBe(260);
    expect(layout.sidebarBounds).toEqual({ min: 200, max: 309 });
    expect(layout.nowPlayingBounds).toEqual({ min: 260, max: 260 });
    // Main panel always retains 520px in the docked layout.
    expect(1121 - 16 - 16 - layout.sidebarWidth - layout.nowPlayingWidth).toBe(520);
  });

  it('clamps both panes to their combined budget at maximum widths', () => {
    const layout = resolvePaneLayout(1200, true, 999, 999);
    expect(layout.sidebarWidth).toBe(388);
    expect(layout.nowPlayingWidth).toBe(260);
    expect(layout.sidebarWidth + layout.nowPlayingWidth).toBe(1200 - 16 - 16 - 520);
  });

  it('ignores Now Playing width while closed or floating, preserving both preferences', () => {
    const closed = resolvePaneLayout(960, false, 420, 460);
    expect(closed.sidebarWidth).toBe(416);
    expect(closed.nowPlayingWidth).toBe(460);
    expect(closed.nowPlayingDocked).toBe(false);
    expect(closed.sidebarBounds).toEqual({ min: 200, max: 416 });

    const overlay = resolvePaneLayout(960, true, 420, 460);
    expect(overlay.sidebarWidth).toBe(416);
    expect(overlay.nowPlayingWidth).toBe(460);
    expect(overlay.nowPlayingDocked).toBe(false);
    // Widening back restores the preferred widths without losing either value.
    expect(resolvePaneLayout(1440, true, 420, 460)).toMatchObject({
      sidebarWidth: 420,
      nowPlayingWidth: 460
    });
  });
});

describe('pane width clamping and persistence', () => {
  it('clamps and rounds widths with an explicit fallback', () => {
    expect(clampPaneWidth(320, NOW_PLAYING_BASE_BOUNDS, 320)).toBe(320);
    expect(clampPaneWidth(10, NOW_PLAYING_BASE_BOUNDS, 320)).toBe(260);
    expect(clampPaneWidth(999, NOW_PLAYING_BASE_BOUNDS, 320)).toBe(460);
    expect(clampPaneWidth(320.6, NOW_PLAYING_BASE_BOUNDS, 320)).toBe(321);
    expect(clampPaneWidth(Number.NaN, SIDEBAR_BASE_BOUNDS, 244)).toBe(244);
  });

  it('parses valid persisted widths and rejects malformed values', () => {
    expect(parseStoredPaneWidth('412')).toBe(412);
    expect(parseStoredPaneWidth(' 320.4 ')).toBe(320);
    expect(parseStoredPaneWidth(null)).toBeNull();
    expect(parseStoredPaneWidth('')).toBeNull();
    expect(parseStoredPaneWidth('wide')).toBeNull();
    expect(parseStoredPaneWidth('-1')).toBeNull();
    expect(parseStoredPaneWidth('0')).toBeNull();
    expect(parseStoredPaneWidth('Infinity')).toBeNull();
  });

  it('persists the two sidebars independently', () => {
    const storage = memoryStorage();
    savePaneWidth(storage, SIDEBAR_WIDTH_STORAGE_KEY, 332.4);
    savePaneWidth(storage, NOW_PLAYING_WIDTH_STORAGE_KEY, 408.6);
    expect(storage.values[SIDEBAR_WIDTH_STORAGE_KEY]).toBe('332');
    expect(storage.values[NOW_PLAYING_WIDTH_STORAGE_KEY]).toBe('409');
    expect(loadPaneWidth(storage, SIDEBAR_WIDTH_STORAGE_KEY, SIDEBAR_DEFAULT_WIDTH, SIDEBAR_BASE_BOUNDS)).toBe(332);
    expect(
      loadPaneWidth(
        storage,
        NOW_PLAYING_WIDTH_STORAGE_KEY,
        NOW_PLAYING_DEFAULT_WIDTH,
        NOW_PLAYING_BASE_BOUNDS
      )
    ).toBe(409);
  });

  it('preserves a stored preference across small viewport clamping', () => {
    const storage = memoryStorage({ [NOW_PLAYING_WIDTH_STORAGE_KEY]: '440', [SIDEBAR_WIDTH_STORAGE_KEY]: '400' });
    const loadedSidebar = loadPaneWidth(
      storage,
      SIDEBAR_WIDTH_STORAGE_KEY,
      SIDEBAR_DEFAULT_WIDTH,
      SIDEBAR_BASE_BOUNDS
    );
    const loadedNow = loadPaneWidth(
      storage,
      NOW_PLAYING_WIDTH_STORAGE_KEY,
      NOW_PLAYING_DEFAULT_WIDTH,
      NOW_PLAYING_BASE_BOUNDS
    );
    expect(loadedSidebar).toBe(400);
    expect(loadedNow).toBe(440);
    expect(resolvePaneLayout(1121, true, loadedSidebar, loadedNow)).toMatchObject({
      sidebarWidth: 309,
      nowPlayingWidth: 260
    });
    expect(resolvePaneLayout(1440, true, loadedSidebar, loadedNow)).toMatchObject({
      sidebarWidth: 400,
      nowPlayingWidth: 440
    });
  });

  it('falls back safely when storage is unavailable or corrupted', () => {
    expect(loadPaneWidth(null, SIDEBAR_WIDTH_STORAGE_KEY, 244, SIDEBAR_BASE_BOUNDS)).toBe(244);
    expect(loadPaneWidth(null, NOW_PLAYING_WIDTH_STORAGE_KEY, 320, NOW_PLAYING_BASE_BOUNDS)).toBe(320);
    const broken: PaneWidthStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      }
    };
    expect(loadPaneWidth(broken, SIDEBAR_WIDTH_STORAGE_KEY, 244, SIDEBAR_BASE_BOUNDS)).toBe(244);
    expect(loadPaneWidth(broken, NOW_PLAYING_WIDTH_STORAGE_KEY, 320, NOW_PLAYING_BASE_BOUNDS)).toBe(320);
    expect(() => savePaneWidth(broken, NOW_PLAYING_WIDTH_STORAGE_KEY, 400)).not.toThrow();
    const corrupted = memoryStorage({ [NOW_PLAYING_WIDTH_STORAGE_KEY]: 'bad' });
    expect(
      loadPaneWidth(
        corrupted,
        NOW_PLAYING_WIDTH_STORAGE_KEY,
        NOW_PLAYING_DEFAULT_WIDTH,
        NOW_PLAYING_BASE_BOUNDS
      )
    ).toBe(320);
  });
});

describe('pane resize interaction math', () => {
  const sidebarBounds = { min: 200, max: 420 };
  const nowBounds = { min: 260, max: 460 };

  it('maps horizontal drags for the library sidebar edge in LTR and RTL', () => {
    expect(dragPaneWidth(244, 40, false, 'inline-end', sidebarBounds)).toBe(284);
    expect(dragPaneWidth(244, 40, true, 'inline-end', sidebarBounds)).toBe(204);
    expect(dragPaneWidth(244, -40, false, 'inline-end', sidebarBounds)).toBe(204);
    expect(dragPaneWidth(244, -40, true, 'inline-end', sidebarBounds)).toBe(284);
    expect(dragPaneWidth(244, 400, false, 'inline-end', sidebarBounds)).toBe(420);
    expect(dragPaneWidth(244, 400, true, 'inline-end', sidebarBounds)).toBe(200);
  });

  it('maps horizontal drags for the Now Playing inner edge in LTR and RTL', () => {
    expect(dragPaneWidth(320, -40, false, 'inline-start', nowBounds)).toBe(360);
    expect(dragPaneWidth(320, 40, false, 'inline-start', nowBounds)).toBe(280);
    expect(dragPaneWidth(320, 40, true, 'inline-start', nowBounds)).toBe(360);
    expect(dragPaneWidth(320, -40, true, 'inline-start', nowBounds)).toBe(280);
    expect(dragPaneWidth(320, -400, false, 'inline-start', nowBounds)).toBe(460);
    expect(dragPaneWidth(320, 400, false, 'inline-start', nowBounds)).toBe(260);
  });

  it('supports edge-aware keyboard resizing plus Home and End', () => {
    expect(keyboardPaneWidth(244, 'ArrowRight', false, 'inline-end', sidebarBounds)).toBe(
      244 + PANE_RESIZE_KEYBOARD_STEP
    );
    expect(keyboardPaneWidth(244, 'ArrowLeft', false, 'inline-end', sidebarBounds)).toBe(
      244 - PANE_RESIZE_KEYBOARD_STEP
    );
    expect(keyboardPaneWidth(244, 'ArrowRight', true, 'inline-end', sidebarBounds)).toBe(
      244 - PANE_RESIZE_KEYBOARD_STEP
    );
    expect(keyboardPaneWidth(320, 'ArrowLeft', false, 'inline-start', nowBounds)).toBe(
      320 + PANE_RESIZE_KEYBOARD_STEP
    );
    expect(keyboardPaneWidth(320, 'ArrowRight', false, 'inline-start', nowBounds)).toBe(
      320 - PANE_RESIZE_KEYBOARD_STEP
    );
    expect(keyboardPaneWidth(320, 'ArrowRight', true, 'inline-start', nowBounds)).toBe(
      320 + PANE_RESIZE_KEYBOARD_STEP
    );
    expect(keyboardPaneWidth(320, 'Home', false, 'inline-start', nowBounds)).toBe(260);
    expect(keyboardPaneWidth(320, 'End', true, 'inline-start', nowBounds)).toBe(460);
    expect(keyboardPaneWidth(320, 'Enter', false, 'inline-start', nowBounds)).toBeNull();
  });

  it('clamps keyboard stepping at the boundaries', () => {
    expect(keyboardPaneWidth(414, 'ArrowRight', false, 'inline-end', sidebarBounds)).toBe(420);
    expect(keyboardPaneWidth(204, 'ArrowLeft', false, 'inline-end', sidebarBounds)).toBe(200);
    expect(keyboardPaneWidth(444, 'ArrowLeft', false, 'inline-start', nowBounds)).toBe(460);
    expect(keyboardPaneWidth(276, 'ArrowRight', false, 'inline-start', nowBounds)).toBe(260);
  });
});
