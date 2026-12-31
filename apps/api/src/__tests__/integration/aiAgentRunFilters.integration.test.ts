/**
 * The filters of `GET /ai/agents/runs` against a real PostgreSQL as breeze_app.
 *
 * The `counted` block is the reason this file needs a database: an impact
 * figure and the list it opens must be the same runs, so the rollup is really
 * built and its counter is compared with the rows the route returns.
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import {
  aiAgentImpactDaily, aiAgentRuns, aiAgents, devices, organizationUsers, reportRuns, reports,
} from '../../db/schema';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { rebuildOrgImpactRange, shiftUtcDay } from '../../services/aiAgents/impactRollup';
import { clearPermissionCache } from '../../services/permissions';
import {
  createIntegrationTestClient, createOrganization, createSite, type IntegrationTestClient,
} from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type RunValues = Partial<typeof aiAgentRuns.$inferInsert>;

async function createReader(scope: 'organization' | 'partner' = 'organization') {
  const app = new Hono();
  app.route('/ai-agents', aiAgentsRoutes);
  return createIntegrationTestClient(app, {
    scope,
    rolePermissions: [{ resource: 'ai_agents', action: 'read' }],
  });
}

async function seedAgent(orgId: string, createdBy: string): Promise<string> {
  const [agent] = await getTestDb().insert(aiAgents)
    .values({ orgId, partnerId: null, kind: 'triage', name: 'Filter fixture', createdBy })
    .returning();
  return agent!.id;
}

async function seedDevice(orgId: string, siteId: string): Promise<string> {
  const [device] = await getTestDb().insert(devices).values({
    orgId,
    siteId,
    agentId: `run-filter-${randomUUID()}`,
    hostname: 'run-filter',
    osType: 'linux',
    osVersion: '1',
    architecture: 'amd64',
    agentVersion: '1',
    status: 'online',
  }).returning();
  return device!.id;
}

async function seedRun(orgId: string, agentId: string, values: RunValues = {}): Promise<string> {
  const [run] = await getTestDb().insert(aiAgentRuns).values({
    agentId,
    orgId,
    triggerKind: 'manual',
    dedupeKey: `run-filter:${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: { schemaVersion: 1 } as never,
    status: 'completed',
    outcome: {},
    queuedAt: new Date('2026-08-10T12:00:00Z'),
    ...values,
  }).returning();
  return run!.id;
}

async function seedReportRun(orgId: string, type: 'ai_org_narrative' | 'ai_fleet_design'): Promise<string> {
  const [report] = await getTestDb().insert(reports).values({ orgId, name: type, type }).returning();
  const [run] = await getTestDb().insert(reportRuns)
    .values({ reportId: report!.id, status: 'completed' }).returning();
  return run!.id;
}

interface Page { data: Array<{ id: string; runVerdict: string | null }>; nextCursor: string | null }

async function list(reader: IntegrationTestClient, query: string): Promise<Page> {
  const res = await reader.get(`/ai-agents/runs?${query}`);
  expect(res.status, query).toBe(200);
  return await res.json() as Page;
}

const ids = (page: Page) => page.data.map((run) => run.id).sort();

describe('GET /ai/agents/runs filters (real PostgreSQL as breeze_app)', () => {
  runDb('returns exactly the runs each impact counter counted', async () => {
    const reader = await createReader();
    const orgId = reader.env.organization.id;
    const agentId = await seedAgent(orgId, reader.env.user.id);
    const from = '2026-08-10';
    const to = '2026-08-12';
    const narrative = await seedReportRun(orgId, 'ai_org_narrative');
    const design = await seedReportRun(orgId, 'ai_fleet_design');
    const proposal = { ticketProposal: { summary: 'x' } };

    // The first and the last instant of the range, and the nearest ones outside.
    const first = new Date(`${from}T00:00:00.000Z`);
    const last = new Date(`${to}T23:59:59.999Z`);
    const dayBefore = new Date(`${shiftUtcDay(from, -1)}T23:59:59.999Z`);
    const dayAfter = new Date(`${shiftUtcDay(to, 1)}T00:00:00.000Z`);
    // Queued long before it finished: the counter goes by the finish.
    const early = new Date('2026-08-01T00:00:00Z');

    const seed = (values: RunValues) => seedRun(orgId, agentId, { queuedAt: early, finishedAt: first, ...values });
    const triage: RunValues = { profile: 'triage', outcome: proposal };
    const narrated: RunValues = { profile: 'narrative', reportRunId: narrative };
    const designed: RunValues = { profile: 'design', reportRunId: design };

    const expected = {
      ticketsTriaged: [
        await seed(triage),
        await seed({ ...triage, status: 'awaiting_approval', finishedAt: last }),
        await seed({ ...triage, finishedAt: last }),
      ],
      narrativesDelivered: [await seed(narrated), await seed({ ...narrated, finishedAt: last })],
      fleetDesignsDelivered: [await seed(designed)],
    };

    // Near misses of tickets triaged.
    await seed({ ...triage, profile: 'full' });
    await seed({ ...triage, status: 'failed' });
    await seed({ ...triage, errorCode: 'model_error' });
    await seed({ ...triage, outcome: {} });
    await seed({ ...triage, status: 'running', finishedAt: null });
    await seed({ ...triage, finishedAt: dayBefore });
    await seed({ ...triage, finishedAt: dayAfter });
    // Near misses of the two that deliver a report.
    for (const delivered of [narrated, designed]) {
      await seed({ ...delivered, profile: 'full' });
      await seed({ ...delivered, status: 'failed' });
      await seed({ ...delivered, status: 'awaiting_approval' });
      await seed({ ...delivered, reportRunId: null });
      await seed({ ...delivered, finishedAt: dayBefore });
      await seed({ ...delivered, finishedAt: dayAfter });
    }

    await rebuildOrgImpactRange(orgId, from, to);
    const stored = await getTestDb().select().from(aiAgentImpactDaily).where(eq(aiAgentImpactDaily.orgId, orgId));
    expect(stored).toHaveLength(3);

    for (const counted of ['ticketsTriaged', 'narrativesDelivered', 'fleetDesignsDelivered'] as const) {
      const page = await list(reader, `limit=50&counted=${counted}&fromDay=${from}&toDay=${to}`);
      expect(ids(page), counted).toEqual([...expected[counted]].sort());
      expect(page.data.length, counted).toBe(stored.reduce((sum, day) => sum + day[counted], 0));
    }
  });

  runDb('finds a run by the verdict its row shows, and by having none', async () => {
    const reader = await createReader();
    const orgId = reader.env.organization.id;
    const agentId = await seedAgent(orgId, reader.env.user.id);
    const partial = await seedRun(orgId, agentId, { outcome: { runVerdict: 'partial' } });
    const noAction = await seedRun(orgId, agentId, { outcome: { runVerdict: 'no_action' } });
    // Stored as "no action", shown as none: the run failed before it reviewed anything.
    const failed = await seedRun(orgId, agentId, { status: 'failed', outcome: { runVerdict: 'no_action' } });
    const queued = await seedRun(orgId, agentId, { status: 'queued' });

    const nothing = await list(reader, 'verdict=no_action');
    expect(nothing.data).toEqual([expect.objectContaining({ id: noAction, runVerdict: 'no_action' })]);

    const none = await list(reader, 'verdict=none');
    expect(ids(none)).toEqual([failed, queued].sort());
    expect(none.data.map((run) => run.runVerdict)).toEqual([null, null]);

    expect(ids(await list(reader, 'verdict=partial,none'))).toEqual([partial, failed, queued].sort());
    expect(ids(await list(reader, 'verdict=remediated'))).toEqual([]);
  });

  runDb('narrows by trigger and by time, the start included and the end not', async () => {
    const reader = await createReader();
    const orgId = reader.env.organization.id;
    const agentId = await seedAgent(orgId, reader.env.user.id);
    const at = (iso: string, triggerKind: 'alert' | 'ticket' | 'schedule' = 'alert') =>
      seedRun(orgId, agentId, { queuedAt: new Date(iso), triggerKind });
    await at('2026-08-09T23:59:59.999Z');
    const start = await at('2026-08-10T00:00:00.000Z');
    const middle = await at('2026-08-10T12:00:00.000Z', 'ticket');
    const scheduled = await at('2026-08-10T13:00:00.000Z', 'schedule');
    await at('2026-08-11T00:00:00.000Z');

    const range = 'queuedFrom=2026-08-10T00:00:00Z&queuedTo=2026-08-11T00:00:00Z';
    expect(ids(await list(reader, range))).toEqual([start, middle, scheduled].sort());
    // The same end, written in another zone.
    expect(ids(await list(reader, 'queuedFrom=2026-08-10T00:00:00Z&queuedTo=2026-08-11T02:00:00%2B02:00')))
      .toEqual([start, middle, scheduled].sort());
    expect(ids(await list(reader, `${range}&triggerKind=alert,ticket`))).toEqual([start, middle].sort());
  });

  runDb('goes on to page two of a filtered list without a gap or a repeat', async () => {
    const reader = await createReader();
    const orgId = reader.env.organization.id;
    const agentId = await seedAgent(orgId, reader.env.user.id);
    const wanted: string[] = [];
    for (let i = 0; i < 7; i++) {
      // Pairs share their time, so the id has to break the tie.
      const queuedAt = new Date(Date.UTC(2026, 7, 10, 0, Math.floor(i / 2)));
      wanted.push(await seedRun(orgId, agentId, { queuedAt, triggerKind: 'ticket', outcome: { runVerdict: 'partial' } }));
      await seedRun(orgId, agentId, { queuedAt, triggerKind: 'alert', outcome: { runVerdict: 'partial' } });
      await seedRun(orgId, agentId, { queuedAt, triggerKind: 'ticket' });
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: Page = await list(
        reader,
        `limit=3&triggerKind=ticket&verdict=partial${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      seen.push(...page.data.map((run) => run.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(7);
    expect([...seen].sort()).toEqual([...wanted].sort());
  });

  runDb('answers for a device the caller may not see as for one that does not exist', async () => {
    const reader = await createReader();
    const orgId = reader.env.organization.id;
    const agentId = await seedAgent(orgId, reader.env.user.id);
    const mine = await seedDevice(orgId, reader.env.site.id);
    const otherSite = await createSite({ orgId });
    const elsewhere = await seedDevice(orgId, otherSite.id);
    const foreignOrg = await createOrganization({ partnerId: reader.env.partner.id });
    const foreignSite = await createSite({ orgId: foreignOrg.id });
    const foreign = await seedDevice(foreignOrg.id, foreignSite.id);

    const onMine = await seedRun(orgId, agentId, { deviceId: mine });
    const onElsewhere = await seedRun(orgId, agentId, { deviceId: elsewhere });
    await seedRun(orgId, agentId);
    await seedRun(foreignOrg.id, await seedAgent(foreignOrg.id, reader.env.user.id), { deviceId: foreign });
    // A run of this organization on a device that belongs to the other one now.
    await seedRun(orgId, agentId, { deviceId: foreign });

    const empty = { data: [], nextCursor: null };
    expect(ids(await list(reader, `deviceId=${mine}`))).toEqual([onMine]);
    expect(ids(await list(reader, `deviceId=${elsewhere}`))).toEqual([onElsewhere]);
    expect(await list(reader, `deviceId=${randomUUID()}`)).toEqual(empty);
    expect(await list(reader, `deviceId=${foreign}`)).toEqual(empty);

    await getTestDb().update(organizationUsers).set({ siteIds: [reader.env.site.id] }).where(and(
      eq(organizationUsers.userId, reader.env.user.id),
      eq(organizationUsers.orgId, orgId),
    ));
    await clearPermissionCache(reader.env.user.id);
    expect(ids(await list(reader, `deviceId=${mine}`))).toEqual([onMine]);
    expect(await list(reader, `deviceId=${elsewhere}`)).toEqual(empty);
  });

  runDb('keeps a device to the organization that is asked for', async () => {
    const reader = await createReader('partner');
    const orgId = reader.env.organization.id;
    const other = await createOrganization({ partnerId: reader.env.partner.id });
    const otherSite = await createSite({ orgId: other.id });
    const device = await seedDevice(other.id, otherSite.id);
    const agent = await seedAgent(other.id, reader.env.user.id);
    const run = await seedRun(other.id, agent, { deviceId: device });
    await seedRun(other.id, agent);

    expect(ids(await list(reader, `deviceId=${device}`))).toEqual([run]);
    expect(ids(await list(reader, `deviceId=${device}&orgId=${other.id}`))).toEqual([run]);
    expect(await list(reader, `deviceId=${device}&orgId=${orgId}`)).toEqual({ data: [], nextCursor: null });
  });
});
