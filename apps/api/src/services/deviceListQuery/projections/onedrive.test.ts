import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { deviceFactRead } from '../../deviceFacts';
import { onedriveFacts } from '../../deviceFacts/onedrive';
import { FilterValueError } from '../../filterEngine';
import { DEVICE_LIST_PROJECTIONS } from './index';
import { compileDeviceListProjections } from './compile';
import { ONEDRIVE_PROJECTION_ALIAS, ONEDRIVE_PROJECTION_EMPTY, ONEDRIVE_SORT_KEY_TYPES, onedriveProjection } from './onedrive';

const dialect = new PgDialect();
const render = (query: SQL) => dialect.sqlToQuery(query);
const fields = onedriveProjection.filterFields!;

const BOOLEAN_FIELDS = ['onedrive.reported', 'onedrive.signedIn', 'onedrive.filesOnDemandOn', 'onedrive.kfmProtected'];
const COUNT_FIELDS = ['onedrive.kfmFolders', 'onedrive.kfmRedirected', 'onedrive.mountedCount', 'onedrive.entitledCount', 'onedrive.driftCount'];
const COUNT_OPERATORS = ['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals'];
const TIME_FIELD = 'onedrive.lastReportedAt';

/** Every leaf the projection can compile, with a value it takes. */
function everyLeaf(): Array<[string, SQL]> {
  const leaves: Array<[string, SQL]> = [];
  for (const field of BOOLEAN_FIELDS) {
    for (const operator of ['equals', 'notEquals']) {
      for (const value of [true, false]) leaves.push([`${field} ${operator} ${value}`, fields[field]!.compile(operator, value, {})]);
    }
  }
  for (const field of COUNT_FIELDS) {
    for (const operator of COUNT_OPERATORS) {
      for (const value of [0, 3]) leaves.push([`${field} ${operator} ${value}`, fields[field]!.compile(operator, value, {})]);
    }
  }
  const time = fields[TIME_FIELD]!;
  leaves.push(['before', time.compile('before', '2026-12-01T00:00:00Z', {})]);
  leaves.push(['after', time.compile('after', '2026-12-01', {})]);
  leaves.push(['withinLast', time.compile('withinLast', { amount: 7, unit: 'days' }, {})]);
  leaves.push(['notWithinLast', time.compile('notWithinLast', { amount: 2, unit: 'weeks' }, {})]);
  leaves.push(['isNull', time.compile('isNull', null, {})]);
  leaves.push(['isNotNull', time.compile('isNotNull', null, {})]);
  for (const field of [...COUNT_FIELDS, 'onedrive.kfmProtected']) {
    for (const operator of ['isNull', 'isNotNull']) leaves.push([`${field} ${operator}`, fields[field]!.compile(operator, null, {})]);
  }
  return leaves;
}

describe('onedrive projection: registry and args', () => {
  it('is registered under its own name', () => {
    expect(DEVICE_LIST_PROJECTIONS.onedrive).toBe(onedriveProjection);
    expect(onedriveProjection.name).toBe('onedrive');
  });

  it('takes no args: absent and {} are the same, anything else is refused', () => {
    expect(onedriveProjection.argsSchema.safeParse(undefined)).toMatchObject({ success: true, data: {} });
    expect(onedriveProjection.argsSchema.safeParse({})).toMatchObject({ success: true, data: {} });
    for (const args of [{ orgId: 'x' }, { deviceId: '1' }, 'all', 3, null, []]) {
      expect(onedriveProjection.argsSchema.safeParse(args).success, JSON.stringify(args)).toBe(false);
    }
  });

  it('declares no args check: it reads nothing the list does not already scope', () => {
    expect(onedriveProjection.verifyArgs).toBeUndefined();
  });
});

