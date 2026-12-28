import { describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_CLASS_SORT_KEYS, DEVICE_LIST_SORT_KEYS, type DeviceListSortKey } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { agentSortKeys, buildDeviceListOrder, CUSTOM_SORT_ALIAS } from './sort';

const dialect = new PgDialect();
const render = (parts: SQL[]) => parts.map((part) => dialect.sqlToQuery(part).sql);

/** Keys that only network or manual rows have (W3a1 adds them to their branches). */
const NON_AGENT_KEYS = new Set(['type', 'assetTag', 'location', 'source']);

/**
 * The agent keys whose value is text. The old browser list compared every text
 * column with `Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })`
 * (`DeviceList.tsx` nameCollator), so each orders under the natural collation.
 */
const NATURAL_AGENT_KEYS: DeviceListSortKey[] = [
  'hostname', 'organization', 'site', 'os', 'osVersion', 'osBuild', 'architecture', 'role', 'cpuModel',
  'serverUrl', 'wanIp', 'lanIp', 'tags', 'lastUser', 'desktopAccess', 'serial', 'productSku', 'hardwareModel',
];

/** The agent keys whose value is a number, time, rank or version key: never collated. */
const NON_TEXT_AGENT_KEYS: DeviceListSortKey[] = [
  'isHeadless', 'status', 'pendingReboot', 'cpu', 'ram', 'power', 'cores', 'ramTotal', 'diskTotal', 'lastSeen',
  'agentVersion', 'watchdogVersion', 'helperVersion', 'uptime', 'enrolled', 'reliability', 'hardwareHealth', 'warranty',
];

