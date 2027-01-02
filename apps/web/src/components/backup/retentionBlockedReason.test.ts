import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { retentionBlockedMessageKey, showsRetentionBlockedReason } from './retentionBlockedReason';

const localesDir = join(__dirname, '..', '..', 'locales');
const locales = readdirSync(localesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

function lookup(json: Record<string, unknown>, key: string): unknown {
  return key.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), json);
}

describe('retention blocked reason copy', () => {
  it('gives each reason the API reports its own message, and a generic one to a reason this build does not know', () => {
    const keys = ['legal_hold', 'policy_legal_hold', 'immutable_until', 'last_restorable', 'last_complete'].map(retentionBlockedMessageKey);
    expect(new Set(keys).size).toBe(5);
    expect(retentionBlockedMessageKey('some_future_reason')).toBe('retentionBlocked.unknown');
    expect(retentionBlockedMessageKey('immutable_until')).not.toBe(retentionBlockedMessageKey('policy_legal_hold'));
  });

  it.each(locales)('%s has every message', (locale) => {
    const json = JSON.parse(readFileSync(join(localesDir, locale, 'backup.json'), 'utf8'));
    for (const reason of ['legal_hold', 'policy_legal_hold', 'immutable_until', 'last_restorable', 'last_complete', 'unknown']) {
      const value = lookup(json, retentionBlockedMessageKey(reason));
      expect(typeof value, `${locale}: ${reason}`).toBe('string');
      expect((value as string).length, `${locale}: ${reason}`).toBeGreaterThan(0);
    }
  });

  it.each([
    ['last_complete', undefined, true],
    ['last_complete', '2026-01-01T00:00:00.000Z', false],
    ['last_restorable', '2026-01-01T00:00:00.000Z', false],
    ['legal_hold', '2026-01-01T00:00:00.000Z', true],
    [null, undefined, false],
  ])('%s, protected by a backup in parts since %s: shown %s', (retentionBlockedReason, seedProtectedSince, shown) => {
    expect(showsRetentionBlockedReason({ retentionBlockedReason, seedProtectedSince })).toBe(shown);
  });
});
