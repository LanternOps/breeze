import { describe, expect, it, vi } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_SORT_KEYS, type DeviceListSortKey } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { agentSortKeys, buildDeviceListOrder, CUSTOM_SORT_ALIAS } from './sort';

const dialect = new PgDialect();
const render = (parts: SQL[]) => parts.map((part) => dialect.sqlToQuery(part).sql);

/** Keys that only network or manual rows have (W3a1 adds them to their branches). */
const NON_AGENT_KEYS = new Set(['type', 'assetTag', 'location', 'source']);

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
    expect(terms[0]).toBe('lower(coalesce(nullif(btrim("devices"."display_name"), \'\'), "devices"."hostname")) ASC NULLS LAST');
    expect(terms.at(-1)).toBe('"devices"."id" ASC');
  });

  it('records the accepted change: names order lexically on the server, so host-10 sorts before host-2', () => {
    // The browser's collator compares digit runs by value (host-2 before
    // host-10). The server orders lower(name) lexically; the W1a PR records
    // this as an accepted change for the owner (plan W1a Task 6).
    const [natural] = render(buildDeviceListOrder(undefined).orderBy);
    expect(natural).not.toMatch(/COLLATE/);
    expect(['host-2', 'host-10'].map((n) => n.toLowerCase()).sort()).toEqual(['host-10', 'host-2']);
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
        `${CUSTOM_SORT_ALIAS}.value_text DESC NULLS LAST`,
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

    it('refuses a projection key when the request does not include its projection', () => {
      for (const keys of [undefined, {}]) {
        expect(() => buildDeviceListOrder({ key: 'software.app.version', dir: 'asc' }, undefined, keys)).toThrow(
          expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } }),
        );
      }
    });
  });
});
