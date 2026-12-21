import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DEVICE_LIST_PROJECTION_SORT_KEYS } from '@breeze/shared';

vi.mock('../../../db', () => ({ db: {} }));

import { compileDeviceListProjections } from './compile';
import { DEVICE_LIST_PROJECTIONS } from './index';
import { QUARANTINE_PROJECTION_ALIAS, quarantineProjection } from './quarantine';

const dialect = new PgDialect();
const render = (query: SQL) => dialect.sqlToQuery(query);

describe('quarantine projection', () => {
  it('is registered under its name', () => {
    expect(DEVICE_LIST_PROJECTIONS.quarantine).toBe(quarantineProjection);
    expect(quarantineProjection.name).toBe('quarantine');
  });

  it('reads only the listed device row, and only while that device is quarantined', () => {
    const { sql, params } = render(quarantineProjection.lateral({}));
    expect(sql).toMatch(/^LEFT JOIN LATERAL \(/);
    expect(sql).toMatch(new RegExp(`\\) ${QUARANTINE_PROJECTION_ALIAS} ON true$`));
    // No table of its own: every value is a column of the outer devices row.
    expect(sql).not.toMatch(/\bFROM\b/i);
    expect(sql.match(/CASE WHEN "devices"\."status" = 'quarantined'/g)).toHaveLength(2);
    expect(sql).toContain('"devices"."quarantined_at"');
    expect(sql).toContain('"devices"."quarantined_reason"');
    expect(params).toEqual([]);
  });

  it('selects when and why, and the agent id, and its empty value has all three, blank', () => {
    expect(Object.keys(quarantineProjection.select).sort()).toEqual(['agentId', 'at', 'reason']);
    expect(quarantineProjection.empty).toEqual({ agentId: null, at: null, reason: null });
    expect(render(quarantineProjection.select.at!).sql).toMatch(/^to_char\(/);
    // The listed device's own agent id, so the page's CSV can write its Agent ID column (#14388).
    expect(render(quarantineProjection.select.agentId!).sql).toBe('"devices"."agent_id"');
  });

  it('declares the shared quarantine sort keys, each typed for the class union', () => {
    const shared = DEVICE_LIST_PROJECTION_SORT_KEYS.filter((key) => key.startsWith('quarantine.'));
    expect(shared).toEqual(['quarantine.at']);
    expect(Object.keys(quarantineProjection.sortKeys!)).toEqual(shared);
    expect(quarantineProjection.sortKeyTypes).toEqual({ 'quarantine.at': 'timestamp' });
    expect(render(quarantineProjection.sortKeys!['quarantine.at']!).sql).toContain(`${QUARANTINE_PROJECTION_ALIAS}.`);
  });

  it('takes no args, no filter fields and no read check', () => {
    for (const args of [undefined, {}]) {
      expect(quarantineProjection.argsSchema.safeParse(args).success).toBe(true);
    }
    expect(quarantineProjection.argsSchema.safeParse({ any: 1 }).success).toBe(false);
    expect(quarantineProjection.filterFields).toBeUndefined();
    expect(quarantineProjection.verifyArgs).toBeUndefined();
  });

  it('compiles into one join and one column, and an unknown arg is a 400 at its path', () => {
    const compiled = compileDeviceListProjections([{ name: 'quarantine' }]);
    expect(compiled.names).toEqual(['quarantine']);
    expect(compiled.joins).toHaveLength(1);
    expect(render(compiled.columns[0]!).sql).toMatch(/^jsonb_build_object\('at', .*, 'reason', .*, 'agentId', .*\) AS "proj_quarantine"$/);
    expect(compiled.sortKeys['quarantine.at']).toMatchObject({ type: 'timestamp' });
    expect(() => compileDeviceListProjections([{ name: 'quarantine', args: { reason: 'x' } }])).toThrow(
      expect.objectContaining({ status: 400, errorCode: 'INVALID_LIST_QUERY', details: { path: ['include', 0, 'args'] } }),
    );
  });
});
