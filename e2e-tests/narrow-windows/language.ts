/**
 * The language that the pages are opened in. `NARROW_WINDOWS_LANGUAGE=de-DE` asks for German, whose
 * words are up to 40 % longer; English is the default. German also has its words measured
 * (measureWords.ts) and two window sizes more.
 */
export type Language = 'en' | 'de-DE';

const asked = process.env.NARROW_WINDOWS_LANGUAGE || 'en';
if (asked !== 'en' && asked !== 'de-DE') throw new Error(`NARROW_WINDOWS_LANGUAGE is "${asked}", and only "en" and "de-DE" are known`);

export const LANGUAGE: Language = asked;
export const IN_GERMAN = LANGUAGE === 'de-DE';
