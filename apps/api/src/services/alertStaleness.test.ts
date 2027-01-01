import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { MONITOR_KINDS, type MonitorKind } from '@breeze/shared';
import { ruleDisposition } from './alertService';
import { staleAlertCondition, staleAlertFields, staleAlertFilter } from './alertStaleness';
import {
  MONITOR_EVALUATION_PASS,
  STALE_WHILE_OFFLINE_MONITOR_KINDS,
  type MonitorEvaluationPass,
} from './monitors/monitorEvaluationPass';

/**
 * #13532 — written out, not derived: a new kind, or a kind moved to another
 * pass, has to be decided here too. The database side of the same table is
 * staleAlerts.integration.test.ts.
 */
const NOT_STALE_WHILE_OFFLINE: Partial<Record<MonitorKind, MonitorEvaluationPass>> = {
  offline: 'offline_transition',
  network_check: 'network_check',
  disk_runway: 'disk_runway',
  backup_continuity: 'device_sweep_and_offline',
};

const MONITOR_ID = '11111111-1111-4111-8111-111111111111';
const rule = { managedByMonitorId: MONITOR_ID };

describe('stale while offline, per monitor kind', () => {
  it('places every monitor kind', () => {
    expect(Object.keys(MONITOR_EVALUATION_PASS).sort()).toEqual([...MONITOR_KINDS].sort());
  });

  it.each([...MONITOR_KINDS])('%s', (kind) => {
    expect(MONITOR_EVALUATION_PASS[kind]).toBe(NOT_STALE_WHILE_OFFLINE[kind] ?? 'device_sweep');
    expect(STALE_WHILE_OFFLINE_MONITOR_KINDS.includes(kind)).toBe(!(kind in NOT_STALE_WHILE_OFFLINE));
  });

  // The marker says "not re-evaluated while offline". A pass that runs for
  // offline devices must therefore never evaluate a kind that can be marked.
  it.each([...MONITOR_KINDS])('the evaluator agrees about %s', (kind) => {
    const inSweep = ruleDisposition({ kind: 'device_sweep' }, rule, { kind });
    const inOfflinePasses = [
      ruleDisposition({ kind: 'network_check', monitorIds: new Set([MONITOR_ID]), failedMonitorIds: new Set() }, rule, { kind }),
      ruleDisposition({ kind: 'disk_runway' }, rule, { kind }),
      ruleDisposition({ kind: 'offline_backup' }, rule, { kind, condition: { check: 'no_successful_backup' } }),
    ];
    if (STALE_WHILE_OFFLINE_MONITOR_KINDS.includes(kind)) {
      expect(inSweep).toBe('evaluate');
      expect(inOfflinePasses).toEqual(['skip', 'skip', 'skip']);
    } else if (kind === 'offline') {
      expect(inSweep).toBe('evaluate');
    } else if (kind === 'backup_continuity') {
      // Both: the sweep takes the device while it is online, the other pass while it is not.
      expect(inSweep).toBe('evaluate');
      expect(inOfflinePasses).toEqual(['skip', 'skip', 'evaluate']);
      // Only the age check; another one is counted, or the detach scan would close its episode.
      expect(ruleDisposition({ kind: 'offline_backup' }, rule, { kind, condition: { check: 'consecutive_failures' } })).toBe('count_only');
    } else {
      expect(inSweep).toBe('count_only');
      expect(inOfflinePasses).toContain('evaluate');
    }
  });
});

describe('staleAlertCondition (compiled SQL)', () => {
  const compile = (stale: boolean) => {
    const { sql, params } = new PgDialect().sqlToQuery(staleAlertFilter(stale));
    return { sql: sql.replace(/\s+/g, ' ').trim(), params };
  };

  it('correlates the device, its organization and the rule on the outer alert', () => {
    const { sql, params } = compile(true);
    expect(sql).toContain('"stale_device"."id" = "alerts"."device_id"');
    expect(sql).toContain('"stale_device"."org_id" = "alerts"."org_id"');
    expect(sql).toContain('"stale_rule"."id" = "alerts"."rule_id"');
    expect(params).toEqual(['active', 'acknowledged', 'device', 'offline', ...STALE_WHILE_OFFLINE_MONITOR_KINDS, 'backup_continuity', 'no_successful_backup', 'server']);
  });

  it('stale=false is the exact negation', () => {
    const condition = new PgDialect().sqlToQuery(staleAlertCondition()).sql.replace(/\s+/g, ' ').trim();
    expect(compile(false).sql).toBe(`not ${condition}`);
  });
});

describe('staleAlertFields', () => {
  const seen = new Date('2026-01-02T03:04:05Z');
  it('gives the last contact only for a stale alert', () => {
    expect(staleAlertFields(true, seen)).toEqual({ stale: true, deviceOfflineSince: seen });
    expect(staleAlertFields(true, null)).toEqual({ stale: true, deviceOfflineSince: null });
    expect(staleAlertFields(false, seen)).toEqual({ stale: false, deviceOfflineSince: null });
  });
});
