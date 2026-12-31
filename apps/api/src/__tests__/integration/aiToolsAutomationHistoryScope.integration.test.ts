/**
 * Run history in the AI tools covers the devices of the caller: those inside its
 * site limit and its device limit. Real Postgres, read as breeze_app.
 *
 * The automation targets device A today. It ran before on device B of the same site
 * and on device C of another site.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withDbAccessContext } from '../../db';
import { automationRunDeviceResults, automationRuns, automations } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { buildAgentAuthContext } from '../../services/aiAgents/agentAuthContext';
import type { AiTool } from '../../services/aiTools';
import { registerFleetTools } from '../../services/aiToolsFleet';
import { scanProjectedAutomationRuns } from '../../services/automationReadProjection';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const tools = new Map<string, AiTool>();
registerFleetTools(tools);

let f: { partnerId: string; orgId: string; siteId: string; otherSiteId: string; a: string; b: string; c: string; automationId: string; mixedRunId: string; siblingRunId: string; otherSiteRunId: string };

async function addRun(orgId: string, automationId: string, startedAt: Date, results: Array<{ deviceId: string; status: 'success' | 'failed'; note: string }>) {
  const failed = results.filter((row) => row.status === 'failed').length;
  const [run] = await getTestDb().insert(automationRuns).values({
    automationId, triggeredBy: 'integration', startedAt, completedAt: new Date(startedAt.getTime() + 60_000),
    status: failed === 0 ? 'completed' : failed === results.length ? 'failed' : 'partial',
    devicesTargeted: results.length, devicesSucceeded: results.length - failed, devicesFailed: failed,
    targetDeviceIds: results.map((row) => row.deviceId),
    logs: results.map((row) => ({ level: 'info', message: row.note, deviceId: row.deviceId })),
  }).returning();
  await getTestDb().insert(automationRunDeviceResults).values(results.map(({ deviceId, status, note }) => ({
    runId: run!.id, deviceId, orgId, status, output: note, startedAt, completedAt: new Date(startedAt.getTime() + 30_000),
  })));
  return run!.id;
}

beforeEach(async () => {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const otherSite = await createSite({ orgId: org.id });
  const a = await createDevice({ orgId: org.id, siteId: site!.id });
  const b = await createDevice({ orgId: org.id, siteId: site!.id });
  const c = await createDevice({ orgId: org.id, siteId: otherSite!.id });
  const [automation] = await getTestDb().insert(automations).values({
    orgId: org.id, name: 'History fixture', trigger: { type: 'manual' },
    conditions: { type: 'devices', deviceIds: [a.id] }, actions: [],
  }).returning();
  const mixedRunId = await addRun(org.id, automation!.id, new Date('2026-09-05T00:00:00Z'), [
    { deviceId: a.id, status: 'success', note: 'note-of-a' }, { deviceId: b.id, status: 'failed', note: 'note-of-b' },
    { deviceId: c.id, status: 'failed', note: 'note-of-c' },
  ]);
  const siblingRunId = await addRun(org.id, automation!.id, new Date('2026-09-06T00:00:00Z'), [
    { deviceId: b.id, status: 'failed', note: 'note-of-b' },
  ]);
  const otherSiteRunId = await addRun(org.id, automation!.id, new Date('2026-09-07T00:00:00Z'), [
    { deviceId: c.id, status: 'failed', note: 'note-of-c' },
  ]);
  f = { partnerId: partner.id, orgId: org.id, siteId: site!.id, otherSiteId: otherSite!.id, a: a.id, b: b.id, c: c.id, automationId: automation!.id, mixedRunId, siblingRunId, otherSiteRunId };
});

/** The context of an AI agent's run, as the run worker builds it. */
function agentAuth(run: { deviceId: string | null; deviceSiteId: string | null; allowedDeviceIds?: string[] }): AuthContext {
  const agentId = randomUUID();
  return buildAgentAuthContext(
    { id: agentId, name: 'Agent', orgId: f.orgId, partnerId: null } as never,
    { id: randomUUID(), agentId, orgId: f.orgId, sessionId: null, ...run } as never,
    { id: f.orgId, partnerId: f.partnerId } as never,
  );
}

const inOrg = <T>(fn: () => Promise<T>) =>
  withDbAccessContext({ scope: 'organization', orgId: f.orgId, accessibleOrgIds: [f.orgId] }, fn);

