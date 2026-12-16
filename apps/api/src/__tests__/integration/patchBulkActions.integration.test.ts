/**
 * Patch scan and patch install as server-resolved bulk actions (feature
 * #13852, W6a2): "select all matching" resolves `patch-scan` and
 * `patch-install` through `POST /devices/query/targets`, and
 * `POST /patches/install` queues an install on up to 100 devices through the
 * patch job mechanism. Real Postgres as `breeze_app`, through the real auth
 * middleware and RLS context.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { DEVICE_BULK_ACTIONS } from '@breeze/shared';
import {
  deviceCommands, deviceGroupMemberships, deviceGroups, devicePatches, organizationUsers, patchApprovals, patchJobs, patches,
} from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { withSystemDbAccessContext } from '../../db';
import { planBulkPatchInstall } from '../../services/patchBulkInstall';
import { insertDevices, listQuery, partnerCaller, orgCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

// The enqueue is BullMQ; the job row must be committed and readable from
// another connection by the time it is called.
const enqueued = vi.hoisted(() => [] as Array<{ jobId: string; committed: boolean }>);
const enqueueFailures = vi.hoisted(() => ({ remaining: 0 }));
vi.mock('../../jobs/patchJobExecutor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../jobs/patchJobExecutor')>();
  return {
    ...actual,
    enqueuePatchJob: vi.fn(async (jobId: string) => {
      if (enqueueFailures.remaining > 0) {
        enqueueFailures.remaining -= 1;
        throw new Error('queue unavailable');
      }
      const { getTestDb: testDb } = await import('./setup');
      const { patchJobs: jobs } = await import('../../db/schema');
      const { eq: equals } = await import('drizzle-orm');
      const rows = await testDb().select({ id: jobs.id }).from(jobs).where(equals(jobs.id, jobId));
      enqueued.push({ jobId, committed: rows.length === 1 });
    }),
  };
});

const { patchRoutes } = await import('../../routes/patches');
const { __testOnly: executor } = await import('../../jobs/patchJobExecutor');

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/api/v1/patches', patchRoutes);

interface PatchCaller {
  userId: string;
  post(path: string, body: unknown): Promise<Response>;
}

async function patchCaller(opts: {
  partnerId: string;
  orgId?: string;
  siteIds?: string[];
  permissions?: Array<{ resource: string; action: string }>;
}): Promise<PatchCaller> {
  const scope = opts.orgId ? 'organization' : 'partner';
  const user = await createUser({ partnerId: opts.partnerId, orgId: opts.orgId, email: `patch-bulk-${randomUUID()}@example.com` });
  const role = opts.orgId
    ? await createRole({ scope: 'organization', orgId: opts.orgId })
    : await createRole({ scope: 'partner', partnerId: opts.partnerId });
  await grantRolePermissions(role.id, opts.permissions ?? [{ resource: '*', action: '*' }]);
  if (opts.orgId) {
    await assignUserToOrganization(user.id, opts.orgId, role.id);
    if (opts.siteIds) await getTestDb().update(organizationUsers).set({ siteIds: opts.siteIds }).where(eq(organizationUsers.userId, user.id));
  } else {
    await assignUserToPartner(user.id, opts.partnerId, role.id, 'all');
  }
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: opts.orgId ?? null, partnerId: opts.partnerId,
    scope, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return {
    userId: user.id,
    post: async (path, body) => app.request(`/api/v1/patches${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  };
}

async function catalogPatch(): Promise<string> {
  const [row] = await getTestDb().insert(patches).values({
    source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'bulk install patch', severity: 'critical',
    category: 'security', releaseDate: '2020-01-01', requiresReboot: false,
  }).returning({ id: patches.id });
  return row!.id;
}

async function pending(deviceId: string, orgId: string, patchId: string, scope: 'machine' | 'user' | null = 'machine') {
  // As a device reports it: its own title, severity and category.
  await getTestDb().insert(devicePatches).values({
    deviceId, orgId, patchId, status: 'pending', scope,
    reportedTitle: 'Security update', reportedSeverity: 'critical', reportedCategory: 'security',
  });
}

async function approve(partnerId: string, patchId: string, status: 'approved' | 'rejected' = 'approved') {
  await getTestDb().insert(patchApprovals).values({ partnerId, patchId, ringId: null, status, approvedAt: new Date() });
}

interface InstallBody {
  success: boolean;
  jobs: Array<{ jobId: string; orgId: string; deviceCount: number; patchCount: number; enqueued: boolean }>;
  results: Array<{ deviceId: string; outcome: 'queued' | 'skipped'; reason?: string; jobId?: string; patchCount?: number; enqueued?: boolean }>;
  error?: string;
}

async function install(caller: PatchCaller, deviceIds: string[]): Promise<InstallBody> {
  const res = await caller.post('/install', { deviceIds });
  if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
  return res.json() as Promise<InstallBody>;
}

const outcomeOf = (body: InstallBody, deviceId: string) => body.results.find((r) => r.deviceId === deviceId);

async function jobsFor(ids: string[]) {
  if (ids.length === 0) return [];
  return getTestDb().select().from(patchJobs).where(inArray(patchJobs.id, ids));
}

beforeEach(() => {
  enqueued.length = 0;
  enqueueFailures.remaining = 0;
});

describe('POST /patches/install', () => {
  runDb('one job per organization, each naming only that organization\'s approved pending patches, enqueued after commit', async () => {
    const f = await seedTwoPartners();
    const [a1, a2] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const [b1] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const [p1, p2, p3, unapproved] = [await catalogPatch(), await catalogPatch(), await catalogPatch(), await catalogPatch()];
    for (const patchId of [p1, p2, p3]) await approve(f.p1.id, patchId);
    await pending(a1!, f.p1.orgA, p1);
    await pending(a1!, f.p1.orgA, unapproved);
    await pending(a2!, f.p1.orgA, p2);
    await pending(b1!, f.p1.orgB, p3);

    const caller = await patchCaller({ partnerId: f.p1.id });
    const body = await install(caller, [a1!, a2!, b1!]);

    expect(body.success).toBe(true);
    expect(body.jobs).toHaveLength(2);
    const rows = await jobsFor(body.jobs.map((j) => j.jobId));
    const byOrg = new Map(rows.map((row) => [row.orgId, row]));
    const jobA = byOrg.get(f.p1.orgA)!;
    const jobB = byOrg.get(f.p1.orgB)!;
    expect(new Set((jobA.targets as { deviceIds: string[] }).deviceIds)).toEqual(new Set([a1, a2]));
    expect(new Set((jobA.patches as { patchIds: string[] }).patchIds)).toEqual(new Set([p1, p2]));
    expect((jobB.patches as { patchIds: string[] }).patchIds).toEqual([p3]);
    for (const job of [jobA, jobB]) {
      expect(job.createdBy).toBe(caller.userId);
      expect(job.status).toBe('scheduled');
      expect(job.configPolicyId).toBeNull();
      expect((job.targets as { deployment?: { rebootPolicy?: string } }).deployment?.rebootPolicy).toBe('never');
      expect(job.devicesTotal).toBe((job.targets as { deviceIds: string[] }).deviceIds.length);
    }
    expect(outcomeOf(body, a1!)).toMatchObject({ outcome: 'queued', jobId: jobA.id, patchCount: 1 });
    expect(outcomeOf(body, b1!)).toMatchObject({ outcome: 'queued', jobId: jobB.id, patchCount: 1 });
    expect(enqueued.map((e) => e.jobId).sort()).toEqual([jobA.id, jobB.id].sort());
    expect(enqueued.every((e) => e.committed)).toBe(true);
  });

  runDb('the patch job executor installs on each device only that device\'s own approved pending patches', async () => {
    const f = await seedTwoPartners();
    const [first, second] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'offline' }, { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'offline' },
    ]);
    const [shared, onlyFirst] = [await catalogPatch(), await catalogPatch()];
    await approve(f.p1.id, shared);
    await approve(f.p1.id, onlyFirst);
    await pending(first!, f.p1.orgA, shared);
    await pending(first!, f.p1.orgA, onlyFirst);
    await pending(second!, f.p1.orgA, shared);

    const body = await install(await patchCaller({ partnerId: f.p1.id }), [first!, second!]);
    const jobId = body.jobs[0]!.jobId;
    await getTestDb().update(patchJobs).set({ status: 'running', startedAt: new Date() }).where(eq(patchJobs.id, jobId));
    for (const deviceId of [first!, second!]) {
      await executor.processExecuteDevice({ type: 'execute-patch-job-device', patchJobId: jobId, deviceId, orgId: f.p1.orgA });
    }
    const commands = await getTestDb().select().from(deviceCommands)
      .where(inArray(deviceCommands.deviceId, [first!, second!]));
    const installed = new Map(commands.filter((c) => c.type === 'install_patches')
      .map((c) => [c.deviceId, [...(c.payload as { patchIds: string[] }).patchIds].sort()]));
    expect(installed.get(first!)).toEqual([shared, onlyFirst].sort());
    expect(installed.get(second!)).toEqual([shared]);
  });

  runDb('a device with only an unapproved, rejected or per-user patch is skipped and no job names those patches', async () => {
    const f = await seedTwoPartners();
    const [onlyUnapproved, onlyRejected, onlyUser, ok] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const [unapproved, rejected, userScoped, good] = [await catalogPatch(), await catalogPatch(), await catalogPatch(), await catalogPatch()];
    await approve(f.p1.id, rejected, 'rejected');
    await approve(f.p1.id, userScoped);
    await approve(f.p1.id, good);
    // Another partner's approval never approves a patch for this partner's devices.
    await approve(f.p2.id, unapproved);
    await pending(onlyUnapproved!, f.p1.orgA, unapproved);
    await pending(onlyRejected!, f.p1.orgA, rejected);
    await pending(onlyUser!, f.p1.orgA, userScoped, 'user');
    await pending(ok!, f.p1.orgA, good, null);

    const body = await install(await patchCaller({ partnerId: f.p1.id }), [onlyUnapproved!, onlyRejected!, onlyUser!, ok!]);
    for (const id of [onlyUnapproved!, onlyRejected!, onlyUser!]) {
      expect(outcomeOf(body, id), id).toMatchObject({ outcome: 'skipped', reason: 'noApprovedPatches' });
    }
    expect(outcomeOf(body, ok!)).toMatchObject({ outcome: 'queued' });
    const [job] = await jobsFor(body.jobs.map((j) => j.jobId));
    expect((job!.patches as { patchIds: string[] }).patchIds).toEqual([good]);
    expect((job!.targets as { deviceIds: string[] }).deviceIds).toEqual([ok]);
  });

  runDb('nothing to install answers success false and creates no job', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await pending(device!, f.p1.orgA, await catalogPatch());
    const body = await install(await patchCaller({ partnerId: f.p1.id }), [device!]);
    expect(body).toMatchObject({ success: false, jobs: [] });
    expect(outcomeOf(body, device!)).toMatchObject({ outcome: 'skipped', reason: 'noApprovedPatches' });
    expect(enqueued).toEqual([]);
  });

  runDb('devices outside the caller\'s organization or partner are notFound; outside its sites, siteDenied', async () => {
    const f = await seedTwoPartners();
    const [inSite, otherSite] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 }]);
    const [otherOrg] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const [otherPartner] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1 }]);
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await approve(f.p2.id, patchId);
    for (const [deviceId, orgId] of [[inSite!, f.p1.orgA], [otherSite!, f.p1.orgA], [otherOrg!, f.p1.orgB], [otherPartner!, f.p2.orgC]] as const) {
      await pending(deviceId, orgId, patchId);
    }

    const siteUser = await patchCaller({ partnerId: f.p1.id, orgId: f.p1.orgA, siteIds: [f.p1.siteA1] });
    const body = await install(siteUser, [inSite!, otherSite!, otherOrg!, otherPartner!, randomUUID()]);
    expect(outcomeOf(body, inSite!)).toMatchObject({ outcome: 'queued' });
    expect(outcomeOf(body, otherSite!)).toMatchObject({ outcome: 'skipped', reason: 'siteDenied' });
    expect(outcomeOf(body, otherOrg!)).toMatchObject({ outcome: 'skipped', reason: 'notFound' });
    expect(outcomeOf(body, otherPartner!)).toMatchObject({ outcome: 'skipped', reason: 'notFound' });
    const [job] = await jobsFor(body.jobs.map((j) => j.jobId));
    expect((job!.targets as { deviceIds: string[] }).deviceIds).toEqual([inSite]);

    const noSites = await patchCaller({ partnerId: f.p1.id, orgId: f.p1.orgA, siteIds: [] });
    const none = await install(noSites, [inSite!]);
    expect(none).toMatchObject({ success: false, jobs: [] });
    expect(outcomeOf(none, inSite!)).toMatchObject({ outcome: 'skipped', reason: 'siteDenied' });
  });

  runDb('a decommissioned device is skipped; a repeated id is judged once', async () => {
    const f = await seedTwoPartners();
    const [removed, live] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await pending(removed!, f.p1.orgA, patchId);
    await pending(live!, f.p1.orgA, patchId);
    const body = await install(await patchCaller({ partnerId: f.p1.id }), [removed!, live!, live!.toUpperCase()]);
    expect(body.results).toHaveLength(2);
    expect(outcomeOf(body, removed!)).toMatchObject({ outcome: 'skipped', reason: 'decommissioned' });
    expect(outcomeOf(body, live!)).toMatchObject({ outcome: 'queued' });
  });

  runDb('a job that fails to enqueue stays scheduled and its devices say so; the other organization\'s job still starts', async () => {
    const f = await seedTwoPartners();
    const [a1] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [b1] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await pending(a1!, f.p1.orgA, patchId);
    await pending(b1!, f.p1.orgB, patchId);
    enqueueFailures.remaining = 1;

    const body = await install(await patchCaller({ partnerId: f.p1.id }), [a1!, b1!]);
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/1 of 2/);
    const failedJob = body.jobs.find((j) => !j.enqueued)!;
    const startedJob = body.jobs.find((j) => j.enqueued)!;
    expect(failedJob).toBeDefined();
    expect(startedJob).toBeDefined();
    expect(enqueued.map((e) => e.jobId)).toEqual([startedJob.jobId]);
    const [row] = await jobsFor([failedJob.jobId]);
    expect(row!.status).toBe('scheduled');
    for (const result of body.results) {
      expect(result.outcome).toBe('queued');
      expect(result.enqueued, result.deviceId).toBe(result.jobId === startedJob.jobId);
    }
  });

  runDb('approvals are read per partner: each organization\'s job names only its own partner\'s approved patches', async () => {
    const f = await seedTwoPartners();
    const [p1Device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [p2Device] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1 }]);
    const [onlyP1, onlyP2] = [await catalogPatch(), await catalogPatch()];
    await approve(f.p1.id, onlyP1);
    await approve(f.p2.id, onlyP2);
    for (const deviceId of [p1Device!]) { await pending(deviceId, f.p1.orgA, onlyP1); await pending(deviceId, f.p1.orgA, onlyP2); }
    for (const deviceId of [p2Device!]) { await pending(deviceId, f.p2.orgC, onlyP1); await pending(deviceId, f.p2.orgC, onlyP2); }

    // A system-scope plan spans both partners.
    const plan = await withSystemDbAccessContext(() => planBulkPatchInstall([
      { id: p1Device!, orgId: f.p1.orgA, status: 'online' },
      { id: p2Device!, orgId: f.p2.orgC, status: 'online' },
    ]));
    const byOrg = new Map(plan.jobs.map((job) => [job.orgId, job]));
    expect(byOrg.get(f.p1.orgA)!.patchIds).toEqual([onlyP1]);
    expect(byOrg.get(f.p2.orgC)!.patchIds).toEqual([onlyP2]);
  });

  runDb('a caller without devices:execute is refused before anything is read', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    // Installable, so a missing gate would create a job.
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await pending(device!, f.p1.orgA, patchId);
    const readOnly = await patchCaller({ partnerId: f.p1.id, permissions: [{ resource: 'devices', action: 'read' }] });
    const res = await readOnly.post('/install', { deviceIds: [device] });
    expect(res.status).toBe(403);
    expect(await getTestDb().select().from(patchJobs).where(eq(patchJobs.orgId, f.p1.orgA))).toEqual([]);
  });

  runDb('install refuses 101 ids and accepts 100; scan refuses 501 and accepts 500', async () => {
    const f = await seedTwoPartners();
    const caller = await patchCaller({ partnerId: f.p1.id });
    const ids = (n: number) => Array.from({ length: n }, () => randomUUID());
    const refused = await caller.post('/install', { deviceIds: ids(101) });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain('at most 100 devices');
    expect((await caller.post('/install', { deviceIds: ids(100) })).status).toBe(200);
    expect((await caller.post('/scan', { deviceIds: ids(501) })).status).toBe(400);
    expect((await caller.post('/scan', { deviceIds: ids(500) })).status).not.toBe(400);
  });
});

describe('POST /devices/query/targets resolves patch scan and patch install', () => {
  async function resolve(caller: Caller, body: Record<string, unknown>) {
    const res = await caller.post(body, '/query/targets');
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ eligibleIds: string[]; eligibleCount: number; maxTargets: number; overCap: boolean; skipped: Record<string, number>; deviceReportedFields: string[] }>;
  }

  runDb('organization, site and group scope limit the resolved set; decommissioned devices are skipped', async () => {
    const f = await seedTwoPartners();
    const [a1, a2, removed] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
    ]);
    const [b1] = await insertDevices([{ orgId: f.p1.orgB, siteId: f.p1.siteB1 }]);
    await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1 }]);

    for (const action of ['patch-scan', 'patch-install'] as const) {
      const partner = await partnerCaller(f.p1.id);
      const all = await resolve(partner, { query: listQuery({ includeDecommissioned: true }), excluded: [], action });
      expect(new Set(all.eligibleIds), action).toEqual(new Set([a1, a2, b1]));
      expect(all, action).toMatchObject({ maxTargets: DEVICE_BULK_ACTIONS[action].maxTargets, skipped: { decommissioned: 1 } });
      expect(all.eligibleIds).not.toContain(removed);

      const orgScoped = await resolve(await orgCaller(f.p1.id, f.p1.orgA), { query: listQuery(), excluded: [], action });
      expect(new Set(orgScoped.eligibleIds), action).toEqual(new Set([a1, a2]));

      const siteScoped = await resolve(await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), { query: listQuery(), excluded: [], action });
      expect(siteScoped.eligibleIds, action).toEqual([a1]);

      const [group] = await getTestDb().insert(deviceGroups).values({ orgId: f.p1.orgA, name: `Static ${randomUUID().slice(0, 6)}` }).returning({ id: deviceGroups.id });
      await getTestDb().insert(deviceGroupMemberships).values({ deviceId: a2!, groupId: group!.id, orgId: f.p1.orgA });
      const grouped = await resolve(partner, { query: listQuery({ scope: { groupIds: [group!.id] } }), excluded: [], action });
      expect(grouped.eligibleIds, action).toEqual([a2]);
    }
  });

  runDb('a matching set above 100 is over the cap for install and within it for scan', async () => {
    const f = await seedTwoPartners();
    await insertDevices(Array.from({ length: 101 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1 })));
    const partner = await partnerCaller(f.p1.id);
    expect(await resolve(partner, { query: listQuery(), excluded: [], action: 'patch-install' }))
      .toMatchObject({ eligibleIds: [], eligibleCount: 101, maxTargets: 100, overCap: true });
    const scan = await resolve(partner, { query: listQuery(), excluded: [], action: 'patch-scan' });
    expect(scan).toMatchObject({ eligibleCount: 101, maxTargets: 500, overCap: false });
    expect(scan.eligibleIds).toHaveLength(101);
  });

  runDb('a set chosen by a device-reported patch filter names that field for the confirmation', async () => {
    const f = await seedTwoPartners();
    const [withPending, clean] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await pending(withPending!, f.p1.orgA, await catalogPatch());
    const partner = await partnerCaller(f.p1.id);
    const query = listQuery({
      include: [{ name: 'patch', args: {} }],
      filter: { operator: 'AND', conditions: [{ field: 'patch.pending', operator: 'greaterThan', value: 0 }] },
    });
    const result = await resolve(partner, { query, excluded: [], action: 'patch-install' });
    expect(result.eligibleIds).toEqual([withPending]);
    expect(result.eligibleIds).not.toContain(clean);
    expect(result.deviceReportedFields).toEqual(['patch.pending']);
  });
});
