import { describe, it, expect, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
vi.mock('../db', () => ({ db: {} }));
import {
  buildConditionSQL,
  getFieldDefinition,
  isExecutionRefusedFilterField,
  validateFilter,
} from './filterEngine';

// #14129: a device with an open "missing app after update" record.
const predicate = `EXISTS (SELECT 1 FROM device_broken_installs WHERE device_id = "devices"."id" AND status = 'open')`;

describe('hasBrokenInstall virtual boolean (#14129)', () => {
  it('registers only boolean equality operators', () => {
    expect(getFieldDefinition('hasBrokenInstall')).toMatchObject({ type: 'boolean', operators: ['equals', 'notEquals'] });
    expect(validateFilter({ field: 'hasBrokenInstall', operator: 'contains', value: 'yes' }).valid).toBe(false);
  });

  it.each([true, false, 'yes', 'no', 'true', 'false'])('handles %j with both operators', value => {
    for (const operator of ['equals', 'notEquals'] as const) {
      const condition = { field: 'hasBrokenInstall', operator, value };
      expect(validateFilter(condition).valid).toBe(true);
      const negative = value === false || value === 'no' || value === 'false';
      const negate = (operator === 'notEquals') !== negative;
      const query = new PgDialect().sqlToQuery(buildConditionSQL(condition));
      expect(query.sql).toBe(negate ? `NOT (${predicate})` : predicate);
      expect(query.params).toEqual([]);
    }
  });

  it('is refused as an execution-target field: the device reports the outcome that opens the record', () => {
    expect(isExecutionRefusedFilterField('hasBrokenInstall')).toBe(true);
  });
});
