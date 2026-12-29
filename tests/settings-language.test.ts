import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { JsonStore } from '../src/main/store';
import {
  applySettingsPatch,
  loadSettingsData,
  sanitizeSettingsForLoad,
  sanitizeSettingsPatch
} from '../src/main/validation';
import { DEFAULT_SETTINGS, defaultSettings } from '../src/shared/types';
import type { Settings } from '../src/shared/types';

const LEGACY_SETTINGS = {
  version: 1,
  autoCheckUpdates: false,
  lastUpdateCheckAt: 1234,
  downloadQuality: 'normal',
  includeRestrictedLicenses: true,
  autoEnrichOnImport: false,
  torrentsEnabled: true,
  losslessAudio: false,
  normalizeVolume: true,
  equalizerPreset: 'bass',
  playbackSpeed: 1.25,
  autoWatchFolders: false
};

describe('language setting', () => {
  it('defaults language to Persian', () => {
    expect(DEFAULT_SETTINGS.language).toBe('fa');
    expect(defaultSettings().language).toBe('fa');
    expect(defaultSettings()).not.toBe(DEFAULT_SETTINGS);
  });

  it('migrates settings.json files without language to Persian and keeps other values', () => {
    const loaded = sanitizeSettingsForLoad(LEGACY_SETTINGS)!;
    expect(loaded.language).toBe('fa');
    expect(loaded).toMatchObject({
      autoCheckUpdates: false,
      lastUpdateCheckAt: 1234,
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
    expect(loadSettingsData(LEGACY_SETTINGS).language).toBe('fa');
  });

  it('preserves an explicit English language and recovers from invalid values', () => {
    expect(sanitizeSettingsForLoad({ ...LEGACY_SETTINGS, language: 'en' })!.language).toBe('en');
    expect(sanitizeSettingsForLoad({ ...LEGACY_SETTINGS, language: 'fa' })!.language).toBe('fa');
    expect(sanitizeSettingsForLoad({ ...LEGACY_SETTINGS, language: 'de' })!.language).toBe('fa');
    expect(sanitizeSettingsForLoad({ ...LEGACY_SETTINGS, language: 42 })!.language).toBe('fa');
  });

  it('validates a language patch and rejects unsupported languages', () => {
    expect(sanitizeSettingsPatch({ language: 'en' })).toEqual({ language: 'en' });
    expect(sanitizeSettingsPatch({ language: 'fa', torrentsEnabled: true })).toEqual({
      language: 'fa',
      torrentsEnabled: true
    });
    expect(() => sanitizeSettingsPatch({ language: 'de' })).toThrow(/language/i);
    expect(() => sanitizeSettingsPatch({ language: null })).toThrow(/language/i);
    expect(() => sanitizeSettingsPatch({})).toThrow(/setting/i);
  });

  it('applies partial patches without clobbering language or other fields', () => {
    const current: Settings = { ...defaultSettings(), language: 'en' };
    const patched = applySettingsPatch(current, sanitizeSettingsPatch({ normalizeVolume: true }));
    expect(patched.language).toBe('en');
    expect(patched.normalizeVolume).toBe(true);
    // Every untouched field keeps its prior value.
    expect(patched).toMatchObject({
      version: 1,
      autoCheckUpdates: current.autoCheckUpdates,
      lastUpdateCheckAt: current.lastUpdateCheckAt,
      downloadQuality: current.downloadQuality,
      includeRestrictedLicenses: current.includeRestrictedLicenses,
      autoEnrichOnImport: current.autoEnrichOnImport,
      torrentsEnabled: current.torrentsEnabled,
      losslessAudio: current.losslessAudio,
      equalizerPreset: current.equalizerPreset,
      playbackSpeed: current.playbackSpeed,
      autoWatchFolders: current.autoWatchFolders
    });

    const switched = applySettingsPatch(patched, sanitizeSettingsPatch({ language: 'fa' }));
    expect(switched.language).toBe('fa');
    expect(switched.normalizeVolume).toBe(true);
    expect(switched.autoWatchFolders).toBe(current.autoWatchFolders);
  });

  it('round-trips language and other settings through save, reload and partial updates', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'muify-settings-'));
    const file = path.join(dir, 'settings.json');
    try {
      const store = new JsonStore<Settings>(file, defaultSettings, (raw) => sanitizeSettingsForLoad(raw));
      const initial = await store.load();
      expect(initial.language).toBe('fa');

      const saved = applySettingsPatch(
        initial,
        sanitizeSettingsPatch({
          language: 'en',
          downloadQuality: 'very_high',
          autoCheckUpdates: false,
          equalizerPreset: 'rock',
          playbackSpeed: 1.5
        })
      );
      await store.save(saved);

      // Simulate an app restart: fresh store reading the persisted settings.json.
      const reloaded = await new JsonStore<Settings>(file, defaultSettings, (raw) => sanitizeSettingsForLoad(raw)).load();
      expect(reloaded.language).toBe('en');
      expect(reloaded.downloadQuality).toBe('very_high');
      expect(reloaded.autoCheckUpdates).toBe(false);
      expect(reloaded.equalizerPreset).toBe('rock');
      expect(reloaded.playbackSpeed).toBe(1.5);

      // Partial updates keep language and all other settings intact.
      const updated = applySettingsPatch(reloaded, sanitizeSettingsPatch({ torrentsEnabled: true }));
      await store.save(updated);
      const afterUpdate = await new JsonStore<Settings>(file, defaultSettings, (raw) => sanitizeSettingsForLoad(raw)).load();
      expect(afterUpdate.language).toBe('en');
      expect(afterUpdate.downloadQuality).toBe('very_high');
      expect(afterUpdate.equalizerPreset).toBe('rock');
      expect(afterUpdate.torrentsEnabled).toBe(true);

      // Switching language back persists as fa along with existing settings.
      await store.save(applySettingsPatch(afterUpdate, sanitizeSettingsPatch({ language: 'fa' })));
      const afterSwitch = await new JsonStore<Settings>(file, defaultSettings, (raw) => sanitizeSettingsForLoad(raw)).load();
      expect(afterSwitch.language).toBe('fa');
      expect(afterSwitch.downloadQuality).toBe('very_high');
      expect(afterSwitch.torrentsEnabled).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
