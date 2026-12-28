import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DEVICE_LIST_CLASS_SORT_KEYS, DEVICE_LIST_SORT_KEYS, type FilterConditionGroup } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { assetFilterFields, buildClassUnionOrder, buildGroupSQLForClass } from './classes';
import { DeviceListQueryError } from './errors';

const render = (query: SQL) => new PgDialect().sqlToQuery(query);

describe('buildGroupSQLForClass', () => {
  it('a leaf on a field the class lacks is FALSE whatever its operator', () => {
    for (const operator of ['equals', 'notEquals', 'notIn'] as const) {
      const group: FilterConditionGroup = {
        operator: 'AND',
        conditions: [{ field: 'osType', operator, value: operator === 'notIn' ? ['macos'] : 'macos' }],
      };
      const { sql, params } = render(buildGroupSQLForClass(group, 'network'));
      expect(sql, operator).toBe('(FALSE)');
      expect(params).toEqual([]);
    }
  });

  // #14329: ILIKE on the text[] tags column is refused by Postgres (42883).
  it('tags contains is an EXISTS over the unnested tags of each class, wildcards escaped', () => {
    const group = (value: unknown): FilterConditionGroup =>
      ({ operator: 'AND', conditions: [{ field: 'tags', operator: 'contains', value }] } as FilterConditionGroup);
    const network = render(buildGroupSQLForClass(group('50%'), 'network'));
    expect(network.sql).toBe(`(EXISTS (SELECT 1 FROM unnest(coalesce("discovered_assets"."tags", '{}'::text[])) AS tag(value) WHERE tag.value ILIKE $1))`);
    expect(network.params).toEqual(['%50\\%%']);
    const manual = render(buildGroupSQLForClass(group(['Pos']), 'manual'));
    expect(manual.sql).toBe('(EXISTS (SELECT 1 FROM unnest("manual_assets"."tags") AS tag(value) WHERE tag.value ILIKE $1))');
    expect(manual.params).toEqual(['%Pos%']);
    expect(() => buildGroupSQLForClass(group(['a', 'b']), 'manual')).toThrow('tags contains takes one text value');
    // Other tags operators keep the shared operator semantics.
    expect(render(buildGroupSQLForClass({ operator: 'AND', conditions: [{ field: 'tags', operator: 'isEmpty', value: [] }] } as FilterConditionGroup, 'manual')).sql)
      .toBe(`(coalesce("manual_assets"."tags" = '{}'::text[], false))`);
  });

  it("an OR keeps the other side, compared on the class's own column", () => {
    const group: FilterConditionGroup = {
      operator: 'OR',
      conditions: [
        { field: 'osType', operator: 'equals', value: 'windows' },
        { field: 'hostname', operator: 'contains', value: 'printer' },
      ],
    };
    const network = render(buildGroupSQLForClass(group, 'network'));
    expect(network.sql).toContain('FALSE OR coalesce("discovered_assets"."hostname" ILIKE $1, false)');
    expect(network.params).toEqual(['%printer%']);
    const manual = render(buildGroupSQLForClass(group, 'manual'));
    expect(manual.sql).toContain('coalesce("manual_assets"."name" ILIKE $1, false)');
  });

  it('a groupId condition never matches an asset (groups hold agent devices only)', () => {
    const group: FilterConditionGroup = {
      operator: 'AND',
      conditions: [{ field: 'groupId', operator: 'notIn', value: ['22222222-2222-4222-8222-222222222222'] }],
    };
    expect(render(buildGroupSQLForClass(group, 'manual')).sql).toBe('(FALSE)');
  });

  // #8957: site exclusion reaches network and manual assets on their own site column.
  it('network and manual asset branches compile siteId notEquals and notIn', () => {
    const A = '33333333-3333-4333-8333-333333333333';
    const B = '44444444-4444-4444-8444-444444444444';
    const notEquals: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'siteId', operator: 'notEquals', value: A }] };
    const notIn: FilterConditionGroup = { operator: 'AND', conditions: [{ field: 'siteId', operator: 'notIn', value: [A, B] }] };
    for (const [cls, table] of [['network', 'discovered_assets'], ['manual', 'manual_assets']] as const) {
      const ne = render(buildGroupSQLForClass(notEquals, cls));
      expect(ne.sql, cls).toBe(`(coalesce("${table}"."site_id" != $1, false))`);
      expect(ne.params).toEqual([A]);
      const ni = render(buildGroupSQLForClass(notIn, cls));
      expect(ni.sql, cls).toBe(`(coalesce("${table}"."site_id" NOT IN ($1, $2), false))`);
      expect(ni.params).toEqual([A, B]);
    }
  });

  it('nested groups compile per class and an empty group is TRUE', () => {
    const group: FilterConditionGroup = {
      operator: 'AND',
      conditions: [
        { operator: 'OR', conditions: [{ field: 'hardware.serialNumber', operator: 'equals', value: 'SN-1' }, { field: 'status', operator: 'equals', value: 'online' }] },
        { operator: 'AND', conditions: [] },
      ],
    };
    expect(render(buildGroupSQLForClass(group, 'manual')).sql)
      .toBe('((coalesce("manual_assets"."serial_number" = $1, false) OR FALSE) AND TRUE)');
    // A network asset has no serial number field.
    expect(render(buildGroupSQLForClass(group, 'network')).sql).toBe('((FALSE OR FALSE) AND TRUE)');
  });

  it('no status, group or agent-only field is mapped for an asset class', () => {
    for (const cls of ['network', 'manual'] as const) {
      const fields = assetFilterFields(cls);
      for (const absent of ['status', 'groupId', 'osType', 'lastUser', 'software.installed', 'agentVersion']) {
        expect(fields, `${cls} ${absent}`).not.toContain(absent);
      }
    }
  });
});

