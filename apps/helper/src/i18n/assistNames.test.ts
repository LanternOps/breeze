import { describe, expect, it } from 'vitest';

// #11718 (#13240 W03): every string a person reads says "Breeze Assist".
// The install identity (productName, install directory, MSI display name,
// process name) keeps "Breeze Helper"; installIdentityPin.test.ts pins it.
const assistLocales = import.meta.glob('../locales/*.json', { eager: true, import: 'default' }) as Record<
  string,
  Record<string, string>
>;
const sharedCommon = import.meta.glob('../../../../packages/shared/src/promptCatalog/catalog/common.json', {
  eager: true,
  import: 'default',
}) as Record<string, { messages: Record<string, Record<string, string>> }>;

describe('user-visible names read "Breeze Assist"', () => {
  it('covers the eight locale files', () => {
    expect(Object.keys(assistLocales)).toHaveLength(8);
  });

  it('no locale file contains the word Helper', () => {
    for (const [file, strings] of Object.entries(assistLocales)) {
      for (const [key, text] of Object.entries(strings)) {
        expect(/helper/i.test(text), `${file} ${key}: ${text}`).toBe(false);
      }
    }
  });

  it('no tray or notice string in the shared catalog contains the word Helper', () => {
    const [common] = Object.values(sharedCommon);
    expect(common).toBeDefined();
    for (const [key, byLocale] of Object.entries(common!.messages)) {
      for (const text of Object.values(byLocale)) expect(/helper/i.test(text), `${key}: ${text}`).toBe(false);
    }
  });
});
