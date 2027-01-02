/**
 * A stand-in for services/configPolicyAutomationTriggerReads.ts in unit tests
 * that mock the database: every automation row reads as its legacy single
 * trigger (readItemTriggers with no trigger rows, keyed by the row's item key,
 * or its id when the fixture gives none), and no occurrence has a run yet
 * (`configPolicyOccurrenceRecorded` false, `configPolicyOccurrenceRun` null).
 *
 *   vi.mock('../services/configPolicyAutomationTriggerReads', async () =>
 *     (await import('../services/__testutils__/automationWorkerModules')).legacyTriggerReadsModule());
 */
import { vi } from 'vitest';

type Row = {
  id: string;
  itemKey?: string | null;
  triggerType: string;
  cronExpression: string | null;
  timezone: string | null;
  eventType: string | null;
};

export async function legacyTriggerReadsModule() {
  const actual = await vi.importActual<typeof import('../configPolicyAutomationTriggerReads')>('../configPolicyAutomationTriggerReads');
  const { readItemTriggers } = await vi.importActual<typeof import('../configPolicyAutomationTriggers')>('../configPolicyAutomationTriggers');
  const fromLegacy = (row: Row) => readItemTriggers([], {
    triggerType: row.triggerType,
    cronExpression: row.cronExpression ?? null,
    timezone: row.timezone ?? null,
    eventType: row.eventType ?? null,
  }, row.itemKey ?? row.id);
  return {
    ...actual,
    loadItemTriggers: vi.fn(async (rows: readonly Row[]) => new Map(rows.map((row) => [row.id, fromLegacy(row)]))),
    loadItemTriggerList: vi.fn(async (row: Row) => fromLegacy(row)),
    configPolicyOccurrenceRecorded: vi.fn(async () => false),
    configPolicyOccurrenceRun: vi.fn(async () => null),
  };
}

/**
 * A stand-in for services/automationQuietPeriod.ts in worker unit tests that
 * mock Redis: every device is allowed (as with a quiet period of 0), every
 * event is within the rate limit, and counters are not kept.
 *
 *   vi.mock('../services/automationQuietPeriod', async () =>
 *     (await import('../services/__testutils__/automationWorkerModules')).quietPeriodOffModule());
 */
export async function quietPeriodOffModule() {
  const actual = await vi.importActual<typeof import('../automationQuietPeriod')>('../automationQuietPeriod');
  return {
    ...actual,
    claimAutomationDevices: vi.fn(async (input: { deviceIds: readonly string[] }) => ({
      allowed: [...new Set(input.deviceIds)],
      held: [...new Set(input.deviceIds)],
      covered: [],
      release: vi.fn(async () => {}),
    })),
    takeAutomationEventRunSlot: vi.fn(async () => true),
    countTriggerOutcome: vi.fn(async () => {}),
    releaseAutomationRunDevices: vi.fn(async () => {}),
  };
}