describe('buildClassUnionOrder', () => {
  it("allows only the common projection for class 'all'", () => {
    for (const key of ['hostname', 'class', 'organization', 'site', 'status', 'lastSeen', 'lanIp'] as const) {
      expect(() => buildClassUnionOrder({ key, dir: 'asc' }, ['agent', 'manual', 'network']), key).not.toThrow();
    }
    for (const key of ['cpu', 'type', 'tags', 'enrolled', 'serial', 'custom.cost'] as const) {
      const error = (() => {
        try { buildClassUnionOrder({ key, dir: 'asc' }, ['agent', 'manual', 'network']); } catch (e) { return e; }
        return null;
      })();
      expect(error, key).toBeInstanceOf(DeviceListQueryError);
      expect(error, key).toMatchObject({ status: 400, details: { path: ['sort', 'key'] } });
    }
  });

  it("a single asset class sorts by its own keys and refuses the other class's", () => {
    expect(() => buildClassUnionOrder({ key: 'assetTag', dir: 'asc' }, ['manual'])).not.toThrow();
    expect(() => buildClassUnionOrder({ key: 'source', dir: 'asc' }, ['network'])).not.toThrow();
    expect(() => buildClassUnionOrder({ key: 'assetTag', dir: 'asc' }, ['network'])).toThrow(DeviceListQueryError);
    expect(() => buildClassUnionOrder({ key: 'cpu', dir: 'asc' }, ['manual'])).toThrow(DeviceListQueryError);
  });

  it("orders the common text keys in natural order in every branch of class 'all'", () => {
    for (const key of ['hostname', 'organization', 'site', 'lanIp'] as const) {
      const order = buildClassUnionOrder({ key, dir: 'asc' }, ['agent', 'manual', 'network']);
      for (const cls of ['agent', 'manual', 'network'] as const) {
        const value = render(order.value[cls]!).sql;
        // A manual asset has no IP: its blank carries no collation and takes the union's.
        if (key === 'lanIp' && cls === 'manual') expect(value).toBe('(NULL::text)::text');
        else expect(value, `${key} ${cls}`).toMatch(/COLLATE public\.natural_sort\)::text$/);
      }
    }
  });

  it('orders the text keys of a single asset class in natural order', () => {
    const keys = {
      network: ['hostname', 'organization', 'site', 'lanIp', 'type', 'source', 'tags'],
      manual: ['hostname', 'organization', 'site', 'type', 'tags', 'serial', 'assetTag', 'location'],
    } as const;
    for (const cls of ['network', 'manual'] as const) {
      for (const key of keys[cls]) {
        const order = buildClassUnionOrder({ key, dir: 'desc' }, [cls]);
        expect(render(order.value[cls]!).sql, `${cls} ${key}`).toMatch(/ COLLATE public\.natural_sort$/);
      }
      for (const key of ['lastSeen', 'enrolled', 'status'] as const) {
        const order = buildClassUnionOrder({ key, dir: 'desc' }, [cls]);
        expect(render(order.value[cls]!).sql, `${cls} ${key}`).not.toContain('COLLATE');
      }
    }
  });

  it("casts each branch's value to one type in a union", () => {
    const order = buildClassUnionOrder({ key: 'lastSeen', dir: 'desc' }, ['agent', 'manual', 'network']);
    for (const cls of ['agent', 'manual', 'network'] as const) {
      expect(render(order.value[cls]!).sql, cls).toMatch(/\)::timestamptz$/);
    }
    expect(order.dir).toBe('desc');
  });
});

describe('DEVICE_LIST_CLASS_SORT_KEYS (the web disables the other sort headers)', () => {
  const classesOf = { all: ['agent', 'network', 'manual'], network: ['network'], manual: ['manual'] } as const;
  for (const cls of ['all', 'network', 'manual'] as const) {
    it(`lists exactly the column keys a page of class ${cls} accepts`, () => {
      const accepted = DEVICE_LIST_SORT_KEYS.filter((key) => {
        try {
          buildClassUnionOrder({ key, dir: 'asc' }, classesOf[cls]);
          return true;
        } catch (err) {
          if (!(err instanceof DeviceListQueryError)) throw err;
          return false;
        }
      });
      expect([...accepted].sort()).toEqual([...DEVICE_LIST_CLASS_SORT_KEYS[cls]].sort());
    });
  }
});
