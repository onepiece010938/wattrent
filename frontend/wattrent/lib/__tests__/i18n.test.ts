import AsyncStorage from '@react-native-async-storage/async-storage';
import { getLocales } from 'expo-localization';

import en from '../../locales/en.json';
import zhTW from '../../locales/zh-TW.json';
import i18n, { changeLanguage, getCurrentLanguage, initI18n } from '../i18n';

jest.mock('expo-localization', () => ({
  getLocales: jest.fn(() => [{ languageTag: 'en-US' }]),
}));

function flatten(resource: Record<string, unknown>, prefix = '', output: Record<string, string> = {}) {
  for (const [key, value] of Object.entries(resource)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') output[fullKey] = value;
    else if (value && typeof value === 'object') flatten(value as Record<string, unknown>, fullKey, output);
  }
  return output;
}

function variables(text: string) {
  return [...text.matchAll(/{{\s*([^{}]+?)\s*}}/g)].map(match => match[1]).sort();
}

beforeEach(async () => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  const warn = console.warn.bind(console);
  jest.spyOn(console, 'warn').mockImplementation((...messages) => {
    if (!messages.map(String).join(' ').includes('i18next is already initialized')) warn(...messages);
  });
  jest.mocked(getLocales).mockReturnValue([{ languageTag: 'en-US' } as ReturnType<typeof getLocales>[number]]);
  await AsyncStorage.clear();
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('both languages have the same nonempty keys and interpolation variables', () => {
  const english = flatten(en);
  const chinese = flatten(zhTW);
  expect(Object.keys(english).sort()).toEqual(Object.keys(chinese).sort());
  for (const [key, text] of Object.entries(english)) {
    expect(text.trim()).not.toBe('');
    expect(chinese[key].trim()).not.toBe('');
    expect(variables(text)).toEqual(variables(chinese[key]));
    if (/^(capture|meterSafety|expenses|rentals)\./.test(key)) {
      expect(text).not.toMatch(/\p{Script=Han}/u);
    }
  }
});

test.each(['en', 'zh-TW'] as const)('%s renders every string without raw keys or unresolved values', async language => {
  await AsyncStorage.setItem('user_language', language);
  expect(await initI18n()).toBe(language);
  expect(getCurrentLanguage()).toBe(language);
  const resource = flatten(language === 'en' ? en : zhTW);
  for (const [key, text] of Object.entries(resource)) {
    const options = Object.fromEntries(variables(text).map(variable => [variable, '17']));
    const translated = String(i18n.t(key, options));
    expect(translated).not.toBe(key);
    expect(translated).not.toMatch(/{{[^{}]+}}/);
  }
  const warning = String(i18n.t('meterSafety.missingDigits', { previous: 39100 }));
  expect(warning).toContain('39100');
  expect(warning).not.toContain('meterSafety.');
  expect(String(i18n.t('capture.ocrSucceeded', { reading: 39210 }))).toContain('39210');
});

test.each([
  ['zh-HK', 'zh-TW'],
  ['zh-Hant-TW', 'zh-TW'],
  ['en-US', 'en'],
  ['fr-FR', 'en'],
] as const)('maps system locale %s to %s', async (systemLanguage, expected) => {
  jest.mocked(getLocales).mockReturnValue([{ languageTag: systemLanguage } as ReturnType<typeof getLocales>[number]]);
  expect(await initI18n()).toBe(expected);
});

test('language changes persist and override the system language after restart', async () => {
  await initI18n();
  await changeLanguage('zh-TW');
  expect(getCurrentLanguage()).toBe('zh-TW');
  expect(await AsyncStorage.getItem('user_language')).toBe('zh-TW');
  expect(await initI18n()).toBe('zh-TW');
  await changeLanguage('en');
  expect(getCurrentLanguage()).toBe('en');
  expect(await AsyncStorage.getItem('user_language')).toBe('en');
});