describe('onedrive projection: the lateral', () => {
  it('reads at most the one state row of the listed device, pinned to the device and its organization', () => {
    const { sql } = render(onedriveProjection.lateral({}));
    expect(sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(sql).toMatch(new RegExp(`\\) ${ONEDRIVE_PROJECTION_ALIAS} ON true$`));
    // The table's key is device_id: no GROUP BY and no LIMIT.
    expect(sql).not.toMatch(/GROUP BY/i);
    expect(sql).not.toMatch(/LIMIT/i);
    expect((sql.match(/"onedrive_device_state" ods\b/g) ?? []).length).toBe(1);
    expect(sql).toContain('ods.device_id = "devices"."id" AND ods.org_id IS NOT DISTINCT FROM "devices"."org_id"');
  });

  it('never selects the signed-in accounts or the raw library and drift lists', () => {
    const { sql } = render(onedriveProjection.lateral({}));
    expect(sql).not.toContain('signed_in_upns');
    const select = Object.values(onedriveProjection.select).map((part) => render(part).sql).join(' ');
    expect(select).not.toContain('signed_in_upns');
  });

  it('selects every field of the shared shape, and the empty value has each of them', () => {
    const keys = ['reported', 'signedIn', 'filesOnDemandOn', 'oneDriveVersion', 'kfmFolders', 'kfmRedirected', 'kfmProtected',
      'mountedCount', 'entitledCount', 'driftCount', 'lastReportedAt'];
    expect(Object.keys(onedriveProjection.select).sort()).toEqual([...keys].sort());
    expect(Object.keys(ONEDRIVE_PROJECTION_EMPTY).sort()).toEqual([...keys].sort());
    expect(ONEDRIVE_PROJECTION_EMPTY).toEqual({
      reported: false, signedIn: null, filesOnDemandOn: null, oneDriveVersion: null, kfmFolders: null, kfmRedirected: null,
      kfmProtected: null, mountedCount: null, entitledCount: null, driftCount: null, lastReportedAt: null,
    });
    expect(onedriveProjection.empty).toBe(ONEDRIVE_PROJECTION_EMPTY);
  });

  it('declares every onedrive sort key the shared whitelist lists, each read without the lateral and typed', () => {
    const shared = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('onedrive.'));
    expect(shared.length).toBeGreaterThan(0);
    expect(onedriveProjection.sortKeys).toBeUndefined();
    expect(Object.keys(onedriveProjection.candidateSortKeys!).sort()).toEqual([...shared].sort());
    expect(Object.keys(ONEDRIVE_SORT_KEY_TYPES).sort()).toEqual([...shared].sort());
    expect(onedriveProjection.sortKeyTypes).toBe(ONEDRIVE_SORT_KEY_TYPES);
    expect(ONEDRIVE_SORT_KEY_TYPES).toEqual({
      'onedrive.signedIn': 'boolean', 'onedrive.filesOnDemandOn': 'boolean', 'onedrive.kfmRedirected': 'integer',
      'onedrive.kfmShare': 'bigint',
      'onedrive.mountedCount': 'integer', 'onedrive.entitledCount': 'integer', 'onedrive.driftCount': 'integer',
      'onedrive.lastReportedAt': 'timestamp',
    });
  });
});

describe('onedrive projection: sort values', () => {
  it('each is one join over the matching devices, pinned to each device and its organization, never the lateral', () => {
    for (const [key, value] of Object.entries(onedriveProjection.candidateSortKeys!)) {
      const { sql } = render(value({}));
      if (key === 'onedrive.kfmShare') {
        // The one key that also reads the devices: equal shares go by name.
        expect(sql, key).toContain('FROM list_candidates c');
      } else {
        expect(sql, key).toMatch(/^SELECT c\.id, .* AS sort_value\s+FROM list_candidates c LEFT JOIN "onedrive_device_state" ods ON /s);
        expect(sql, key).not.toContain('"devices"');
      }
      expect(sql, key).not.toContain(ONEDRIVE_PROJECTION_ALIAS);
      expect(sql, key).not.toMatch(/GROUP BY|LATERAL/i);
      expect(sql, key).toContain('ods.device_id = c.id AND ods.org_id IS NOT DISTINCT FROM c.org_id');
      expect((sql.match(/"onedrive_device_state"/g) ?? []).length, key).toBe(1);
    }
  });
});

describe('onedrive projection: the share of redirected folders', () => {
  const { sql } = render(onedriveProjection.candidateSortKeys!['onedrive.kfmShare']!({}));

  it('has no value without folders, so a device with none is never divided by zero and stands last', () => {
    expect(sql).toContain('ods.kfm_redirected_count::double precision / nullif(ods.kfm_folder_count, 0)');
    expect(sql).toMatch(/CASE WHEN k\.share IS NOT NULL THEN row_number\(\)/);
  });

  it('orders equal shares by the name shown, then by id', () => {
    expect(sql).toMatch(/OVER \(ORDER BY k\.share ASC NULLS LAST, k\.name ASC NULLS LAST, k\.id ASC\)/);
    expect(sql).toContain('"devices"."display_name"');
  });
});

