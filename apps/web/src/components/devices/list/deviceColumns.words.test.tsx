/** Every column of the devices list has a word in every language (#14905). */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TFunction } from 'i18next';
import { expect, it, vi } from 'vitest';
import { DEVICE_LIST_COLUMN_IDS, DEVICE_LIST_COLUMN_LABELS } from '@breeze/shared';
import { buildDeviceColumns } from './deviceColumns';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const LOCALES_DIR = resolve(__dirname, '../../../locales');
const LOCALES = readdirSync(LOCALES_DIR).filter((name) => statSync(resolve(LOCALES_DIR, name)).isDirectory());
const words = (locale: string) => JSON.parse(readFileSync(resolve(LOCALES_DIR, locale, 'devices.json'), 'utf8')) as unknown;
/** The word a key leads to. */
const at = (tree: unknown, key: string) =>
  key.replace(/^devices:/, '').split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], tree);

// A translator that answers with the key it was asked for.
const keys = new Map(buildDeviceColumns({ t: ((key: string) => key) as unknown as TFunction }).map(({ id, label }) => [id, label]));

it('looks at all languages and all columns', () => {
  expect(LOCALES).toHaveLength(8);
  expect([...keys.keys()]).toEqual([...DEVICE_LIST_COLUMN_IDS]);
});

it('no column falls back to the English list', () => {
  expect(DEVICE_LIST_COLUMN_IDS.filter((id) => !keys.get(id)!.startsWith('devices:'))).toEqual([]);
});

it.each(LOCALES)('every column has its word in %s', (locale) => {
  const tree = words(locale);
  expect(DEVICE_LIST_COLUMN_IDS.filter((id) => {
    const word = at(tree, keys.get(id)!);
    return typeof word !== 'string' || word.trim() === '';
  })).toEqual([]);
});

it('the English words are those of the CSV and the docs', () => {
  const tree = words('en');
  const other = DEVICE_LIST_COLUMN_IDS.filter((id) => at(tree, keys.get(id)!) !== DEVICE_LIST_COLUMN_LABELS[id]);
  expect(other).toEqual([]);
});

it.each(LOCALES.filter((locale) => locale !== 'en'))('the reported columns are not English in %s (Tags is a word of other languages too)', (locale) => {
  const tree = words(locale);
  for (const id of ['lastUser', 'uptime', 'enrolled', 'desktopAccess', 'reliability'] as const) {
    expect(at(tree, keys.get(id)!), id).not.toBe(DEVICE_LIST_COLUMN_LABELS[id]);
  }
});
