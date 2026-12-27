import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../src/shared/types';
import { sanitizeSettingsForLoad, sanitizeSettingsPatch } from '../src/main/validation';

describe('settings model', () => {
  it('exposes parity playback, source and enrichment defaults', () => {
    expect(defaultSettings()).toMatchObject({
      version: 1,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null,
      downloadQuality: 'high',
      includeRestrictedLicenses: false,
      autoEnrichOnImport: true,
      torrentsEnabled: false,
      crossfadeSeconds: 0,
      normalizeVolume: false,
      equalizerPreset: 'flat',
      playbackSpeed: 1,
      autoWatchFolders: true
    });
  });

  it('loads legacy settings files with defaults for new fields', () => {
    const loaded = sanitizeSettingsForLoad({ version: 1, autoCheckUpdates: false, lastUpdateCheckAt: 50 })!;
    expect(loaded).toMatchObject({
      autoCheckUpdates: false,
      lastUpdateCheckAt: 50,
      downloadQuality: 'high',
      includeRestrictedLicenses: false,
      autoEnrichOnImport: true,
      torrentsEnabled: false,
      crossfadeSeconds: 0,
      normalizeVolume: false,
      equalizerPreset: 'flat',
      playbackSpeed: 1,
      autoWatchFolders: true
    });
    expect(sanitizeSettingsForLoad({ version: 2, autoCheckUpdates: true })).toBeNull();
    expect(sanitizeSettingsForLoad({ version: 1 })).toBeNull();
  });

  it('recovers gracefully from out-of-range stored values', () => {
    const loaded = sanitizeSettingsForLoad({
      version: 1,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null,
      downloadQuality: 'ultra',
      crossfadeSeconds: 999,
      playbackSpeed: 0.1,
      equalizerPreset: 'unknown'
    })!;
    expect(loaded.downloadQuality).toBe('high');
    expect(loaded.crossfadeSeconds).toBe(12);
    expect(loaded.playbackSpeed).toBe(0.5);
    expect(loaded.equalizerPreset).toBe('flat');
  });

  it('validates settings patches for every setting', () => {
    expect(sanitizeSettingsPatch({ autoCheckUpdates: true })).toEqual({ autoCheckUpdates: true });
    expect(
      sanitizeSettingsPatch({
        downloadQuality: 'normal',
        includeRestrictedLicenses: true,
        autoEnrichOnImport: false,
        torrentsEnabled: true,
        crossfadeSeconds: 3.5,
        normalizeVolume: true,
        equalizerPreset: 'bass',
        playbackSpeed: 1.25,
        autoWatchFolders: false
      })
    ).toEqual({
      downloadQuality: 'normal',
      includeRestrictedLicenses: true,
      autoEnrichOnImport: false,
      torrentsEnabled: true,
      crossfadeSeconds: 3.5,
      normalizeVolume: true,
      equalizerPreset: 'bass',
      playbackSpeed: 1.25,
      autoWatchFolders: false
    });
    expect(() => sanitizeSettingsPatch(null)).toThrow(/boolean/);
    expect(() => sanitizeSettingsPatch({})).toThrow(/setting/i);
    expect(() => sanitizeSettingsPatch({ downloadQuality: 'ultra' })).toThrow(/quality/i);
    expect(() => sanitizeSettingsPatch({ torrentsEnabled: 'yes' })).toThrow(/boolean/i);
    expect(() => sanitizeSettingsPatch({ crossfadeSeconds: -1 })).toThrow(/crossfade/i);
    expect(() => sanitizeSettingsPatch({ crossfadeSeconds: 13 })).toThrow(/crossfade/i);
    expect(() => sanitizeSettingsPatch({ playbackSpeed: 3 })).toThrow(/speed/i);
    expect(() => sanitizeSettingsPatch({ equalizerPreset: 'mud' })).toThrow(/equalizer/i);
  });
});
