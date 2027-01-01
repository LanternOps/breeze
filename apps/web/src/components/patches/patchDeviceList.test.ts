import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactElement } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { deviceListQuerySchema, isDeviceListSortKey, type FilterConditionGroup } from '@breeze/shared';
import { i18n } from '@/lib/i18n';
import type { DeviceRow } from '@/lib/deviceList/types';
import {
  COMPLIANCE_STATUS_CONDITIONS,
  PATCH_COMPLIANCE_DEFAULT_COLUMNS,
  PATCH_COMPLIANCE_DEFAULT_SORT,
  adoptStatusLink,
  missingPatchFilter,
  patchComplianceColumns,
  patchFilterFields,
  patchInclude,
} from './patchDeviceList';
import { PATCHES_TABS } from './patchesHash';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';

const t = i18n.getFixedT('en', 'patches');

describe('patch device list contract with the API', () => {
  // The API names each field in `patchProjection.filterFields`; one the API does not know is a 400.
  const source = readFileSync(
    resolve(process.cwd(), '../api/src/services/deviceListQuery/projections/patch.ts'),
    'utf8',
  );
  const block = source.slice(source.indexOf('  filterFields: {'));
  const apiFields = [...block.slice(0, block.indexOf('\n  },')).matchAll(/^\s+'(patch\.\w+)':/gm)].map((m) => m[1]);

  // The list is narrowed to one patch from its number of devices, not in the picker.
  const NOT_OFFERED = ['patch.missing'];

  it('offers exactly the filter fields the projection has, less the one the address sets', () => {
    expect(apiFields.length).toBeGreaterThan(0);
    expect(apiFields).toEqual(expect.arrayContaining(NOT_OFFERED));
    expect(patchFilterFields(t).map((f) => f.key).sort()).toEqual(apiFields.filter((key) => !NOT_OFFERED.includes(key)).sort());
  });

  it('the filter for one patch is a valid list query on a field the projection has', () => {
    const filter = missingPatchFilter('6f9619ff-8b86-4d01-b42d-00cf4fc964ff');
    expect(filter.conditions.map((c) => ('field' in c ? c.field : ''))).toEqual(NOT_OFFERED);
    const parsed = deviceListQuerySchema.safeParse({ scope: {}, class: 'agent', page: 1, pageSize: 50, include: patchInclude(null), filter });
    expect(parsed.error?.issues ?? []).toEqual([]);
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

describe('Last patch installed column (#15498)', () => {
  const ISO = '2026-12-01T10:11:12.345Z';
  const columns = patchComplianceColumns(t);
  const column = columns.find((col) => col.id === 'patchLastInstalled');
  const row = (patch: object | null, rowClass = 'agent') =>
    ({ id: 'd1', class: rowClass, projections: patch ? { patch } : undefined }) as unknown as DeviceRow;
  const text = (r: DeviceRow) => render(column!.cell(r) as ReactElement).container.textContent;

  it('sits right after Last Activity and sorts by the last install', () => {
    const ids = columns.map((col) => col.id);
    expect(ids[ids.indexOf('patchLastActivity') + 1]).toBe('patchLastInstalled');
    expect(column).toMatchObject({ label: 'Last patch installed', sortKey: 'patch.lastInstalledAt', card: 'field' });
  });

  it('exports the exact ISO time, and nothing without an install', () => {
    expect(column!.exportProjection).toEqual({ projection: 'patch', field: 'lastInstalledAt' });
    expect(column!.exportValue!(row({ lastInstalledAt: ISO }))).toBe(ISO);
    expect(column!.exportValue!(row({ lastInstalledAt: null }))).toBeNull();
    expect(column!.exportValue!(row(null))).toBeNull();
  });

  it('says why there is no install time: no patch data of this class, or never scanned', () => {
    expect(text(row(null))).toBe('—Not applicable');
    expect(text(row({ lastInstalledAt: null, compliant: null }, 'network'))).toBe('—Not applicable');
    expect(text(row({ lastInstalledAt: null, lastScannedAt: null, pending: 0, compliant: null }))).toBe('—Not reported');
    // A stale container image alone makes a device non-compliant without any patch scan.
    expect(text(row({ lastInstalledAt: null, lastScannedAt: null, pending: 0, staleImages: 1, compliant: false }))).toBe('—Not reported');
  });

  it('draws Never for a scanned device without an install, and the time of an install in any case', () => {
    // A clean scan can leave no scan time, and an outstanding patch is patch data by itself.
    expect(text(row({ lastInstalledAt: null, lastScannedAt: null, pending: 0, compliant: true }))).toBe('Never');
    expect(text(row({ lastInstalledAt: null, lastScannedAt: null, pending: 2, compliant: false }))).toBe('Never');
    expect(text(row({ lastInstalledAt: null, lastScannedAt: ISO, pending: 0, staleImages: 1, compliant: false }))).toBe('Never');
    expect(text(row({ lastInstalledAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), compliant: null }))).toBe('2h ago');
  });
});

describe('a patch cell without a value says why', () => {
  const columns = patchComplianceColumns(t);
  const base = {
    compliant: null, pending: 0, approved: 0, awaitingApproval: 0, failed: 0, os: 0, thirdParty: 0, critical: 0,
    staleImages: 0, lastInstalledAt: null, lastScannedAt: null,
  };
  const row = (patch: object | null, over: object = {}) =>
    ({ id: 'd1', class: 'agent', status: 'online', pendingReboot: false, projections: patch ? { patch } : undefined, ...over }) as unknown as DeviceRow;
  const text = (id: string, r: DeviceRow) =>
    render(columns.find((col) => col.id === id)!.cell(r) as ReactElement).container.textContent;
  const COUNTS = ['patchApproved', 'patchAwaitingApproval', 'patchFailed', 'patchOs', 'patchThirdParty', 'patchCritical'];

  it('a network or manual row takes no patches', () => {
    for (const id of ['patchStatus', ...COUNTS, 'patchLastActivity', 'pendingReboot']) {
      expect(text(id, row(null, { class: 'network', pendingReboot: null })), id).toBe('—Not applicable');
    }
  });

  it('a device never scanned reported no counts, and a scanned one has 0', () => {
    for (const id of COUNTS) {
      expect(text(id, row(base)), id).toBe('—Not reported');
      expect(text(id, row({ ...base, compliant: true, lastScannedAt: '2026-12-01T10:00:00Z' })), id).toBe('0');
    }
  });

  it('a device open for an old container image alone may or may not have been scanned: its zeros are unknown', () => {
    const imageOnly = { ...base, compliant: false, staleImages: 1 };
    for (const id of COUNTS) {
      expect(text(id, row(imageOnly)), id).toBe('Unknown');
      expect(text(id, row({ ...imageOnly, lastScannedAt: '2026-12-01T10:00:00Z' })), id).toBe('0');
      // A clean scan can leave no scan time.
      expect(text(id, row({ ...base, compliant: true })), id).toBe('0');
    }
  });

  it('with a patch outstanding, a zero in another column is a count, also without a scan time', () => {
    const open = row({ ...base, compliant: false, pending: 1, os: 1 });
    expect([text('patchOs', open), text('patchThirdParty', open)]).toEqual(['1', '0']);
  });

  it('tells a device that needs no reboot from one that did not say', () => {
    expect(text('pendingReboot', row(base))).toBe('None');
    expect(text('pendingReboot', row(base, { pendingReboot: null }))).toBe('—Not reported');
    // The agent cannot tell on a Mac, and sends false.
    expect(text('pendingReboot', row(base, { os: 'macos' }))).toBe('—Not reported');
    expect(text('pendingReboot', row(base, { pendingReboot: true, status: 'offline', lastSeenAt: 'not-a-date' }))).toBe('Yes');
  });

  it('says there is no patch activity, and Unknown for times it cannot read', () => {
    expect(text('patchLastActivity', row(base))).toMatch(/^—Not reported \(.+\)$/);
    expect(text('patchLastActivity', row({ ...base, lastScannedAt: 'not-a-date' }))).toBe('Unknown');
    expect(text('patchLastInstalled', row({ ...base, lastInstalledAt: 'not-a-date' }))).toBe('Unknown');
  });
});

describe('adoptStatusLink', () => {
  const OLD = encodeListFilter({ operator: 'AND', conditions: [{ field: 'patch.failed', operator: 'greaterThan', value: 5 }] });
  const heldIn = (hash: string) => parseListHash(hash, { hashPrefix: 'devices', knownTabs: PATCHES_TABS }).unreadableFilter;

  it('leaves a hash that names no status alone', () => {
    expect(adoptStatusLink('#compliance&devices.page=2')).toBeNull();
    expect(adoptStatusLink('#compliance&status=all')).toBeNull();
    expect(adoptStatusLink('')).toBeNull();
  });

  it('leaves a link into another tab alone', () => {
    expect(adoptStatusLink('#patches&status=failed')).toBeNull();
    expect(adoptStatusLink('#rings&status=bogus')).toBeNull();
  });

  it.each([
    ['at the top', { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] }],
    ['in a nested group', { operator: 'AND', conditions: [{ operator: 'OR', conditions: [{ field: 'hostname', operator: 'contains', value: '' }] }] }],
  ] as Array<[string, FilterConditionGroup]>)('keeps a filter held for a condition without a value %s', (_name, filter) => {
    const held = encodeListFilter(filter);
    expect(adoptStatusLink(`#compliance&status=failed&devices.filters=${held}`)).toBe(`#compliance&devices.filters=${held}`);
  });

  it('replaces the list filter, returns to page 1 and keeps the other keys', () => {
    const next = adoptStatusLink(`#compliance&status=failed&devices.page=4&devices.size=100&devices.filters=${OLD}`);
    expect(next).toMatch(/^#compliance&devices\.size=100&devices\.filters=[\w-]+$/);
    expect(next).not.toContain(OLD);
  });

  it.each(['#compliance&status=bogus', '#status=bogus', '#compliance&status=failed,critical', `#compliance&status=bogus&devices.filters=${OLD}`])(
    'a status it does not know holds the list (%s)',
    (hash) => {
      const next = adoptStatusLink(hash)!;
      expect(next).not.toMatch(/[#&]status=/);
      expect(heldIn(next)).toMatch(/^old:status=/);
      // Adopted once: the held value is not a status any more.
      expect(adoptStatusLink(next)).toBeNull();
    },
  );

  it.each(['failed', 'bogus'])('status=%s does not replace a list filter that cannot be read', (status) => {
    expect(heldIn(adoptStatusLink(`#compliance&status=${status}&devices.filters=damaged`)!)).toBe('damaged');
  });
});
