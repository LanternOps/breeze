import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';

const recorder = vi.hoisted(() => ({ recording: false, statements: 0 }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: (url: string, options?: { connection?: { application_name?: string } }) => unknown }>();
  const wrapped = (url: string, options?: { connection?: { application_name?: string } }) =>
    actual.default(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: () => { if (recorder.recording) recorder.statements++; } } as typeof options
      : options);
  return { ...actual, default: Object.assign(wrapped, actual.default) };
});

const { publishEventMock, recordEpisodeResponseMock } = vi.hoisted(() => ({
  publishEventMock: vi.fn().mockResolvedValue('event-id'),
  recordEpisodeResponseMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../services/eventBus', () => ({ publishEvent: publishEventMock }));
vi.mock('../../services/monitors/episodeService', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/monitors/episodeService')>(),
  recordEpisodeResponse: recordEpisodeResponseMock,
}));

import { automationRunDeviceResults, automationRuns, automations, monitorDefinitions } from '../../db/schema';
import {
  applyAutomationActionTerminal,
  recordAutomationActionDispatch,
  seedAutomationActionResults,
} from '../../services/automationActionResults';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

/** A running partner-wide run whose devices alternate between two organizations. */
async function startedRun(deviceCount: number) {
  const partner = await createPartner();
  const owners = await Promise.all([0, 1].map(async () => {
    const org = await createOrganization({ partnerId: partner.id });
    return { orgId: org.id, siteId: (await createSite({ orgId: org.id })).id };
  }));
  const [monitor] = await getTestDb().insert(monitorDefinitions).values({
    orgId: owners[0]!.orgId, name: `many-devices-${randomUUID()}`, kind: 'cpu', severity: 'high', condition: {},
  }).returning({ id: monitorDefinitions.id });
  const [automation] = await getTestDb().insert(automations).values({
    partnerId: partner.id, name: `many-devices-${randomUUID()}`, trigger: { type: 'manual' }, actions: [], managedByMonitorId: monitor!.id,
  }).returning({ id: automations.id });
  const [run] = await getTestDb().insert(automationRuns).values({
    automationId: automation!.id, triggeredBy: 'integration-test', devicesTargeted: deviceCount,
  }).returning({ id: automationRuns.id });
  const sent: Array<{ deviceId: string; commandId: string }> = [];
  for (let i = 0; i < deviceCount; i++) {
    const { orgId, siteId } = owners[i % 2]!;
    const device = await createDevice({ orgId, siteId });
    await getTestDb().insert(automationRunDeviceResults).values({ runId: run!.id, deviceId: device.id, orgId, status: 'pending' });
    await seedAutomationActionResults({ runId: run!.id, device: { id: device.id, orgId }, actions: [{ actionIndex: 0, actionType: 'run_script' }] });
    sent.push({ deviceId: device.id, commandId: randomUUID() });
  }
  for (const { deviceId, commandId } of sent) {
    await recordAutomationActionDispatch({ runId: run!.id, deviceId, actionIndex: 0, status: 'running', commandId });
  }
  return { runId: run!.id, sent, orgIds: owners.map((owner) => owner.orgId) };
}

const succeed = ({ commandId }: { commandId: string }) => applyAutomationActionTerminal({
  source: 'command', commandId, terminalStatus: 'succeeded', completedAt: new Date(),
});

afterEach(() => {
  recorder.recording = false;
  vi.clearAllMocks();
});

describe('automation run across many devices', () => {
  runDb('records one result in the same number of statements for 4 and for 24 devices', async () => {
    const statementsFor = async (deviceCount: number) => {
      const { runId, sent } = await startedRun(deviceCount);
      await succeed(sent[0]!);
      recorder.statements = 0;
      recorder.recording = true;
      await succeed(sent[1]!);
      recorder.recording = false;
      const [run] = await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, runId));
      expect(run).toMatchObject({ status: 'running', devicesTargeted: deviceCount, devicesSucceeded: 2, devicesFailed: 0 });
      return recorder.statements;
    };
    const small = await statementsFor(4);
    expect(small).toBeGreaterThan(0);
    expect(await statementsFor(24)).toBe(small);
  });

  runDb('ends once when the last two devices report together, and repairs a row left stale by a crash', async () => {
    const { runId, sent, orgIds } = await startedRun(3);
    const [stale, lastA, lastB] = sent as [typeof sent[0], typeof sent[0], typeof sent[0]];
    await succeed(stale);
    await getTestDb().update(automationRunDeviceResults).set({ status: 'running', completedAt: null })
      .where(and(eq(automationRunDeviceResults.runId, runId), eq(automationRunDeviceResults.deviceId, stale.deviceId)));

    expect(await Promise.all([succeed(lastA), succeed(lastB)])).toEqual([true, true]);

    const [run] = await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, runId));
    expect(run).toMatchObject({ status: 'completed', devicesTargeted: 3, devicesSucceeded: 3, devicesFailed: 0 });
    expect(run!.completedAt).not.toBeNull();
    const rows = await getTestDb().select({ status: automationRunDeviceResults.status })
      .from(automationRunDeviceResults).where(eq(automationRunDeviceResults.runId, runId));
    expect(rows.map((row) => row.status)).toEqual(['success', 'success', 'success']);
    expect(publishEventMock.mock.calls.map(([type, orgId]) => [type, orgId]).sort())
      .toEqual(orgIds.map((orgId) => ['automation.completed', orgId]).sort());
    expect(recordEpisodeResponseMock.mock.calls.map(([input]) => input.deviceId).sort()).toEqual(sent.map(({ deviceId }) => deviceId).sort());
  });
});