describe('buildDeviceListOrder', () => {
  it('compiles every agent DEVICE_LIST_SORT key in both directions', () => {
    for (const key of DEVICE_LIST_SORT_KEYS.filter((k) => !NON_AGENT_KEYS.has(k))) {
      for (const dir of ['asc', 'desc'] as const) {
        expect(() => buildDeviceListOrder({ key, dir }), `${key} ${dir}`).not.toThrow();
      }
    }
  });

  it('covers every shared sort key: agent keys compile, the others are refused for agent rows', () => {
    expect(new Set([...agentSortKeys(), ...NON_AGENT_KEYS])).toEqual(new Set(DEVICE_LIST_SORT_KEYS));
    for (const key of NON_AGENT_KEYS) {
      expect(() => buildDeviceListOrder({ key: key as DeviceListSortKey, dir: 'asc' })).toThrow(
        expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } }),
      );
    }
  });

  it('accepts exactly the agent keys the shared list gives the web (it disables the other sort headers)', () => {
    expect([...agentSortKeys()].sort()).toEqual([...DEVICE_LIST_CLASS_SORT_KEYS.agent].sort());
  });

  it('puts class then id last, in the sort direction', () => {
    const tie = { id: sql`row_id`, cls: sql`row_class` };
    const asc = render(buildDeviceListOrder({ key: 'lastSeen', dir: 'asc' }, tie).orderBy);
    expect(asc.slice(-2)).toEqual(['row_class ASC', 'row_id ASC']);
    const desc = render(buildDeviceListOrder({ key: 'lastSeen', dir: 'desc' }, tie).orderBy);
    expect(desc.slice(-2)).toEqual(['row_class DESC', 'row_id DESC']);
  });

  it('ends with the device id when one class is listed', () => {
    const terms = render(buildDeviceListOrder({ key: 'hostname', dir: 'desc' }).orderBy);
    expect(terms.at(-1)).toBe('"devices"."id" DESC');
  });

  it('sorts blanks last in both directions', () => {
    for (const dir of ['asc', 'desc'] as const) {
      const [first] = render(buildDeviceListOrder({ key: 'lastSeen', dir }).orderBy);
      expect(first).toMatch(new RegExp(`${dir.toUpperCase()} NULLS LAST$`));
    }
  });

  it('uses the natural order (display name, else hostname, ascending) when no sort is given', () => {
    const terms = render(buildDeviceListOrder(undefined).orderBy);
    // Display name unless empty, else hostname; then trimmed as JS trim() trims (tabs, no-break spaces).
    expect(terms[0]!.startsWith('nullif(btrim(coalesce(nullif("devices"."display_name", \'\'), "devices"."hostname"), \'\t')).toBe(true);
    expect(terms[0]).toContain('\u00a0');
    expect(terms[0]!.endsWith("'), '') COLLATE public.natural_sort ASC NULLS LAST")).toBe(true);
    expect(terms.at(-1)).toBe('"devices"."id" ASC');
  });

  it('orders every text key in natural order (host-2 before host-10, case and accents folded)', () => {
    for (const key of NATURAL_AGENT_KEYS) {
      for (const dir of ['asc', 'desc'] as const) {
        const [first] = render(buildDeviceListOrder({ key, dir }).orderBy);
        expect(first, `${key} ${dir}`).toMatch(new RegExp(`COLLATE public\\.natural_sort ${dir.toUpperCase()} NULLS LAST$`));
      }
    }
  });

  it('leaves numbers, times, ranks and versions out of the text collation', () => {
    for (const key of NON_TEXT_AGENT_KEYS) {
      const [first] = render(buildDeviceListOrder({ key, dir: 'asc' }).orderBy);
      expect(first, key).not.toContain('COLLATE');
    }
  });

  it('classifies every agent sort key as text or not, so a new key must choose', () => {
    expect(new Set(agentSortKeys())).toEqual(new Set([...NATURAL_AGENT_KEYS, ...NON_TEXT_AGENT_KEYS, 'class']));
  });

  it('orders a custom field\'s text value in natural order, and only its text value', () => {
    const terms = render(buildDeviceListOrder({ key: 'custom.rack', dir: 'asc' }).orderBy);
    expect(terms[3]).toBe(`${CUSTOM_SORT_ALIAS}.value_text COLLATE public.natural_sort ASC NULLS LAST`);
    expect(terms.slice(0, 3).join(' ')).not.toContain('COLLATE');
  });

  it('orders a class-wide constant (class on agent rows) by the tie-breakers only', () => {
    expect(render(buildDeviceListOrder({ key: 'class', dir: 'asc' }).orderBy)).toEqual(['"devices"."id" ASC']);
  });

  it('orders versions by their numeric parts', () => {
    const [first] = render(buildDeviceListOrder({ key: 'agentVersion', dir: 'asc' }).orderBy);
    expect(first).toContain('::numeric[]');
  });

  describe('custom fields', () => {
    it('sorts by a number custom field through one lateral join on the device', () => {
      const order = buildDeviceListOrder({ key: 'custom.asset_cost', dir: 'desc' });
      const join = dialect.sqlToQuery(order.lateralJoin!);
      expect(join.sql).toContain(`LEFT JOIN LATERAL`);
      expect(join.sql).toContain(`v.device_id = "devices"."id" AND v.field_key = $1`);
      expect(join.sql).toContain('LIMIT 1');
      expect(join.params).toEqual(['asset_cost']);
      expect(render(order.orderBy).slice(0, 4)).toEqual([
        `${CUSTOM_SORT_ALIAS}.value_number DESC NULLS LAST`,
        `${CUSTOM_SORT_ALIAS}.value_date DESC NULLS LAST`,
        `${CUSTOM_SORT_ALIAS}.value_bool DESC NULLS LAST`,
        `${CUSTOM_SORT_ALIAS}.value_text COLLATE public.natural_sort DESC NULLS LAST`,
      ]);
    });

    it('refuses a custom key that is not a valid field key', () => {
      expect(() => buildDeviceListOrder({ key: 'custom.Bad Key' as DeviceListSortKey, dir: 'asc' })).toThrow(
        expect.objectContaining({ status: 400 }),
      );
    });
  });

  describe('projection sort keys', () => {
    const projectionKeys = {
      'software.app.version': { expr: sql`list_proj_software.version_key`, lateralJoin: sql`LEFT JOIN LATERAL (SELECT 1) list_proj_software ON true` },
    };

    it('sorts by the included projection\'s key, blanks last, through its join', () => {
      for (const dir of ['asc', 'desc'] as const) {
        const order = buildDeviceListOrder({ key: 'software.app.version', dir }, undefined, projectionKeys);
        const terms = render(order.orderBy);
        expect(terms[0]).toBe(`list_proj_software.version_key ${dir.toUpperCase()} NULLS LAST`);
        expect(terms.at(-1)).toBe(`"devices"."id" ${dir.toUpperCase()}`);
        expect(dialect.sqlToQuery(order.lateralJoin!).sql).toContain('list_proj_software');
      }
    });

    it('sorts by a key read over the matching devices from list_keys, ties by its id in the sort\'s direction', () => {
      const keys = { 'patch.pending': { candidateKeys: sql`SELECT c.id, 1 AS sort_value FROM list_candidates c`, type: 'integer' } };
      for (const [dir, word] of [['asc', 'ASC'], ['desc', 'DESC']] as const) {
        const order = buildDeviceListOrder({ key: 'patch.pending', dir }, undefined, keys);
        expect(render(order.orderBy)).toEqual([`list_keys.sort_value ${word} NULLS LAST`, `list_keys.id ${word}`]);
        expect(order.lateralJoin).toBeUndefined();
        expect(dialect.sqlToQuery(order.candidateKeys!).sql).toContain('list_candidates');
      }
    });

    it('refuses a projection key when the request does not include its projection', () => {
      for (const keys of [undefined, {}]) {
        expect(() => buildDeviceListOrder({ key: 'software.app.version', dir: 'asc' }, undefined, keys)).toThrow(
          expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } }),
        );
      }
    });
  });
});

describe('the status sort', () => {
  it('ranks the status the badge shows, so a device whose maintenance lease runs sorts as Maintenance', () => {
    const [first] = render(buildDeviceListOrder({ key: 'status', dir: 'asc' }).orderBy);
    expect(first).toContain('"devices"."maintenance_until" > now()');
  });
});