describe('onedrive projection: the facts of every device list (#15690)', () => {
  it("the projection uses the fact's own compile function", () => {
    expect(Object.keys(fields)).toEqual(Object.keys(onedriveFacts.compilers));
    for (const [key, field] of Object.entries(fields)) {
      expect(field.compile, key).toBe(onedriveFacts.compilers[key]!.compile);
      expect(field.sharedRead === true, key).toBe(onedriveFacts.compilers[key]!.sharedRead === true);
    }
    // The same object: a tile that names the fact and one that names the page's field join it once.
    expect(onedriveProjection.filterRead!({})).toBe(deviceFactRead('onedrive'));
  });

  it('exports Not reported and Unknown', () => {
    const empty = onedriveProjection.exportEmpty!;
    const facts = Object.keys(fields).map((key) => key.slice('onedrive.'.length)).filter((name) => name !== 'reported');
    expect(Object.keys(empty).sort()).toEqual(facts.sort());
    for (const name of facts) {
      expect(empty[name]!({ reported: false, [name]: null }), name).toBe('Not reported');
      expect(empty[name]!({ reported: true, [name]: null }), name).toBe('Unknown');
      // Values without the answer whether there is a report say nothing.
      expect(empty[name]!({ [name]: null }), name).toBeNull();
    }
  });
});

