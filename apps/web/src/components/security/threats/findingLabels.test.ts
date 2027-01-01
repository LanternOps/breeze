import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EDR_DETECTION_STATUSES, FINDING_ACTION_BLOCKS, FINDING_KINDS, FINDING_SEVERITIES, FINDING_STATES, FINDING_STATUS_TO_STATE } from '@breeze/shared';
import { EDR_PROVIDER_LABELS } from '@/lib/edrProviders';
import { THREAT_CATEGORIES } from './findingFilters';
import {
  FINDING_SOURCES, FINDING_STATUS_WORDS, findingBlockReason, findingCategoryLabel, findingSeverityLabel, findingSourceLabel, findingStateLabel, findingStatusLabel,
} from './findingLabels';

const LOCALES = resolve(__dirname, '../../../locales');
const locales = readdirSync(LOCALES, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

/** `t` of one language, from its own files: a text that is only in the English one is missing. */
function textsOf(locale: string) {
  const missing: string[] = [];
  const t = (key: string, options: Record<string, unknown> = {}): string => {
    const [ns, path] = key.split(':') as [string, string];
    const file = JSON.parse(readFileSync(join(LOCALES, locale, `${ns}.json`), 'utf8')) as unknown;
    const text = path.split('.').reduce<unknown>((at, k) => (at as Record<string, unknown> | undefined)?.[k], file);
    if (typeof text !== 'string' || text.trim() === '') {
      missing.push(key);
      return key;
    }
    return text.replace(/\{\{(\w+)\}\}/g, (_all, name: string) => String(options[name]));
  };
  return { t, missing };
}

describe('every state, severity and block reason has a text in all 8 languages', () => {
  it('there are 8', () => expect(locales).toHaveLength(8));

  it.each(locales)('%s', (locale) => {
    const { t, missing } = textsOf(locale);
    const texts = [
      ...FINDING_STATES.map((v) => findingStateLabel(v, t)),
      ...FINDING_SEVERITIES.map((v) => findingSeverityLabel(v, t)),
      ...FINDING_ACTION_BLOCKS.map((v) => findingBlockReason(v, 'sentinelone', t)),
      ...FINDING_STATUS_WORDS.map((v) => findingStatusLabel(v, t)),
      ...THREAT_CATEGORIES.map((v) => findingCategoryLabel(v, t)),
      ...['nested', 'twice', 'notHere', 'days', 'category', 'pinned'].map((v) => t(`threatFilters:refused.${v}`)),
      ...['noRoute', 'failed', 'search'].map((v) => t(`threatFilters:read.${v}`)),
    ];
    expect(missing).toEqual([]);
    expect(texts.every((text) => text.trim() !== '')).toBe(true);
    expect(findingBlockReason('disconnected', 'sentinelone', t)).toContain('SentinelOne');
  });
});

describe('the words of a finding', () => {
  const { t } = textsOf('en');

  it('the stored word allowed reads "Restored"', () => {
    expect(findingStatusLabel('allowed', t)).toBe('Restored');
  });

  it('no stored word that is known falls back to the word itself', () => {
    const { t: german } = textsOf('de-DE');
    expect(findingStatusLabel('detected', german)).toBe('Erkannt');
    expect(findingStatusLabel('failed', german)).toBe('Fehlgeschlagen');
    expect(findingStatusLabel('closed', german)).toBe('Geschlossen');
  });

  it('the filter offers every stored word that is known, those of open findings too', () => {
    // The map to a state leaves the words of 'open' out, so the lists the columns are written from are read here.
    const schema = readFileSync(resolve(__dirname, '../../../../../api/src/db/schema/security.ts'), 'utf8');
    const breeze = /threatStatusEnum = pgEnum\('threat_status', \[([^\]]*)\]/.exec(schema);
    expect(breeze).not.toBeNull();
    const stored = [
      ...[...breeze![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!),
      ...EDR_DETECTION_STATUSES,
      ...FINDING_KINDS.flatMap((kind) => Object.keys(FINDING_STATUS_TO_STATE[kind])),
    ];
    expect(stored.length).toBeGreaterThan(15);
    expect(stored.filter((word) => !FINDING_STATUS_WORDS.includes(word))).toEqual([]);
  });

  it('a word nobody knows is shown as it came', () => {
    expect(findingStatusLabel('auto_remediated', t)).toBe('Auto remediated');
    expect(findingCategoryLabel('Coin miner', t)).toBe('Coin miner');
    expect(findingSourceLabel('acme')).toBe('acme');
    expect(findingSourceLabel('constructor')).toBe('constructor');
  });

  it('the text for a server without the route is the one of the plan', () => {
    expect(t('threatFilters:read.noRoute')).toBe('This server does not have the combined threat list yet. Try again after the update.');
  });
});

describe('the sources', () => {
  // Read as source: importing the API module would drag in its layers.
  const api = readFileSync(resolve(__dirname, '../../../../../api/src/services/edrProviders/providerKeys.ts'), 'utf8');

  it('are Breeze, the two with tables of their own and every provider of the EDR framework', () => {
    const list = /EDR_PROVIDER_KEYS = \[([^\]]*)\]/.exec(api);
    expect(list).not.toBeNull();
    const providers = [...list![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    expect(providers.length).toBeGreaterThan(0);
    expect([...FINDING_SOURCES]).toEqual(['breeze', 'sentinelone', 'huntress', ...providers]);
  });

  it('have the names that the EDR pages use', () => {
    for (const [source, label] of Object.entries(EDR_PROVIDER_LABELS)) expect(findingSourceLabel(source)).toBe(label);
    expect(['breeze', 'sentinelone', 'huntress'].map(findingSourceLabel)).toEqual(['Breeze', 'SentinelOne', 'Huntress']);
  });
});
