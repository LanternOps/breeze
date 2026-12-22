import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// A backup legal hold set in a configuration policy covers every snapshot of
// the devices it applies to, existing and future. The Backup tab's hold copy
// says so in every shipped locale; keys that described a hold over future
// snapshots only are gone.
const dir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

const CURRENT_KEYS = [
  'legalHoldCoversExistingAndFutureSnapshots',
  'preventRetentionCleanupFromDeletingDeviceSnapshots',
  'legalHoldReasonPlaceholder',
];
const RETIRED_KEYS = [
  'theseSettingsStampFutureSnapshotsAtCreation',
  'preventRetentionCleanupFromDeletingFutureSnapshots',
  'reasonForPreservingFutureSnapshots',
];

function backupTab(locale: string): Record<string, unknown> {
  const json = JSON.parse(readFileSync(join(dir, locale, 'policies.json'), 'utf8'));
  return json.configurationPolicies.featureTabs.backupTab;
}

describe('backup legal hold copy', () => {
  it('ships in every locale folder', () => {
    expect(locales.length).toBeGreaterThanOrEqual(8);
  });

  it.each(locales)('%s describes the hold over existing and future snapshots', (locale) => {
    const tab = backupTab(locale);
    for (const key of CURRENT_KEYS) {
      expect(typeof tab[key], `${locale}: ${key}`).toBe('string');
      expect((tab[key] as string).trim().length, `${locale}: ${key}`).toBeGreaterThan(0);
    }
    for (const key of RETIRED_KEYS) expect(tab[key], `${locale}: ${key}`).toBeUndefined();
  });

  it('English toggle copy names existing and future snapshots', () => {
    const tab = backupTab('en');
    expect(tab.preventRetentionCleanupFromDeletingDeviceSnapshots).toMatch(/existing and future snapshots/);
  });
});
