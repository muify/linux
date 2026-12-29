import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../src/shared/types';
import { sanitizeSettingsForLoad, sanitizeSettingsPatch } from '../src/main/validation';

describe('settings model', () => {
  it('exposes parity playback, source and enrichment defaults without a crossfade option', () => {
    const defaults = defaultSettings();
    expect(defaults).toMatchObject({
      version: 1,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null,
      downloadQuality: 'high',
      includeRestrictedLicenses: false,
      autoEnrichOnImport: true,
      torrentsEnabled: false,
      losslessAudio: true,
      normalizeVolume: false,
      equalizerPreset: 'flat',
      playbackSpeed: 1,
      autoWatchFolders: true
    });
    expect('crossfadeSeconds' in defaults).toBe(false);
  });

  it('loads legacy settings files with defaults for new fields and drops crossfade', () => {
    const loaded = sanitizeSettingsForLoad({
      version: 1,
      autoCheckUpdates: false,
      lastUpdateCheckAt: 50,
      crossfadeSeconds: 5
    })!;
    expect(loaded).toMatchObject({
      autoCheckUpdates: false,
      lastUpdateCheckAt: 50,
      downloadQuality: 'high',
      includeRestrictedLicenses: false,
      autoEnrichOnImport: true,
      torrentsEnabled: false,
      losslessAudio: true,
      normalizeVolume: false,
      equalizerPreset: 'flat',
      playbackSpeed: 1,
      autoWatchFolders: true
    });
    expect('crossfadeSeconds' in loaded).toBe(false);
    expect(sanitizeSettingsForLoad({ version: 2, autoCheckUpdates: true })).toBeNull();
    expect(sanitizeSettingsForLoad({ version: 1 })).toBeNull();
  });

  it('preserves an explicitly disabled lossless setting across reload', () => {
    const loaded = sanitizeSettingsForLoad({
      version: 1,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null,
      losslessAudio: false
    })!;
    expect(loaded.losslessAudio).toBe(false);
  });

  it('recovers gracefully from out-of-range stored values', () => {
    const loaded = sanitizeSettingsForLoad({
      version: 1,
      autoCheckUpdates: true,
      lastUpdateCheckAt: null,
      downloadQuality: 'ultra',
      crossfadeSeconds: 999,
      losslessAudio: 'yes',
      playbackSpeed: 0.1,
      equalizerPreset: 'unknown'
    })!;
    expect(loaded.downloadQuality).toBe('high');
    expect(loaded.losslessAudio).toBe(true);
    expect(loaded.playbackSpeed).toBe(0.5);
    expect(loaded.equalizerPreset).toBe('flat');
    expect('crossfadeSeconds' in loaded).toBe(false);
  });

  it('validates settings patches for every setting', () => {
    expect(sanitizeSettingsPatch({ autoCheckUpdates: true })).toEqual({ autoCheckUpdates: true });
    expect(
      sanitizeSettingsPatch({
        downloadQuality: 'normal',
        includeRestrictedLicenses: true,
        autoEnrichOnImport: false,
        torrentsEnabled: true,
        losslessAudio: false,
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
      losslessAudio: false,
      normalizeVolume: true,
      equalizerPreset: 'bass',
      playbackSpeed: 1.25,
      autoWatchFolders: false
    });
    expect(() => sanitizeSettingsPatch(null)).toThrow(/boolean/);
    expect(() => sanitizeSettingsPatch({})).toThrow(/setting/i);
    expect(() => sanitizeSettingsPatch({ crossfadeSeconds: 3 })).toThrow(/setting/i);
    expect(() => sanitizeSettingsPatch({ downloadQuality: 'ultra' })).toThrow(/quality/i);
    expect(() => sanitizeSettingsPatch({ torrentsEnabled: 'yes' })).toThrow(/boolean/i);
    expect(() => sanitizeSettingsPatch({ losslessAudio: 'no' })).toThrow(/boolean/i);
    expect(() => sanitizeSettingsPatch({ playbackSpeed: 3 })).toThrow(/speed/i);
    expect(() => sanitizeSettingsPatch({ equalizerPreset: 'mud' })).toThrow(/equalizer/i);
  });
});
