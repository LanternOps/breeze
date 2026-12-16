import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deviceListQuerySchema, isDeviceListSortKey } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import {
  COMPLIANCE_STATUS_CONDITIONS,
  PATCH_COMPLIANCE_DEFAULT_COLUMNS,
  PATCH_COMPLIANCE_DEFAULT_SORT,
  adoptStatusLink,
  patchComplianceColumns,
  patchFilterFields,
  patchInclude,
} from './patchDeviceList';

const t = i18n.getFixedT('en', 'patches');

describe('patch device list contract with the API', () => {
  // The API names each field in `patchProjection.filterFields`; one the API does not know is a 400.
  const source = readFileSync(
    resolve(process.cwd(), '../api/src/services/deviceListQuery/projections/patch.ts'),
    'utf8',
  );
  const block = source.slice(source.indexOf('  filterFields: {'));
  const apiFields = [...block.slice(0, block.indexOf('\n  },')).matchAll(/^\s+'(patch\.\w+)':/gm)].map((m) => m[1]);

  it('offers exactly the filter fields the projection has', () => {
    expect(apiFields.length).toBeGreaterThan(0);
    expect(patchFilterFields(t).map((f) => f.key).sort()).toEqual([...apiFields].sort());
  });

  it('every column sorts by a key the list accepts, and every default column exists', () => {
    const columns = patchComplianceColumns(t);
    for (const col of columns) expect(isDeviceListSortKey(col.sortKey ?? ''), col.id).toBe(true);
    const ids = new Set(columns.map((col) => col.id));
    for (const id of PATCH_COMPLIANCE_DEFAULT_COLUMNS) {
      expect(ids.has(id) || ['hostname', 'os', 'lastSeen'].includes(id), id).toBe(true);
    }
  });

  it.each(Object.entries(COMPLIANCE_STATUS_CONDITIONS))('the %s filter with a ring is a valid list query', (_status, condition) => {
    const parsed = deviceListQuerySchema.safeParse({
      scope: {},
      class: 'agent',
      page: 1,
      pageSize: 50,
      sort: PATCH_COMPLIANCE_DEFAULT_SORT,
      include: patchInclude('6f9619ff-8b86-4d01-b42d-00cf4fc964ff'),
      filter: { operator: 'AND', conditions: [condition] },
    });
    expect(parsed.error?.issues ?? []).toEqual([]);
  });
});

describe('adoptStatusLink', () => {
  it('leaves a hash without a known status alone', () => {
    expect(adoptStatusLink('#compliance&devices.page=2')).toBeNull();
    expect(adoptStatusLink('#compliance&status=bogus')).toBeNull();
    expect(adoptStatusLink('')).toBeNull();
  });

  it('replaces the list filter, returns to page 1 and keeps the other keys', () => {
    const next = adoptStatusLink('#compliance&status=failed&devices.page=4&devices.size=100&devices.filters=old');
    expect(next).toMatch(/^#compliance&devices\.size=100&devices\.filters=[\w-]+$/);
    expect(next).not.toContain('filters=old');
  });
});
