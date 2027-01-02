import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ANTIVIRUS_PROVIDERS } from '../components/security/antivirusProviders';

/**
 * The names of the device facts (columns, filter fields and values) that every
 * device list shows (#15690), in `factsSecurity.json` and `factsOnedrive.json`.
 * A field is named by the last part of its key: `securityStatus.provider` is
 * `columns.provider` and `fields.provider`. `columns` lists the fields that
 * have a column; every field has a name in the filter.
 */
/** The encryption methods the filter lists: an agent's four and the server's `none` (`unknown` is a common value). */
const ENCRYPTION_METHODS = ['bitlocker', 'filevault', 'luks', 'zfs', 'none'];
const COMMON_VALUES = ['on', 'off', 'yes', 'no', 'notReported', 'unknown', 'noneReported'];
const FACTS = {
  factsSecurity: {
    columns: [
      'provider', 'antivirusStatus', 'realTimeProtection', 'threatsDetected', 'firewallEnabled', 'encryptionStatus',
      'encryptionMethod', 'recoveryKeyEscrowed', 'passwordPolicyCompliant', 'localAccounts', 'adminAccounts',
    ],
    filterOnly: ['reported'],
    ownFieldName: [] as string[],
    values: [
      ...COMMON_VALUES,
      ...ANTIVIRUS_PROVIDERS.map((provider) => provider.id),
      'protected', 'unprotected',
      'encrypted', 'partial', 'unencrypted',
      ...ENCRYPTION_METHODS,
    ],
  },
  factsOnedrive: {
    columns: ['signedIn', 'filesOnDemandOn', 'kfmRedirected', 'mountedCount', 'entitledCount', 'driftCount', 'lastReportedAt'],
    filterOnly: ['reported', 'kfmProtected', 'kfmFolders'],
    // The column "Folder backup" shows "2 of 3"; the filter tests the number of folders redirected.
    ownFieldName: ['kfmRedirected'],
    values: COMMON_VALUES,
  },
};

type Labels = { family: string; columns: Record<string, string>; fields: Record<string, string>; values: Record<string, string> };

const here = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(here, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const read = (locale: string, namespace: string): Labels =>
  JSON.parse(readFileSync(join(here, locale, `${namespace}.json`), 'utf8'));
const sorted = (ids: readonly string[]) => [...new Set(ids)].sort();

describe.each(Object.entries(FACTS))('%s', (namespace, facts) => {
  it('finds all 8 locales', () => {
    expect(locales).toHaveLength(8);
  });

  it.each(locales)('%s: every fact has a column, field and value label', (locale) => {
    const labels = read(locale, namespace);
    expect(labels.family.trim()).not.toBe('');
    // Exactly these, so a label nobody shows does not stay behind either.
    expect(Object.keys(labels.columns).sort()).toEqual(sorted(facts.columns));
    expect(Object.keys(labels.fields).sort()).toEqual(sorted([...facts.columns, ...facts.filterOnly]));
    expect(Object.keys(labels.values).sort()).toEqual(sorted(facts.values));
    for (const block of [labels.columns, labels.fields, labels.values]) {
      for (const [key, value] of Object.entries(block)) expect(value.trim(), key).not.toBe('');
    }
  });

  it.each(locales)('%s: a filter has the name of its column', (locale) => {
    const { columns, fields } = read(locale, namespace);
    for (const field of facts.columns) {
      if (facts.ownFieldName.includes(field)) expect(fields[field], field).not.toBe(columns[field]);
      else expect(fields[field], field).toBe(columns[field]);
    }
  });

  it.each(locales)('%s: no two columns and no two filters share a name', (locale) => {
    const { columns, fields } = read(locale, namespace);
    for (const block of [columns, fields]) {
      const names = Object.values(block);
      expect(new Set(names).size, names.join(', ')).toBe(names.length);
    }
  });

  it.each(locales)('%s: the three answers read differently (§4.2)', (locale) => {
    const { notReported, unknown, noneReported } = read(locale, namespace).values;
    expect(new Set([notReported, unknown, noneReported]).size).toBe(3);
  });
});

it.each(locales)('%s: antivirus products keep the names the API gives them', (locale) => {
  const { values } = read(locale, 'factsSecurity');
  for (const { id, name } of ANTIVIRUS_PROVIDERS) {
    if (id !== 'other' && id !== 'unknown') expect(values[id], id).toBe(name);
  }
});

it.each(locales)('%s: an encryption method is named in the filter as the cells and the volumes name it', (locale) => {
  const { values } = read(locale, 'factsSecurity');
  const { securityEncryptionPage: cells } = JSON.parse(readFileSync(join(here, locale, 'security.json'), 'utf8')) as { securityEncryptionPage: Record<string, string> };
  for (const method of [...ENCRYPTION_METHODS, 'unknown']) expect(values[method], method).toBe(cells[method]);
  // Product names are the same in every language.
  expect([values.bitlocker, values.filevault, values.luks, values.zfs]).toEqual(['BitLocker', 'FileVault', 'LUKS', 'ZFS']);
});

it.each(locales)('%s: On, Off, Yes, No and the three answers read the same in both files', (locale) => {
  const [security, onedrive] = [read(locale, 'factsSecurity').values, read(locale, 'factsOnedrive').values];
  for (const key of COMMON_VALUES) expect(onedrive[key], key).toBe(security[key]);
});
