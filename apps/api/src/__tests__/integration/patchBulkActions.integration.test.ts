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
import { eq, inArray, sql } from 'drizzle-orm';
import { DEVICE_BULK_ACTIONS } from '@breeze/shared';
import {
  deviceCommands, deviceGroupMemberships, deviceGroups, devicePatches, devices, organizationUsers, patchApprovals, patchJobs, patches, patchPolicies,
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

/**
 * #14586: "Included: N" on the all-matching Install, the ticked-row gate (the
 * patch projection's `installable`) and the install itself must take the same
 * devices. The install's rule is the truth: a machine-wide `pending` row whose
 * latest manual decision by the device's partner, in any ring, is an approval.
 * The list is read under an update ring on purpose: the install ignores rings.
 */
describe('one rule decides which devices an install takes (#14586)', () => {
  async function decide(partnerId: string, patchId: string, status: 'approved' | 'rejected' | 'pending', ringId: string | null, at: string) {
    await getTestDb().insert(patchApprovals).values({
      partnerId, patchId, ringId, status, approvedAt: new Date(), updatedAt: sql`${at}::timestamp`,
    });
  }

  async function ring(partnerId: string): Promise<string> {
    const [row] = await getTestDb().insert(patchPolicies).values({ partnerId, kind: 'ring', name: `Ring ${randomUUID().slice(0, 6)}` })
      .returning({ id: patchPolicies.id });
    return row!.id;
  }

  async function resolveInstall(caller: Caller, query: Record<string, unknown>) {
    const res = await caller.post({ query, excluded: [], action: 'patch-install' }, '/query/targets');
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    return res.json() as Promise<{ eligibleIds: string[]; eligibleCount: number; skipped: Record<string, number> }>;
  }

  async function preflightInstall(caller: Caller, query: Record<string, unknown>): Promise<number> {
    const res = await caller.post({ query, excluded: [], countOnly: true, actions: ['patch-install'] }, '/query/targets');
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { counts: Record<string, { eligible: number }> }).counts['patch-install']!.eligible;
  }

  async function installableRows(caller: Caller, query: Record<string, unknown>): Promise<Set<string>> {
    const res = await caller.post(query);
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    const body = await res.json() as { data: Array<{ id: string; projections?: { patch?: { installable?: boolean } } }> };
    return new Set(body.data.filter((row) => row.projections?.patch?.installable === true).map((row) => row.id));
  }

  runDb('the all-matching count, the ticked-row flag and the install name the same devices', async () => {
    const f = await seedTwoPartners();
    const [ringA, ringB] = [await ring(f.p1.id), await ring(f.p1.id)];
    const at = { site: f.p1.siteA1, orgId: f.p1.orgA };
    const [
      approvedMachine, approvedNullScope, onlyUnapproved, onlyRejected, approvedThenRejected, rejectedThenApproved,
      otherRingOnly, onlyUserScoped, notPending, sameMillisecond, nothing, removed,
      laterUndecided, rowOfSiblingOrg, oneOfTwoApproved, userApprovedMachineNot,
    ] = await insertDevices(Array.from({ length: 16 }, (_, i) => ({
      orgId: at.orgId, siteId: at.site, status: i === 11 ? 'decommissioned' as const : 'online' as const,
    })));
    const [ok, none, rej, ar, ra, otherRing, tie, undecided] = await Promise.all(Array.from({ length: 8 }, () => catalogPatch()));
    await decide(f.p1.id, ok!, 'approved', null, '2026-12-01 10:00:00');
    // A newer row that is neither an approval nor a decline is not a decision.
    await decide(f.p1.id, undecided!, 'approved', null, '2026-12-01 10:00:00');
    await decide(f.p1.id, undecided!, 'pending', ringA, '2026-12-03 10:00:00');
    await decide(f.p1.id, rej!, 'rejected', null, '2026-12-01 10:00:00');
    // Approved in a ring, then declined partner-wide: the decline is newer.
    await decide(f.p1.id, ar!, 'approved', ringA, '2026-12-01 10:00:00');
    await decide(f.p1.id, ar!, 'rejected', null, '2026-12-02 10:00:00');
    // Declined partner-wide, then approved in another ring: the approval is newer.
    await decide(f.p1.id, ra!, 'rejected', null, '2026-12-01 10:00:00');
    await decide(f.p1.id, ra!, 'approved', ringB, '2026-12-02 10:00:00');
    // Approved only in a ring the list does not show.
    await decide(f.p1.id, otherRing!, 'approved', ringB, '2026-12-01 10:00:00');
    // The same millisecond: the install reads it as a tie, and a tie is a decline.
    await decide(f.p1.id, tie!, 'rejected', null, '2026-12-01 10:00:00.000100');
    await decide(f.p1.id, tie!, 'approved', ringA, '2026-12-01 10:00:00.000900');
    // Another partner's approval approves nothing here.
    await decide(f.p2.id, none!, 'approved', null, '2026-12-01 10:00:00');

    await pending(approvedMachine!, at.orgId, ok!);
    await pending(approvedNullScope!, at.orgId, ok!, null);
    await pending(onlyUnapproved!, at.orgId, none!);
    await pending(onlyRejected!, at.orgId, rej!);
    await pending(approvedThenRejected!, at.orgId, ar!);
    await pending(rejectedThenApproved!, at.orgId, ra!);
    await pending(otherRingOnly!, at.orgId, otherRing!);
    await pending(onlyUserScoped!, at.orgId, ok!, 'user');
    await getTestDb().insert(devicePatches).values({ deviceId: notPending!, orgId: at.orgId, patchId: ok!, status: 'installed', scope: 'machine' });
    await pending(sameMillisecond!, at.orgId, tie!);
    await pending(removed!, at.orgId, ok!);
    await pending(laterUndecided!, at.orgId, undecided!);
    // The install reads the device's pending rows whatever organization a row names.
    await pending(rowOfSiblingOrg!, f.p1.orgB, ok!);
    // One approved pending patch is enough; a per-user approval never is.
    await pending(oneOfTwoApproved!, at.orgId, none!);
    await pending(oneOfTwoApproved!, at.orgId, ok!);
    await pending(userApprovedMachineNot!, at.orgId, ok!, 'user');
    await pending(userApprovedMachineNot!, at.orgId, none!);

    const takes = new Set([approvedMachine, approvedNullScope, rejectedThenApproved, otherRingOnly, laterUndecided, rowOfSiblingOrg, oneOfTwoApproved]);
    const live = [approvedMachine, approvedNullScope, onlyUnapproved, onlyRejected, approvedThenRejected, rejectedThenApproved,
      otherRingOnly, onlyUserScoped, notPending, sameMillisecond, nothing, laterUndecided, rowOfSiblingOrg, oneOfTwoApproved,
      userApprovedMachineNot];
    const query = listQuery({ includeDecommissioned: true, include: [{ name: 'patch', args: { ringId: ringA } }] });

    const partner = await partnerCaller(f.p1.id);
    const matching = await resolveInstall(partner, query);
    expect(new Set(matching.eligibleIds)).toEqual(takes);
    expect(matching.eligibleCount).toBe(takes.size);
    expect(matching.skipped).toEqual({ noApprovedPatches: live.length - takes.size, decommissioned: 1 });
    expect(await preflightInstall(partner, query)).toBe(takes.size);

    expect(await installableRows(partner, query)).toEqual(takes);

    const installed = await install(await patchCaller({ partnerId: f.p1.id }), [...live, removed].map((id) => id!));
    expect(new Set(installed.results.filter((r) => r.outcome === 'queued').map((r) => r.deviceId))).toEqual(takes);
  });

  runDb('a caller limited to some sites counts only the devices of those sites, which its install then takes', async () => {
    const f = await seedTwoPartners();
    // The second device, in the caller's site, has nothing to install.
    const [inSiteYes, , otherSiteYes] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
    ]);
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await pending(inSiteYes!, f.p1.orgA, patchId);
    await pending(otherSiteYes!, f.p1.orgA, patchId);

    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const query = listQuery({ include: [{ name: 'patch', args: {} }] });
    const matching = await resolveInstall(siteUser, query);
    expect(matching).toMatchObject({ eligibleIds: [inSiteYes], eligibleCount: 1, skipped: { noApprovedPatches: 1 } });
    expect(await preflightInstall(siteUser, query)).toBe(1);
    expect(await installableRows(siteUser, query)).toEqual(new Set([inSiteYes]));
    const siteInstaller = await patchCaller({ partnerId: f.p1.id, orgId: f.p1.orgA, siteIds: [f.p1.siteA1] });
    const queued = (await install(siteInstaller, [inSiteYes!, otherSiteYes!])).results.filter((r) => r.outcome === 'queued');
    expect(queued.map((r) => r.deviceId)).toEqual([inSiteYes]);

    // A caller of the whole organization counts and installs both.
    const orgUser = await orgCaller(f.p1.id, f.p1.orgA);
    const both = new Set([inSiteYes, otherSiteYes]);
    expect(new Set((await resolveInstall(orgUser, query)).eligibleIds)).toEqual(both);
    expect(await installableRows(orgUser, query)).toEqual(both);
    const orgInstalled = await install(await patchCaller({ partnerId: f.p1.id, orgId: f.p1.orgA }), [...both].map((id) => id!));
    expect(new Set(orgInstalled.results.filter((r) => r.outcome === 'queued').map((r) => r.deviceId))).toEqual(both);

    // Moved into the caller's site, the device counts from its current site.
    await getTestDb().update(devices).set({ siteId: f.p1.siteA1 }).where(eq(devices.id, otherSiteYes!));
    expect(new Set((await resolveInstall(siteUser, query)).eligibleIds)).toEqual(new Set([inSiteYes, otherSiteYes]));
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
    // Each has something to install, so only scope and status decide (#14586).
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    for (const [deviceId, orgId] of [[a1!, f.p1.orgA], [a2!, f.p1.orgA], [removed!, f.p1.orgA], [b1!, f.p1.orgB]] as const) {
      await pending(deviceId, orgId, patchId);
    }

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
    const ids = await insertDevices(Array.from({ length: 101 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1 })));
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await getTestDb().insert(devicePatches).values(ids.map((deviceId) => ({ deviceId, orgId: f.p1.orgA, patchId, status: 'pending' as const })));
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
    const patchId = await catalogPatch();
    await approve(f.p1.id, patchId);
    await pending(withPending!, f.p1.orgA, patchId);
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
