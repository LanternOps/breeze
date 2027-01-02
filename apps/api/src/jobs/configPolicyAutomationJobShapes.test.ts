/**
 * #13838 (C10) review round 2 — the job shapes a rolling deploy from v0.133.0
 * puts on the shared automation queue. A replica still on v0.133.0 must process
 * every job the new scan emits for an item's legacy trigger exactly as it does
 * today; only triggers added after it (which it cannot see) use the new shape.
 *
 * The two fixtures below are copied from tag v0.133.0, so this test fails if a
 * new-shape field or occurrence prefix ever reaches a legacy trigger's job.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  collectDueConfigPolicyScheduleDispatches,
  configPolicyEventOccurrenceFor,
  configPolicyEventRunJobId,
  configPolicyRunJobIdOf,
  configPolicyScheduleSlotJob,
  configPolicySlotOccurrence,
  configPolicySlotRunJobId,
} from './configPolicyAutomationJobShapes';

// v0.133.0: apps/api/src/jobs/queueSchemas.ts:289-300 and :352-391 (comments dropped), copied.
const v0133AssignmentLevel = z.enum(['device', 'device_group', 'site', 'organization', 'partner']);
const v0133AssignmentTarget = z.object({ level: v0133AssignmentLevel, targetId: z.string().min(1) }).strict();
const v0133TriggerConfigPolicySchedule = z.object({
  type: z.literal('trigger-config-policy-schedule'),
  configPolicyAutomationId: z.string().min(1),
  configPolicyAutomationName: z.string().min(1),
  assignmentTargets: z.array(v0133AssignmentTarget).optional(),
  assignmentLevel: v0133AssignmentLevel.optional(),
  assignmentTargetId: z.string().min(1).optional(),
  policyId: z.string().min(1),
  policyName: z.string().min(1),
  configPolicyId: z.string().min(1).optional(),
  slotKey: z.string().min(1),
  scanAt: z.string().min(1),
}).strict();
const v0133ExecuteConfigPolicyRun = z.object({
  type: z.literal('execute-config-policy-run'),
  configPolicyAutomationId: z.string().min(1),
  configPolicyId: z.string().min(1).optional(),
  runId: z.string().uuid().optional(),
  targetDeviceIds: z.array(z.string().min(1)).optional(),
  triggeredBy: z.string().min(1).optional(),
  occurrenceKey: z.string().min(1).max(255).optional(),
}).strict();

// v0.133.0: apps/api/src/jobs/automationWorker.ts:1931-1932 (the execute stage's run check), copied.
const v0133AcceptsOccurrence = (occurrenceKey: string, cpAutomation: { id: string }): boolean =>
  occurrenceKey.startsWith(`${cpAutomation.id}:`);
// v0.133.0: apps/api/src/jobs/automationWorker.ts:488, :1845 and :2425 (the job ids it gives a slot), copied.
const v0133SlotJobId = (automationId: string, policyId: string, slotKey: string) =>
  `cp-automation-schedule-${automationId}-${policyId}-${slotKey}`;
const v0133SlotRunJobId = (automationId: string, policyId: string, slotKey: string) =>
  `cp-automation-run-${automationId}-${policyId}-${slotKey}`;
const v0133EventRunJobId = (automationId: string, policyId: string, deviceId: string, eventId: string) =>
  `cp-automation-event-${automationId}-${policyId}-${deviceId}-${eventId}`;

const AUTOMATION_ID = '7a1f0b5e-4c9d-4a3e-9b52-0c6f1d2e3a41';
const ITEM_KEY = '1b6c2d7e-8f90-4a1b-8c2d-3e4f5a6b7c8d';
const LEGACY_TRIGGER = 'c0ffee00-1111-4222-8333-444455556666';
const ADDED_TRIGGER = 'c0ffee00-7777-4888-9999-aaaabbbbcccc';
const POLICY_ID = '9e8d7c6b-5a49-4382-a716-1504f3e2d1c0';
const DEVICE_ID = '0d1e2f30-4152-4637-a849-5a6b7c8d9e0f';
const EVENT_ID = 'e7e7e7e7-0000-4000-8000-000000000001';
const SCAN_AT = new Date('2027-01-09T03:00:00.000Z');
const SLOT_KEY = '202701090300';

/** An item whose legacy columns describe its first trigger, as every save since #13837 writes them. */
const automation = {
  id: AUTOMATION_ID,
  itemKey: ITEM_KEY,
  name: 'Nightly cleanup',
  triggerType: 'schedule',
  cronExpression: '0 3 * * *',
  timezone: 'UTC',
  eventType: null,
};

function candidate(trigger: { key: string; cron: string; timezone: string }) {
  return {
    automation,
    trigger,
    assignmentLevel: 'organization' as const,
    assignmentTargetId: 'org-1',
    policyId: POLICY_ID,
    policyName: 'Policy',
  };
}

