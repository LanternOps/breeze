import { expect, it } from 'vitest';
import {
  compositeConditionSchema,
  MONITOR_KINDS,
  monitorConditionSchemas,
  RECOVERY_CONDITION_KINDS,
  SERVER_EVALUATED_MONITOR_KINDS,
} from './monitors';

// Disk space over time (#13090): "projected to fill within N days".

it('registers disk_runway as the newest kind', () => {
  expect(MONITOR_KINDS[MONITOR_KINDS.length - 1]).toBe('disk_runway');
});

it('accepts whole days 1..365, defaults to 30, and is strict', () => {
  const s = monitorConditionSchemas.disk_runway;
  expect(s.parse({})).toEqual({ withinDays: 30 });
  expect(s.parse({ withinDays: 1 })).toEqual({ withinDays: 1 });
  expect(s.parse({ withinDays: 365 })).toEqual({ withinDays: 365 });
  for (const bad of [0, 366, 30.5, -1, '30', null]) {
    expect(s.safeParse({ withinDays: bad }).success).toBe(false);
  }
  expect(s.safeParse({ withinDays: 30, extra: 1 }).success).toBe(false);
});

it('is root-only: never a composite child', () => {
  expect(SERVER_EVALUATED_MONITOR_KINDS).not.toContain('disk_runway');
  expect(compositeConditionSchema.safeParse({
    match: 'any',
    children: [
      { kind: 'disk_runway', condition: { withinDays: 30 } },
      { kind: 'cpu', condition: { operator: 'gt', value: 90 } },
    ],
  }).success).toBe(false);
});

it('clears on its own rule, not on an authored recovery condition', () => {
  expect(RECOVERY_CONDITION_KINDS as readonly string[]).not.toContain('disk_runway');
});
