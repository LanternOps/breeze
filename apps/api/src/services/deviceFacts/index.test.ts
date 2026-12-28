import { sql, type SQL } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACT_FAMILIES, DEVICE_FACT_KEYS, DEVICE_FACTS, deviceFactField, type FilterOperator } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { DEVICE_LIST_PROJECTIONS } from '../deviceListQuery/projections';
import { providerCatalog } from '../../routes/security/schemas';
import { deviceFactCompiler, deviceFactRead } from './index';
import { DEVICE_FACTS_GROUP_USE, DEVICE_FACTS_WIDE_LIMITS } from './open';
import { DEVICE_FACTS_READY, readyDeviceFactField } from './ready';
import type { DeviceFactFamilyApi } from './types';

describe('device facts registry', () => {
  it('a family is ready exactly when every one of its fields has a compiler', () => {
    for (const family of DEVICE_FACT_FAMILIES) {
      const { fields } = DEVICE_FACTS[family];
      const compiled = fields.filter(({ key }) => deviceFactCompiler(key) !== undefined);
      // A family without a field has nothing to offer: not ready.
      expect(DEVICE_FACTS_READY[family], family).toBe(fields.length > 0 && compiled.length === fields.length);
      for (const field of fields) expect(readyDeviceFactField(field.key), field.key).toBe(DEVICE_FACTS_READY[family] ? field : undefined);
    }
  });

  it('a compiler that tests the shared read has one', () => {
    for (const key of DEVICE_FACT_KEYS) {
      const compiler = deviceFactCompiler(key);
      if (compiler?.sharedRead) expect(deviceFactRead(compiler.family), key).toBeDefined();
    }
  });

  it('knows no other key', () => {
    for (const key of ['securityStatus.status', 'hostname', 'constructor', '__proto__', '']) {
      expect(deviceFactCompiler(key), key).toBeUndefined();
      expect(readyDeviceFactField(key), key).toBeUndefined();
    }
  });

  it('groups and the wide limits are closed in this release', () => {
    expect([DEVICE_FACTS_GROUP_USE, DEVICE_FACTS_WIDE_LIMITS]).toEqual([false, false]);
  });
});

describe('device facts registry, with a filled family', () => {
  afterEach(() => {
    vi.doUnmock('./security');
    vi.resetModules();
  });

  async function withFamily(api: DeviceFactFamilyApi) {
    vi.resetModules();
    vi.doMock('./security', () => ({ securityFacts: api }));
    return import('./index');
  }

  it('the read of a family is one object', async () => {
    const read = vi.fn((): SQL => sql`LEFT JOIN LATERAL (SELECT 1 OFFSET 0) test_facts ON true`);
    const registry = await withFamily({ compilers: {}, read });
    // Built on first use: route tests mock the schema module partially.
    expect(read).not.toHaveBeenCalled();
    const first = registry.deviceFactRead('security');
    expect(first).toBeDefined();
    expect(registry.deviceFactRead('security')).toBe(first);
    expect(read).toHaveBeenCalledTimes(1);
    expect(registry.deviceFactRead('time')).toBeUndefined();
  });

  it("a compiler comes with its family and keeps the family's own function", async () => {
    const compile = () => sql`true`;
    const registry = await withFamily({
      compilers: { 'securityStatus.localAccounts': { compile, sharedRead: true }, 'securityStatus.reported': { compile } },
    });
    expect(registry.deviceFactCompiler('securityStatus.localAccounts')).toEqual({ compile, sharedRead: true, family: 'security' });
    expect(registry.deviceFactCompiler('securityStatus.reported')).toEqual({ compile, family: 'security' });
    expect(registry.deviceFactCompiler('securityStatus.adminAccounts')).toBeUndefined();
  });
});

describe('the shared definitions against the projections that hold the values', () => {
  const projectionOf = (key: string) => DEVICE_LIST_PROJECTIONS[key.slice(0, key.indexOf('.'))]!;

  /** A value each operator takes for a fact of each type. */
  function sample(key: string, operator: FilterOperator): unknown {
    const field = deviceFactField(key)!;
    if (operator === 'isNull' || operator === 'isNotNull') return null;
    if (operator === 'withinLast' || operator === 'notWithinLast') return { amount: 7, unit: 'days' };
    if (operator === 'before' || operator === 'after') return '2026-12-01';
    const one = { boolean: true, number: 3, string: 'bitlocker', datetime: '2026-12-01', enum: field.values?.[0] }[field.type];
    return operator === 'in' || operator === 'notIn' ? [one] : one;
  }

  it('each fact is a value, a filter field and, with a sort key, a typed sort of its projection', () => {
    for (const key of DEVICE_FACT_KEYS) {
      const projection = projectionOf(key);
      const name = key.slice(projection.name.length + 1);
      expect(projection.select, key).toHaveProperty([name]);
      expect(projection.empty, key).toHaveProperty([name]);
      expect(projection.filterFields, key).toHaveProperty([key]);
      const { sortKey } = deviceFactField(key)!;
      // Class `all` can only order by a sort key with a type.
      if (sortKey) expect(projection.sortKeyTypes?.[sortKey], key).toBeTruthy();
      expect(projection.candidateSortKeys?.[key] !== undefined, key).toBe(sortKey !== undefined);
    }
  });

  it('a device without a report has a value for exactly the always-known facts', () => {
    const known = DEVICE_FACT_KEYS.filter((key) => {
      const projection = projectionOf(key);
      return projection.empty[key.slice(projection.name.length + 1)] !== null;
    });
    expect(known).toEqual(DEVICE_FACT_KEYS.filter((key) => deviceFactField(key)!.alwaysKnown));
  });

  it('today\'s servers take every operator that is not marked new, and every enum value', () => {
    for (const key of DEVICE_FACT_KEYS) {
      const field = deviceFactField(key)!;
      const compile = (operator: string, value: unknown) => projectionOf(key).filterFields![key]!.compile(operator, value, {});
      for (const operator of field.operators.filter((entry) => !field.newOperators?.includes(entry))) {
        expect(() => compile(operator, sample(key, operator)), `${key} ${operator}`).not.toThrow();
      }
      for (const value of field.values ?? []) expect(() => compile('equals', value), `${key} ${value}`).not.toThrow();
    }
  });

  it('the provider values are the catalog\'s', () => {
    expect([...deviceFactField('securityStatus.provider')!.values!].sort()).toEqual(Object.keys(providerCatalog).sort());
  });
});