function scanJobs(triggers: Array<{ key: string; cron: string; timezone: string }>) {
  const dispatches = collectDueConfigPolicyScheduleDispatches(triggers.map(candidate) as never, SCAN_AT);
  return dispatches.map((dispatch) => ({ dispatch, ...configPolicyScheduleSlotJob(dispatch, SLOT_KEY, SCAN_AT.toISOString()) }));
}

describe('rolling deploy from v0.133.0 (#13838, C10)', () => {
  it('the slot job the new scan emits for the legacy trigger is one a v0.133.0 replica parses, and it keeps the v0.133.0 job id', () => {
    const [job] = scanJobs([{ key: LEGACY_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' }]);

    expect(v0133TriggerConfigPolicySchedule.safeParse(job!.data).success).toBe(true);
    expect(job!.data).not.toHaveProperty('triggerKey');
    expect(job!.jobId).toBe(v0133SlotJobId(AUTOMATION_ID, POLICY_ID, SLOT_KEY));
  });

  it('the run the new code records for the legacy trigger passes the v0.133.0 occurrence check, and its execute job is one v0.133.0 runs', () => {
    const occurrence = configPolicySlotOccurrence(automation, undefined, SLOT_KEY);
    expect(v0133AcceptsOccurrence(occurrence, automation)).toBe(true);
    expect(configPolicySlotRunJobId(AUTOMATION_ID, undefined, POLICY_ID, SLOT_KEY))
      .toBe(v0133SlotRunJobId(AUTOMATION_ID, POLICY_ID, SLOT_KEY));
    const executeJob = {
      type: 'execute-config-policy-run',
      configPolicyAutomationId: AUTOMATION_ID,
      configPolicyId: POLICY_ID,
      runId: '3f2e1d0c-9b8a-4776-a554-433221100fed',
    };
    expect(v0133ExecuteConfigPolicyRun.safeParse(executeJob).success).toBe(true);
  });

  it('the run the new code records for the legacy event trigger passes the v0.133.0 occurrence check and keeps its execute job id', () => {
    const eventAutomation = { ...automation, triggerType: 'event', cronExpression: null, eventType: 'device.online' };
    const occurrence = configPolicyEventOccurrenceFor(eventAutomation, LEGACY_TRIGGER, 'device.online', DEVICE_ID, EVENT_ID);
    expect(v0133AcceptsOccurrence(occurrence, eventAutomation)).toBe(true);
    expect(configPolicyEventRunJobId(eventAutomation, LEGACY_TRIGGER, 'device.online', POLICY_ID, DEVICE_ID, EVENT_ID))
      .toBe(v0133EventRunJobId(AUTOMATION_ID, POLICY_ID, DEVICE_ID, EVENT_ID));
  });

  it('an added trigger is never the only carrier of the legacy trigger\'s slot: both are due, the legacy one is its own legacy-shaped job', () => {
    const jobs = scanJobs([
      { key: ADDED_TRIGGER, cron: '0 * * * *', timezone: 'UTC' },
      { key: LEGACY_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' },
    ]);

    expect(jobs).toHaveLength(2);
    const legacy = jobs.filter((job) => v0133TriggerConfigPolicySchedule.safeParse(job.data).success);
    expect(legacy).toHaveLength(1);
    expect(legacy[0]!.jobId).toBe(v0133SlotJobId(AUTOMATION_ID, POLICY_ID, SLOT_KEY));
    // The added trigger's job names its own trigger, never the legacy one.
    const added = jobs.filter((job) => job !== legacy[0]);
    expect(added.map((job) => job.data.triggerKey)).toEqual([ADDED_TRIGGER]);
    expect(added[0]!.jobId).not.toBe(legacy[0]!.jobId);
  });

  it('an added trigger\'s run is keyed by the item key; an added event trigger keeps the new execute job id', () => {
    expect(configPolicySlotOccurrence(automation, ADDED_TRIGGER, SLOT_KEY)).toBe(`${ITEM_KEY}:${ADDED_TRIGGER}:schedule:${SLOT_KEY}`);
    expect(configPolicySlotRunJobId(AUTOMATION_ID, ADDED_TRIGGER, POLICY_ID, SLOT_KEY))
      .toBe(`cp-automation-run-${AUTOMATION_ID}-${ADDED_TRIGGER}-${POLICY_ID}-${SLOT_KEY}`);
    // The item's legacy trigger is a schedule, so its event trigger is an added one.
    expect(configPolicyEventOccurrenceFor(automation, ADDED_TRIGGER, 'device.online', DEVICE_ID, EVENT_ID))
      .toBe(`${ITEM_KEY}:${ADDED_TRIGGER}:event:${DEVICE_ID}:${EVENT_ID}`);
    expect(configPolicyEventRunJobId(automation, ADDED_TRIGGER, 'device.online', POLICY_ID, DEVICE_ID, EVENT_ID))
      .toBe(`cp-automation-event-${AUTOMATION_ID}-${ADDED_TRIGGER}-${POLICY_ID}-${DEVICE_ID}-${EVENT_ID}`);
  });

  it('legacy detection: a null timezone is UTC; columns that describe no trigger leave every trigger in the new shape', () => {
    expect(scanJobs([{ key: LEGACY_TRIGGER, cron: '0 3 * * *', timezone: '' }])[0]!.data).not.toHaveProperty('triggerKey');
    const drifted = collectDueConfigPolicyScheduleDispatches(
      [{ ...candidate({ key: ADDED_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' }), automation: { ...automation, cronExpression: '5 3 * * *' } }] as never,
      SCAN_AT,
    );
    expect(drifted.map((dispatch) => dispatch.legacyShape)).toEqual([false]);
    const eventItem = collectDueConfigPolicyScheduleDispatches(
      [{ ...candidate({ key: ADDED_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' }), automation: { ...automation, triggerType: 'event', eventType: 'device.online' } }] as never,
      SCAN_AT,
    );
    expect(eventItem.map((dispatch) => dispatch.legacyShape)).toEqual([false]);
  });

  it('an item whose legacy trigger is an event: its added schedule trigger uses the new shape, its event trigger the v0.133.0 keys', () => {
    const eventAutomation = { ...automation, triggerType: 'event', cronExpression: null, eventType: 'device.online' };
    const [dispatch] = collectDueConfigPolicyScheduleDispatches(
      [{ ...candidate({ key: ADDED_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' }), automation: eventAutomation }] as never,
      SCAN_AT,
    );
    expect(configPolicyScheduleSlotJob(dispatch!, SLOT_KEY, SCAN_AT.toISOString()).data.triggerKey).toBe(ADDED_TRIGGER);
    expect(v0133AcceptsOccurrence(configPolicyEventOccurrenceFor(eventAutomation, LEGACY_TRIGGER, 'device.online', DEVICE_ID, EVENT_ID), eventAutomation)).toBe(true);
    // Another event type on the same item is an added trigger.
    expect(configPolicyEventOccurrenceFor(eventAutomation, ADDED_TRIGGER, 'device.offline', DEVICE_ID, EVENT_ID))
      .toBe(`${ITEM_KEY}:${ADDED_TRIGGER}:event:${DEVICE_ID}:${EVENT_ID}`);
  });

  it('a second trigger identical to the legacy columns is not sent as a second legacy job (it would share the legacy job id)', () => {
    const jobs = scanJobs([
      { key: LEGACY_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' },
      { key: ADDED_TRIGGER, cron: '0 3 * * *', timezone: 'UTC' },
    ]);
    expect(jobs.filter((job) => !('triggerKey' in job.data))).toHaveLength(1);
    expect(new Set(jobs.map((job) => job.jobId)).size).toBe(2);
  });
});

describe('configPolicyRunJobIdOf', () => {
  const [automationId, itemKey, triggerKey, policyId, deviceId, eventId] = [1, 2, 3, 4, 5, 6]
    .map((n) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`) as [string, string, string, string, string, string];
  const slot = '202703021100';
  const item = { id: automationId, itemKey, triggerType: 'event', eventType: 'alert.triggered' };

  it.each([
    ['a slot of the legacy trigger', configPolicySlotOccurrence(item, undefined, slot), configPolicySlotRunJobId(automationId, undefined, policyId, slot)],
    ['a slot of another trigger', configPolicySlotOccurrence(item, triggerKey, slot), configPolicySlotRunJobId(automationId, triggerKey, policyId, slot)],
    ['an event of the legacy trigger', configPolicyEventOccurrenceFor(item, triggerKey, 'alert.triggered', deviceId, eventId),
      configPolicyEventRunJobId(item, triggerKey, 'alert.triggered', policyId, deviceId, eventId)],
    ['an event of another trigger', configPolicyEventOccurrenceFor(item, triggerKey, 'device.offline', deviceId, eventId),
      configPolicyEventRunJobId(item, triggerKey, 'device.offline', policyId, deviceId, eventId)],
  ])('is the id the trigger stage gave the run: %s', (_name, occurrenceKey, jobId) => {
    expect(configPolicyRunJobIdOf({ occurrenceKey, automationId, policyId })).toBe(jobId);
  });

  it('is unknown without the item, unless the key names its row, and for a key of another shape', () => {
    expect(configPolicyRunJobIdOf({ occurrenceKey: configPolicySlotOccurrence(item, triggerKey, slot), automationId: null, policyId })).toBeNull();
    expect(configPolicyRunJobIdOf({ occurrenceKey: configPolicySlotOccurrence(item, undefined, slot), automationId: null, policyId }))
      .toBe(configPolicySlotRunJobId(automationId, undefined, policyId, slot));
    expect(configPolicyRunJobIdOf({ occurrenceKey: 'webhook', automationId, policyId })).toBeNull();
  });
});
