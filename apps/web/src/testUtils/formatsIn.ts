import { onTestFinished } from 'vitest';
import { LOCALE_STORAGE_KEY, type LocalePreference } from '@/lib/appearance';

/** The person chose this language, for the rest of the test: numbers and dates follow it, the words stay as they are. */
export function formatsIn(locale: LocalePreference): void {
  window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  onTestFinished(() => window.localStorage.removeItem(LOCALE_STORAGE_KEY));
}