describe('onedrive projection: filter fields', () => {
  it('marks every field device-reported, the report time too: the agent decides whether a state is sent', () => {
    const all = [...BOOLEAN_FIELDS, ...COUNT_FIELDS, TIME_FIELD];
    expect(Object.keys(fields).sort()).toEqual([...all].sort());
    const reported = Object.entries(fields).filter(([, f]) => f.deviceReported).map(([name]) => name).sort();
    expect(reported).toEqual([...all].sort());
  });

  /** The fields whose value is read from the stored folder map or lists. */
  const JSON_FIELDS = [...COUNT_FIELDS, 'onedrive.kfmProtected'];

  it('the fields read from the stored folder map or lists share one read per device; the rest are self-contained', () => {
    expect(Object.entries(fields).filter(([, f]) => f.sharedRead).map(([name]) => name).sort()).toEqual([...JSON_FIELDS].sort());
    for (const [name, leaf] of everyLeaf()) {
      const { sql } = render(leaf);
      expect(sql, name).not.toContain(ONEDRIVE_PROJECTION_ALIAS);
      if (sql === 'FALSE') continue;
      const shared = JSON_FIELDS.some((field) => name.startsWith(`${field} `));
      const reads = (sql.match(/"onedrive_device_state" ods\b/g) ?? []).length;
      const pinned = (sql.match(/ods\.device_id = "devices"\."id" AND ods\.org_id IS NOT DISTINCT FROM "devices"\."org_id"/g) ?? []).length;
      expect({ name, reads, pinned }).toEqual({ name, reads: shared ? 0 : 1, pinned: shared ? 0 : 1 });
      // A device with no state reads NULL there, so it matches no comparison.
      if (shared) expect(sql, name).toMatch(/^\(.*list_filter_onedrive\..*\) IS TRUE$/);
    }
    const compiled = compileDeviceListProjections([{ name: 'onedrive' }]);
    expect([...compiled.filterReads.keys()].sort()).toEqual([...JSON_FIELDS].sort());
    expect(new Set(compiled.filterReads.values()).size).toBe(1);
    const read = render([...compiled.filterReads.values()][0]!).sql;
    expect(read).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(read).toMatch(/OFFSET 0\s*\) list_filter_onedrive ON true$/);
    expect(read.match(/"onedrive_device_state" ods\b/g)).toHaveLength(1);
    expect(read).toContain('ods.device_id = "devices"."id" AND ods.org_id IS NOT DISTINCT FROM "devices"."org_id"');
  });

  it('no value, sort, filter or shared read names the folder map or a list: each reads the stored counts', () => {
    const compiled = compileDeviceListProjections([{ name: 'onedrive' }]);
    const sorts = Object.values(onedriveProjection.candidateSortKeys!).map((value) => value({}));
    const parts = [...compiled.joins, ...compiled.filterReads.values(), ...sorts, ...everyLeaf().map(([, leaf]) => leaf),
      ...Object.values(onedriveProjection.select)];
    const counts = new Set<string>();
    for (const part of parts) {
      const { sql } = render(part);
      expect(sql).not.toMatch(/kfm_folder_states|mounted_libraries|entitled_libraries|drift_entries|signed_in_upns/);
      expect(sql).not.toMatch(/jsonb|pg_column_size/);
      for (const column of sql.match(/\bods\.(kfm_folder_count|kfm_redirected_count|mounted_library_count|entitled_library_count|drift_entry_count)\b/g) ?? []) counts.add(column);
    }
    expect([...counts].sort()).toEqual(['ods.drift_entry_count', 'ods.entitled_library_count', 'ods.kfm_folder_count', 'ods.kfm_redirected_count', 'ods.mounted_library_count']);
  });

  it('reported is EXISTS or NOT EXISTS; every other value matches only a device with a reported state', () => {
    const reported = fields['onedrive.reported']!;
    expect(render(reported.compile('equals', true, {})).sql).toMatch(/^EXISTS \(/);
    expect(render(reported.compile('notEquals', false, {})).sql).toMatch(/^EXISTS \(/);
    expect(render(reported.compile('equals', false, {})).sql).toMatch(/^NOT EXISTS \(/);
    expect(render(reported.compile('notEquals', true, {})).sql).toMatch(/^NOT EXISTS \(/);
    for (const [name, leaf] of everyLeaf()) {
      if (name.startsWith('onedrive.reported') || name === 'isNull' || JSON_FIELDS.some((field) => name.startsWith(`${field} `))) continue;
      expect(render(leaf).sql, name).toMatch(/^EXISTS \(/);
    }
    // The report time is never blank on a reported device: isNull is "no state reported".
    expect(render(fields[TIME_FIELD]!.compile('isNull', null, {})).sql).toMatch(/^NOT EXISTS \(/);
  });

  it('binds each value as a parameter, never as SQL text', () => {
    const out = render(fields['onedrive.driftCount']!.compile('greaterThan', 7, {}));
    expect(out.params).toContain(7);
    expect(out.sql).not.toMatch(/\b7\b/);
    const at = render(fields[TIME_FIELD]!.compile('after', '2026-12-01T00:00:00Z', {}));
    expect(at.params).toContain('2026-12-01T00:00:00.000Z');
  });

  it('refuses operators and values it cannot compare', () => {
    const refusals: Array<[string, string, unknown]> = [
      ['onedrive.reported', 'equals', 'yes'], ['onedrive.reported', 'greaterThan', 1], ['onedrive.signedIn', 'in', [true]],
      ['onedrive.kfmProtected', 'equals', 1], ['onedrive.filesOnDemandOn', 'isNull', null],
      ['onedrive.driftCount', 'equals', -1], ['onedrive.driftCount', 'equals', 1.5], ['onedrive.driftCount', 'equals', '2'],
      ['onedrive.driftCount', 'contains', 1], ['onedrive.mountedCount', 'greaterThan', 2 ** 31],
      [TIME_FIELD, 'after', 'yesterday'], [TIME_FIELD, 'before', '0000-01-01'], [TIME_FIELD, 'withinLast', { amount: 0, unit: 'days' }],
      [TIME_FIELD, 'withinLast', { amount: 3, unit: 'years' }], [TIME_FIELD, 'notWithinLast', { amount: 40_000, unit: 'days' }],
      [TIME_FIELD, 'equals', '2026-12-01'],
    ];
    for (const [field, operator, value] of refusals) {
      expect(() => fields[field]!.compile(operator, value, {}), `${field} ${operator} ${JSON.stringify(value)}`).toThrow(FilterValueError);
    }
  });

  it('a count bound that holds for every count still requires one, and a bound below 0 holds for none', () => {
    expect(render(fields['onedrive.driftCount']!.compile('greaterThanOrEquals', 0, {})).sql).toBe('(list_filter_onedrive.drift_count >= $1) IS TRUE');
    expect(render(fields['onedrive.driftCount']!.compile('lessThan', 0, {})).sql).toBe('FALSE');
  });
});
