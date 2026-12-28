import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
const path = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../docs/src/content/docs/features/time-sync.mdx',
);
it('explains opt-in attachment, independent subjects, freshness and evidence limits', () => {
  const doc = readFileSync(path, 'utf8');
  for (const text of [
    '## Alerts',
    'time_source_problem',
    'time_sync_stale',
    'timezone_mismatch',
    'not attached by default',
    'accepted snapshots',
    'unknown does not resolve',
    '90 minutes',
    '## Evidence exports',
    '400',
    'UTC',
    'Observed synchronization reported by the Breeze agent; days without a report are listed as gaps.',
    'not an attestation',
    'current device population',
    'deleted with the device',
  ])
    expect(doc).toContain(text);
});

it.each(['en', 'de-DE', 'es-419', 'fr-CA', 'fr-FR', 'it-IT', 'pt-BR', 'tr-TR'])(
  'names the choice that puts removed devices into the files by its label (%s)',
  (locale) => {
    const strings = JSON.parse(readFileSync(resolve(__dirname, `../../../locales/${locale}/devices.json`), 'utf8'));
    expect(strings.timeFleet.evidence).toContain(strings.devicesPage.listOptions.showRemoved);
  },
);
it('says in the docs which removed devices the files hold, and that a removed PDC is missing', () => {
  const doc = readFileSync(resolve(__dirname, '../../../../../docs/src/content/docs/features/time-sync.mdx'), 'utf8').replace(/\s+/g, ' ');
  expect(doc).toContain('Removed devices are in the files only while **Show removed devices** is on');
  expect(doc).toContain('unenrolled, outside your access or removed');
});
