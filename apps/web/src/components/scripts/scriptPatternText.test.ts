import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BASIC_SCRIPT_PATTERNS, STRICT_SCRIPT_PATTERNS } from '@breeze/shared';
import { i18n, loadLocale } from '@/lib/i18n';
import { scriptPatternExplanation, scriptPatternName } from './scriptPatternText';

const localesDir = resolve(__dirname, '../../locales');
const locales = readdirSync(localesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
type Texts = { name: Record<string, string>; explanation: Record<string, string> };
const textsOf = (locale: string): Texts => JSON.parse(readFileSync(resolve(localesDir, locale, 'scripts.json'), 'utf8')).scriptPatterns;

const ALL = [...BASIC_SCRIPT_PATTERNS, ...STRICT_SCRIPT_PATTERNS];

describe('the texts of the dangerous patterns', () => {
  it('there are eight languages', () => expect(locales).toHaveLength(8));

  it.each(locales)('%s has a name for every pattern and an explanation for every one that can be acknowledged', (locale) => {
    const texts = textsOf(locale);
    expect(Object.keys(texts.name).sort()).toEqual(ALL.map(({ id }) => id).sort());
    expect(Object.keys(texts.explanation).sort()).toEqual(STRICT_SCRIPT_PATTERNS.map(({ id }) => id).sort());
    expect([...Object.values(texts.name), ...Object.values(texts.explanation)].filter((text) => !text.trim())).toEqual([]);
  });

  it('English says what the scanner says, word for word', () => {
    const texts = textsOf('en');
    expect(ALL.filter(({ id, description }) => texts.name[id] !== description)).toEqual([]);
    expect(STRICT_SCRIPT_PATTERNS.filter(({ id, explanation }) => texts.explanation[id] !== explanation)).toEqual([]);
  });

  it.each(locales.filter((locale) => locale !== 'en'))('%s does not repeat the English', (locale) => {
    const en = textsOf('en');
    const texts = textsOf(locale);
    expect(Object.keys(en.name).filter((id) => texts.name[id] === en.name[id])).toEqual([]);
    expect(Object.keys(en.explanation).filter((id) => texts.explanation[id] === en.explanation[id])).toEqual([]);
  });

  // The two that download and run carry one description for bash and sh: the page cannot tell them apart.
  it.each(locales)('%s has one text for patterns that share a description', (locale) => {
    const { name, explanation } = textsOf(locale);
    for (const program of ['curl', 'wget']) {
      expect(name[`${program}_pipe_sh`]).toBe(name[`${program}_pipe_bash`]);
      expect(explanation[`${program}_pipe_sh`]).toBe(explanation[`${program}_pipe_bash`]);
    }
  });
});

describe('scriptPatternName and scriptPatternExplanation', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('word a known pattern in the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    const t = i18n.getFixedT('de-DE', 'scripts');
    expect(scriptPatternName(t, 'scheduled task creation')).toBe('Erstellen einer geplanten Aufgabe');
    expect(scriptPatternName(t, 'fork bomb pattern')).toBe('Muster einer Fork-Bombe');
    expect(scriptPatternExplanation(t, 'sudoers modification')).toBe('Bearbeitet die sudoers-Datei, die festlegt, wer auf dem Gerät als root handeln darf.');
  });

  it('keep the sentence of an older or newer server, and explain nothing', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    const t = i18n.getFixedT('de-DE', 'scripts');
    expect(scriptPatternName(t, 'a pattern of tomorrow')).toBe('a pattern of tomorrow');
    expect(scriptPatternName(t, 'constructor')).toBe('constructor');
    expect(scriptPatternExplanation(t, 'a pattern of tomorrow')).toBeUndefined();
    expect(scriptPatternExplanation(t, 'fork bomb pattern')).toBeUndefined();
  });
});
