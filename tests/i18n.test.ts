import { describe, expect, it } from 'vitest';
import { en, fa, hasTranslationKey, translate } from '../src/renderer/src/i18n/core';
import { localizeAccountError } from '../src/renderer/src/i18n/helpers';
import type { TFunction } from '../src/renderer/src/i18n/core';
import {
  DEFAULT_LANGUAGE,
  htmlLanguageAttributes,
  interpolate,
  languageDirection,
  normalizeLanguage
} from '../src/shared/i18n';

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((match) => match[1]).sort();
}

describe('renderer i18n dictionaries', () => {
  it('keeps Persian and English keys in exact parity', () => {
    const enKeys = Object.keys(en).sort();
    const faKeys = Object.keys(fa).sort();
    expect(faKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(300);
  });

  it('has non-empty values for every English and Persian key', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(en[key].trim().length, `en.${key}`).toBeGreaterThan(0);
      expect(fa[key].trim().length, `fa.${key}`).toBeGreaterThan(0);
    }
  });

  it('uses matching interpolation placeholders in both locales', () => {
    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect(placeholders(fa[key]), `placeholders for ${key}`).toEqual(placeholders(en[key]));
    }
  });

  it('translates representative UI strings into Persian and English', () => {
    expect(translate('fa', 'nav.home')).toBe('خانه');
    expect(translate('en', 'nav.home')).toBe('Home');
    expect(translate('fa', 'settings.title')).toBe('تنظیمات');
    expect(translate('en', 'settings.title')).toBe('Settings');
    expect(translate('fa', 'common.moreOptions')).not.toBe('More options');
    expect(hasTranslationKey('settings.language.fa')).toBe(true);
    expect(hasTranslationKey('does.not.exist')).toBe(false);
  });

  it('interpolates variables and falls back to the key for unknown entries', () => {
    expect(translate('en', 'common.moreOptionsFor', { name: 'Album' })).toBe('More options for Album');
    expect(translate('fa', 'common.moreOptionsFor', { name: 'آلبوم' })).toContain('آلبوم');
    expect(translate('fa', 'common.moreOptionsFor', { name: 'آلبوم' })).not.toContain('{name}');
    expect(translate('en', 'missing.key' as never)).toBe('missing.key');
  });
});

describe('account error code localization', () => {
  it('maps server auth error codes through the localized account messages', () => {
    const t: TFunction = (key, vars) => translate('fa', key, vars);
    const localized = localizeAccountError(t, {
      code: 'invalid_credentials',
      message: 'That username or password doesn’t match. Check them and try again.'
    });
    expect(localized).toContain('نام کاربری');
    expect(localized).not.toContain('That username');
    expect(localizeAccountError(t, { code: 'username_taken', message: '' })).toContain('نام کاربری');
    expect(localizeAccountError(t, { code: 'invalid_username', message: '' })).toContain('نام کاربری');

    const en: TFunction = (key, vars) => translate('en', key, vars);
    expect(localizeAccountError(en, { code: 'network', message: '' })).toBe(
      translate('en', 'account.error.network')
    );
    expect(localizeAccountError(en, { code: 'something_custom', message: 'Server said no.' })).toBe(
      'Server said no.'
    );
  });
});

describe('i18n primitives', () => {
  it('interpolates placeholders', () => {
    expect(interpolate('Hello {name}, you have {count} tracks', { name: 'Reza', count: 3 })).toBe(
      'Hello Reza, you have 3 tracks'
    );
    expect(interpolate('No vars {kept}', {})).toBe('No vars {kept}');
    expect(interpolate('Plain text')).toBe('Plain text');
  });

  it('maps languages to html lang/dir attributes', () => {
    expect(DEFAULT_LANGUAGE).toBe('fa');
    expect(htmlLanguageAttributes('fa')).toEqual({ lang: 'fa', dir: 'rtl' });
    expect(htmlLanguageAttributes('en')).toEqual({ lang: 'en', dir: 'ltr' });
    expect(languageDirection('fa')).toBe('rtl');
    expect(languageDirection('en')).toBe('ltr');
  });

  it('normalizes unknown language values to Persian', () => {
    expect(normalizeLanguage('fa')).toBe('fa');
    expect(normalizeLanguage('en')).toBe('en');
    expect(normalizeLanguage(undefined)).toBe('fa');
    expect(normalizeLanguage('de')).toBe('fa');
    expect(normalizeLanguage(null)).toBe('fa');
  });
});
