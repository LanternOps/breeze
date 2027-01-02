import { expect, it } from 'vitest';
import { eventLogHandler } from '../alertConditions/handlers/eventLog';
import { BUILT_IN_MONITOR_DEFAULTS, defaultsToProvision } from './builtInMonitors';
import { getMonitorKindSpec } from './kinds';

const def = BUILT_IN_MONITOR_DEFAULTS.find((d) => d.key === 'failed_logon_burst')!;

it('adds exactly one v8 default that counts Windows failed logons (#12304)', () => {
  expect(BUILT_IN_MONITOR_DEFAULTS.filter((d) => d.sinceVersion === 8)).toEqual([def]);
  expect(def).toMatchObject({
    kind: 'event_log',
    condition: { category: 'security', level: 'warning', eventIds: [4625], countThreshold: 20, windowMinutes: 60 },
    severity: 'high',
    cooldownMinutes: 60,
  });
});

it('keeps every condition field through the schema and passes the evaluator validation', () => {
  expect(getMonitorKindSpec(def.kind).conditionSchema.parse(def.condition)).toEqual(def.condition);
  expect(eventLogHandler.validate!(def.condition, 'condition')).toEqual([]);
});

// The agent uploads at most 50 Security events per pass, 15 minutes apart by default.
it('can fire from a single agent pass that arrives one interval late', () => {
  const condition = def.condition as { countThreshold: number; windowMinutes: number };
  expect(condition.countThreshold).toBeLessThanOrEqual(50);
  expect(condition.windowMinutes).toBeGreaterThan(2 * 15);
});

it('is provisioned once for a v7 partner', () => {
  expect(defaultsToProvision(7).map((d) => d.key)).toEqual(['failed_logon_burst']);
  expect(defaultsToProvision(8)).toEqual([]);
});