async function history(auth: AuthContext): Promise<{ runs: Array<Record<string, unknown>>; showing: number; error?: string }> {
  return JSON.parse(await inOrg(() => tools.get('manage_automations')!.handler({ action: 'history', automationId: f.automationId }, auth)));
}

function expectOnlyDeviceA(result: Awaited<ReturnType<typeof history>>) {
  expect(result.error).toBeUndefined();
  expect(result.showing).toBe(1);
  expect(result.runs).toMatchObject([{
    id: f.mixedRunId, status: 'completed', devicesTargeted: 1, devicesSucceeded: 1, devicesFailed: 0, targetDeviceIds: [f.a],
  }]);
  const text = JSON.stringify(result);
  expect(text).toContain('note-of-a');
  for (const hidden of ['note-of-b', 'note-of-c', f.b, f.c, f.siblingRunId, f.otherSiteRunId]) expect(text).not.toContain(hidden);
}

describe('manage_automations history', () => {
  it('covers one device for an agent that is bound to it (site and device limit)', async () => {
    expectOnlyDeviceA(await history(agentAuth({ deviceId: f.a, deviceSiteId: f.siteId })));
  });

  it('covers the given devices for an agent run without a site limit', async () => {
    const auth = agentAuth({ deviceId: null, deviceSiteId: null, allowedDeviceIds: [f.a] });
    expect(auth.allowedSiteIds).toBeUndefined();
    expectOnlyDeviceA(await history(auth));
  });

  it('covers only devices inside both limits when each limit admits another device too', async () => {
    const auth = { ...agentAuth({ deviceId: f.a, deviceSiteId: f.siteId }), allowedDeviceIds: [f.a, f.c] };
    expect(auth.allowedSiteIds).toEqual([f.siteId]);
    expectOnlyDeviceA(await history(auth));
  });

  it('covers the devices of the site for a caller with only a site limit', async () => {
    const { allowedDeviceIds: _limit, ...auth } = agentAuth({ deviceId: f.a, deviceSiteId: f.siteId });
    const result = await history(auth);
    expect(result.runs.map((run) => run.id)).toEqual([f.siblingRunId, f.mixedRunId]);
    expect(result.runs[1]).toMatchObject({ status: 'partial', devicesTargeted: 2 });
    expect(JSON.stringify(result)).not.toContain('note-of-c');
  });

  it('covers both devices when both are in the limit', async () => {
    const result = await history(agentAuth({ deviceId: null, deviceSiteId: null, allowedDeviceIds: [f.a, f.b] }));
    expect(result.runs.map((run) => run.id)).toEqual([f.siblingRunId, f.mixedRunId]);
    expect(result.runs[1]).toMatchObject({ status: 'partial', devicesTargeted: 2 });
  });

  it('covers every run for a caller without a limit', async () => {
    const { allowedDeviceIds: _limit, ...auth } = agentAuth({ deviceId: null, deviceSiteId: null, allowedDeviceIds: [f.a] });
    const result = await history(auth);
    expect(result.runs.map((run) => run.id)).toEqual([f.otherSiteRunId, f.siblingRunId, f.mixedRunId]);
  });
});

describe('scanProjectedAutomationRuns', () => {
  const scan = (limits: { allowedSiteIds?: string[]; allowedDeviceIds?: string[] }) =>
    inOrg(() => scanProjectedAutomationRuns({ automationId: f.automationId, limit: 10, ...limits }));

  it('counts only runs on devices inside both limits', async () => {
    expect(await scan({ allowedSiteIds: [f.siteId] })).toMatchObject({ total: 2, statusCounts: { failed: 1, partial: 1, completed: 0 } });
    expect(await scan({ allowedSiteIds: [f.siteId], allowedDeviceIds: [f.a] })).toMatchObject({ total: 1, statusCounts: { failed: 0, partial: 0, completed: 1 } });
    expect(await scan({ allowedDeviceIds: [f.a] })).toMatchObject({ total: 1, statusCounts: { failed: 0, partial: 0, completed: 1 } });
  });

  it('is empty when the limits have no device in common, and for an empty limit', async () => {
    expect(await scan({ allowedSiteIds: [f.otherSiteId], allowedDeviceIds: [f.a] })).toMatchObject({ rows: [], total: 0 });
    expect(await scan({ allowedDeviceIds: [] })).toMatchObject({ rows: [], total: 0 });
  });
});
