import { describe, expect, it } from 'vitest';
import { resolveItemTriggers } from './configPolicyAutomationTriggers';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const cron = '0 6 * * *';
const live = (...zones: Array<[string, string]>) => ({
  itemKey: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  triggers: zones.map(([id, timezone]) => ({ id, kind: 'schedule' as const, cron, timezone })),
  legacy: { triggerType: 'schedule', cronExpression: cron, timezone: zones[0]![1], eventType: null },
  quietPeriodMinutes: 60,
  enabled: true,
});
const save = (timezone: string, stored: ReturnType<typeof live>) =>
  resolveItemTriggers({ name: 'nightly', triggers: [{ kind: 'schedule', cron, timezone }] }, stored).triggers[0]!;

describe('a schedule sent without an id', () => {
  it('keeps the key of the live one when its zone has another name of the same zone', () => {
    expect(save('America/Chicago', live([A, 'US/Central']))).toEqual({ id: A, kind: 'schedule', cron, timezone: 'America/Chicago' });
  });

  it('takes the live one with the same spelling first', () => {
    expect(save('America/Chicago', live([A, 'US/Central'], [B, 'America/Chicago'])).id).toBe(B);
  });

  const saveAll = (...triggers: object[]) =>
    resolveItemTriggers({ name: 'nightly', triggers }, live([A, 'US/Central'])).triggers.map((trigger) => trigger.id);

  it('leaves the key to a later one that is sent with it', () => {
    const ids = saveAll({ kind: 'schedule', cron, timezone: 'America/Chicago' }, { id: A, kind: 'schedule', cron: '0 7 * * *', timezone: 'US/Central' });
    expect(ids[1]).toBe(A);
    expect(ids[0]).not.toBe(A);
  });

  it('leaves the key to a later one with the same spelling', () => {
    const ids = saveAll({ kind: 'schedule', cron, timezone: 'America/Chicago' }, { kind: 'schedule', cron, timezone: 'US/Central' });
    expect(ids[1]).toBe(A);
    expect(ids[0]).not.toBe(A);
  });

  it('gets a new key for another zone', () => {
    expect(save('America/Denver', live([A, 'US/Central'])).id).not.toBe(A);
  });
});
