/**
 * The `patch` projection of `POST /devices/query` (feature #13852 W6a) against
 * real Postgres as `breeze_app`, through the real auth middleware and request
 * RLS context: one row per device, the count buckets, the severity overlay,
 * the ring, images, a device moved between organizations, sort keys, every
 * filter field against the projection's own values, the list's scope and
 * exclusions, and agreement with `GET /patches/compliance`.
 *
 * Run:
 *   pnpm test-stack up
 *   npx vitest run --config vitest.integration.config.ts src/__tests__/integration/deviceListPatchProjection.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import type { DeviceListQueryInput } from '@breeze/shared';
import {
  deviceCommands,
  devicePatches,
  devices,
  deviceWorkloads,
  patchApprovals,
  patches,
  patchJobResults,
  patchJobs,
  patchPolicies,
} from '../../db/schema';
import { runOutsideDbContext, SYSTEM_DB_ACCESS_CONTEXT, withDbAccessContext } from '../../db';
import { authMiddleware } from '../../middleware/auth';
import { patchRoutes } from '../../routes/patches';
import { runDeviceListQuery } from '../../services/deviceListQuery/run';
import type { DeviceListAuth } from '../../services/deviceListQuery/scope';
import { createAccessToken } from '../../services/jwt';
import { assignUserToPartner, createRole, createUser, grantRolePermissions } from './db-utils';
import { insertDevices, insertNetworkAssets, listQuery, orgCaller, partnerCaller, seedTwoPartners, type Caller } from './deviceListQuery.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Source = 'microsoft' | 'apple' | 'linux' | 'third_party' | 'custom';
type Severity = 'critical' | 'important' | 'moderate' | 'low' | 'unknown';

interface PatchValue {
  pending: number; approved: number; awaitingApproval: number; failed: number;
  critical: number; important: number; os: number; thirdParty: number;
  staleImages: number; compliant: boolean | null; installable: boolean;
  lastInstalledAt: string | null; lastScannedAt: string | null; lastActivity: string | null;
}

const ZERO: PatchValue = {
  pending: 0, approved: 0, awaitingApproval: 0, failed: 0, critical: 0, important: 0, os: 0, thirdParty: 0,
  staleImages: 0, compliant: null, installable: false, lastInstalledAt: null, lastScannedAt: null, lastActivity: null,
};

async function catalogPatch(source: Source = 'microsoft', severity: Severity = 'unknown'): Promise<string> {
  const [row] = await getTestDb().insert(patches).values({
    source, severity, externalId: `${source}:${randomUUID()}`, title: `W6a ${randomUUID().slice(0, 8)}`, osTypes: ['windows'],
  }).returning({ id: patches.id });
  return row!.id;
}

async function devicePatch(opts: {
  deviceId: string; orgId: string; patchId: string;
  status?: 'pending' | 'installed' | 'skipped' | 'missing' | 'failed';
  reportedSeverity?: Severity | null; installedAt?: Date | null; lastCheckedAt?: Date | null;
}) {
  await getTestDb().insert(devicePatches).values({
    deviceId: opts.deviceId, orgId: opts.orgId, patchId: opts.patchId, status: opts.status ?? 'pending',
    reportedSeverity: opts.reportedSeverity ?? null, installedAt: opts.installedAt ?? null, lastCheckedAt: opts.lastCheckedAt ?? null,
  });
}

async function approve(partnerId: string, patchId: string, ringId: string | null = null, status: 'approved' | 'pending' | 'rejected' = 'approved') {
  await getTestDb().insert(patchApprovals).values({ partnerId, patchId, ringId, status, approvedAt: status === 'approved' ? new Date() : null });
}

async function defer(partnerId: string, patchId: string, ringId: string | null, days: number | null) {
  const later = new Date(Date.now() + 60_000);
  await getTestDb().insert(patchApprovals).values({
    partnerId, patchId, ringId, status: 'deferred', updatedAt: later,
    deferUntil: days === null ? null : new Date(Date.now() + days * 86_400_000),
  });
}

async function declineLater(partnerId: string, patchId: string, ringId: string | null) {
  await getTestDb().insert(patchApprovals).values({ partnerId, patchId, ringId, status: 'rejected', updatedAt: new Date(Date.now() + 60_000) });
}

async function ring(partnerId: string, kind: 'ring' | 'legacy' = 'ring'): Promise<string> {
  const [row] = await getTestDb().insert(patchPolicies).values({ partnerId, kind, name: `Ring ${randomUUID().slice(0, 6)}` })
    .returning({ id: patchPolicies.id });
  return row!.id;
}

async function failedJob(jobOrgId: string, deviceId: string, patchId: string, at = new Date(Date.now() - 600_000)) {
  const [job] = await getTestDb().insert(patchJobs).values({ orgId: jobOrgId, name: 'W6a job', status: 'failed', devicesTotal: 1 })
    .returning({ id: patchJobs.id });
  await getTestDb().insert(patchJobResults).values({
    jobId: job!.id, deviceId, patchId, status: 'failed', startedAt: at, completedAt: at, createdAt: at,
  });
}

async function failedCommand(submittedOrgId: string, deviceId: string, patchId: string) {
  const at = new Date(Date.now() - 300_000);
  await getTestDb().insert(deviceCommands).values({
    deviceId, type: 'install_patches', payload: { patchIds: [patchId] }, status: 'failed', createdAt: at, completedAt: at,
    result: { status: 'failed', stdout: JSON.stringify({ results: [{ id: patchId, status: 'failed' }] }) }, submittedOrgId,
  });
}

async function image(deviceId: string, orgId: string, repository: string, tag: string, upstreamStatus: string) {
  await getTestDb().insert(deviceWorkloads).values({
    deviceId, orgId, runtime: 'docker', kind: 'container', workloadId: randomUUID(), name: `${repository}-${randomUUID().slice(0, 4)}`,
    state: 'running', imageRepository: repository, imageTag: tag, upstreamStatus,
  } as typeof deviceWorkloads.$inferInsert);
}

interface PageResult { ids: string[]; total: number | null; patch: Record<string, PatchValue>; status: number; body: unknown }

async function query(caller: Caller, body: Record<string, unknown>): Promise<PageResult> {
  const res = await caller.post(listQuery(body));
  const json = await res.json() as { data?: Array<{ id: string; projections?: { patch?: PatchValue } }>; pagination?: { total: number | null } };
  return {
    status: res.status,
    body: json,
    ids: (json.data ?? []).map((row) => row.id),
    total: json.pagination?.total ?? null,
    patch: Object.fromEntries((json.data ?? []).map((row) => [row.id, row.projections?.patch])) as Record<string, PatchValue>,
  };
}

async function ok(caller: Caller, body: Record<string, unknown>): Promise<PageResult> {
  const result = await query(caller, body);
  if (result.status !== 200) throw new Error(`expected 200, got ${result.status}: ${JSON.stringify(result.body)}`);
  return result;
}

const include = (args: Record<string, unknown> = {}) => [{ name: 'patch', args }];
const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

describe('POST /devices/query: patch projection', () => {
  runDb('one row per device: thirty patch rows are one row, and a device with none has zeros and was not measured', async () => {
    const f = await seedTwoPartners();
    const [busy, none] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'patch-busy' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'patch-none' },
    ]);
    const scanned = new Date('2026-12-01T10:00:00.000Z');
    const installed = new Date('2026-11-20T08:30:00.000Z');
    for (let i = 0; i < 30; i++) {
      const status = i < 12 ? 'pending' : i < 20 ? 'installed' : i < 25 ? 'skipped' : 'missing';
      await devicePatch({
        deviceId: busy!, orgId: f.p1.orgA, patchId: await catalogPatch(), status,
        installedAt: status === 'installed' ? installed : null, lastCheckedAt: scanned,
      });
    }
    const partner = await partnerCaller(f.p1.id);
    const page = await ok(partner, { include: include() });
    expect(page.ids.sort()).toEqual([busy, none].sort());
    expect(page.total).toBe(2);
    expect(page.patch[busy!]).toMatchObject({
      pending: 12, awaitingApproval: 12, approved: 0, failed: 0, os: 12, compliant: false,
      lastInstalledAt: installed.toISOString(), lastScannedAt: scanned.toISOString(), lastActivity: scanned.toISOString(),
    });
    expect(page.patch[none!]).toEqual(ZERO);
    expect((await ok(partner, {})).patch[busy!]).toBeUndefined();
  });

  runDb('buckets partition pending, and a failed approved patch counts only as failed', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [approvedOk, approvedFailed, unapproved, unapprovedFailed] = await Promise.all([catalogPatch(), catalogPatch(), catalogPatch(), catalogPatch()]);
    for (const patchId of [approvedOk!, approvedFailed!, unapproved!, unapprovedFailed!]) {
      await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId });
    }
    await approve(f.p1.id, approvedOk!);
    await approve(f.p1.id, approvedFailed!);
    await failedJob(f.p1.orgA, device!, approvedFailed!);
    await failedCommand(f.p1.orgA, device!, unapprovedFailed!);
    // Another partner's approval of the same patch is not this device's.
    await approve(f.p2.id, unapproved!);

    const value = (await ok(await partnerCaller(f.p1.id), { include: include() })).patch[device!]!;
    expect(value).toMatchObject({ pending: 4, approved: 1, awaitingApproval: 1, failed: 2 });
    expect(value.approved + value.awaitingApproval + value.failed).toBe(value.pending);
  });

  runDb('an approval counts only for the device\'s own partner, also for a system caller who reads every partner\'s', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [ownApproval, foreignApproval] = await Promise.all([catalogPatch(), catalogPatch()]);
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId: ownApproval! });
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId: foreignApproval! });
    await approve(f.p1.id, ownApproval!);
    await approve(f.p2.id, foreignApproval!);
    const auth = {
      scope: 'system', orgId: null, partnerId: null, partnerOrgAccess: null, accessibleOrgIds: null,
      canAccessOrg: () => true, orgCondition: () => undefined,
    } as unknown as DeviceListAuth;
    const page = await runOutsideDbContext(() => withDbAccessContext(SYSTEM_DB_ACCESS_CONTEXT, () => runDeviceListQuery(
      auth, undefined, listQuery({ scope: { orgIds: [f.p1.orgA] }, include: include() }) as DeviceListQueryInput,
    )));
    expect(page.data.map((row) => row.id)).toEqual([device]);
    expect(page.data[0]!.projections?.patch).toMatchObject({ pending: 2, approved: 1, awaitingApproval: 1 });
  });

  runDb('severity follows the overlay: an OS patch counts its own report, a third-party patch the catalog', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId: await catalogPatch('microsoft', 'critical'), reportedSeverity: 'low' });
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId: await catalogPatch('third_party', 'critical'), reportedSeverity: 'low' });
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId: await catalogPatch('apple', 'unknown'), reportedSeverity: 'important' });
    const value = (await ok(await partnerCaller(f.p1.id), { include: include() })).patch[device!]!;
    expect(value).toMatchObject({ pending: 3, critical: 1, important: 1, os: 2, thirdParty: 1 });
  });

  runDb('an approval deferred since does not count until its date; another ring\'s deferral changes nothing', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [ringId, other] = [await ring(f.p1.id), await ring(f.p1.id)];
    const [running, undated, over, elsewhere] = await Promise.all(Array.from({ length: 4 }, () => catalogPatch()));
    for (const patchId of [running!, undated!, over!, elsewhere!]) {
      await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId });
      await approve(f.p1.id, patchId, ringId);
    }
    await defer(f.p1.id, running!, null, 3);
    await defer(f.p1.id, undated!, null, null);
    await defer(f.p1.id, over!, null, -1);
    await defer(f.p1.id, elsewhere!, other, 3);
    const partner = await partnerCaller(f.p1.id);
    // The ring's view holds the patches approved for it; without a ring, the two deferred ones await approval.
    expect((await ok(partner, { include: include({ ringId }) })).patch[device!]).toMatchObject({ pending: 2, approved: 2 });
    expect((await ok(partner, { include: include() })).patch[device!]).toMatchObject({ pending: 4, approved: 2, awaitingApproval: 2 });
  });

  runDb('an approval ends with a newer decline in the other scope: a ring against all rings, and all rings against a ring', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [ringId, other] = [await ring(f.p1.id), await ring(f.p1.id)];
    const [ringThenAll, allThenRing, allThenOther, both] = await Promise.all(Array.from({ length: 4 }, () => catalogPatch()));
    for (const [patchId, approvedIn] of [[ringThenAll!, ringId], [allThenRing!, null], [allThenOther!, null], [both!, ringId]] as const) {
      await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId });
      await approve(f.p1.id, patchId, approvedIn);
    }
    await declineLater(f.p1.id, ringThenAll!, null);
    await declineLater(f.p1.id, allThenRing!, ringId);
    await declineLater(f.p1.id, allThenOther!, other);
    const partner = await partnerCaller(f.p1.id);
    // In the ring: only its own standing approval. Without a ring, the newest decision of any ring.
    expect((await ok(partner, { include: include({ ringId }) })).patch[device!]).toMatchObject({ pending: 1, approved: 1 });
    expect((await ok(partner, { include: include() })).patch[device!]).toMatchObject({ pending: 4, approved: 1, awaitingApproval: 3 });
  });

  runDb('a ring counts only its exact approvals, never awaiting approval or images; foreign and unknown rings are 404', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const ringId = await ring(f.p1.id);
    const emptyRing = await ring(f.p1.id);
    const legacy = await ring(f.p1.id, 'legacy');
    const foreign = await ring(f.p2.id);
    const [inRing, inRingFailed, blanket, otherRing, unapproved, inRingRejected] = await Promise.all(Array.from({ length: 6 }, () => catalogPatch()));
    for (const patchId of [inRing!, inRingFailed!, blanket!, otherRing!, unapproved!, inRingRejected!]) {
      await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId, lastCheckedAt: new Date('2026-12-02T00:00:00Z') });
    }
    await approve(f.p1.id, inRing!, ringId);
    await approve(f.p1.id, inRingFailed!, ringId);
    await approve(f.p1.id, blanket!, null);
    await approve(f.p1.id, otherRing!, await ring(f.p1.id));
    // An approval row that is not approved neither puts a patch in the ring nor approves it.
    await approve(f.p1.id, inRingRejected!, ringId, 'rejected');
    await failedJob(f.p1.orgA, device!, inRingFailed!);
    await image(device!, f.p1.orgA, 'nginx', '1.25', 'behind');
    const partner = await partnerCaller(f.p1.id);

    const scoped = (await ok(partner, { include: include({ ringId }) })).patch[device!]!;
    expect(scoped).toMatchObject({ pending: 2, approved: 1, failed: 1, awaitingApproval: 0, staleImages: 0, compliant: false });
    const unscoped = (await ok(partner, { include: include() })).patch[device!]!;
    expect(unscoped).toMatchObject({ pending: 6, approved: 3, staleImages: 1, awaitingApproval: 2 });

    expect((await ok(partner, { include: include({ ringId: emptyRing }) })).patch[device!]).toMatchObject({ pending: 0, compliant: true, lastScannedAt: null });
    for (const id of [foreign, legacy, randomUUID()]) {
      const refused = await query(partner, { include: include({ ringId: id }) });
      expect(refused.status, id).toBe(404);
      expect(refused.body).toMatchObject({ code: 'PATCH_RING_NOT_FOUND' });
    }
    // An organization user of the same partner may name the partner's ring.
    const orgUser = await orgCaller(f.p1.id, f.p1.orgA);
    expect((await ok(orgUser, { include: include({ ringId }) })).patch[device!]).toMatchObject({ pending: 2 });
    expect((await query(await partnerCaller(f.p2.id), { include: include({ ringId }) })).status).toBe(404);
  });

  runDb('a stale image alone makes a device non-compliant; replicas of one image count once', async () => {
    const f = await seedTwoPartners();
    const [staleOnly, clean, neverScanned] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 }, { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
    ]);
    await image(staleOnly!, f.p1.orgA, 'redis', '7', 'behind');
    await image(staleOnly!, f.p1.orgA, 'redis', '7', 'current');
    await image(staleOnly!, f.p1.orgA, 'postgres', '16', 'behind');
    await image(staleOnly!, f.p1.orgA, 'caddy', '2', 'current');
    await image(clean!, f.p1.orgA, 'caddy', '2', 'current');
    await devicePatch({ deviceId: clean!, orgId: f.p1.orgA, patchId: await catalogPatch(), status: 'installed' });
    const partner = await partnerCaller(f.p1.id);
    const all = await ok(partner, { include: include() });
    expect(all.patch[staleOnly!]).toMatchObject({ pending: 0, staleImages: 2, compliant: false });
    const compliant = await ok(partner, { include: include(), filter: where({ field: 'patch.compliant', operator: 'equals', value: true }) });
    expect(compliant.ids).toEqual([clean]);
    const needs = await ok(partner, { include: include(), filter: where({ field: 'patch.compliant', operator: 'equals', value: false }) });
    expect(needs.ids).toEqual([staleOnly]);
    // Never scanned, no stale image: on neither side of the filter, and found by its own.
    expect(all.patch[neverScanned!]).toMatchObject({ compliant: null });
    const notScanned = await ok(partner, { include: include(), filter: where({ field: 'patch.compliant', operator: 'isNull' }) });
    expect(notScanned.ids).toEqual([neverScanned]);
  });

  runDb('a moved device: rows, jobs and commands of its previous organization never count', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1 }]);
    const [current, stale] = await Promise.all([catalogPatch(), catalogPatch()]);
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId: current! });
    // A row stamped with the previous organization, and that organization's attempts.
    await devicePatch({ deviceId: device!, orgId: f.p1.orgB, patchId: stale! });
    await failedJob(f.p1.orgB, device!, current!);
    await failedCommand(f.p1.orgB, device!, current!);
    const partner = await partnerCaller(f.p1.id);
    const value = (await ok(partner, { include: include() })).patch[device!]!;
    expect(value).toMatchObject({ pending: 1, failed: 0, awaitingApproval: 1 });
    for (const condition of [
      { field: 'patch.failed', operator: 'greaterThan', value: 0 },
      { field: 'patch.pending', operator: 'greaterThan', value: 1 },
    ]) {
      const filtered = await ok(partner, { include: include(), filter: where(condition) });
      expect({ ids: filtered.ids, total: filtered.total }, JSON.stringify(condition)).toEqual({ ids: [], total: 0 });
    }
  });

  runDb('sort keys: attention keeps the compliance page\'s order, counts and times sort blanks last both ways', async () => {
    const f = await seedTwoPartners();
    const [y, x, z, w, v1, v2] = await insertDevices(Array.from({ length: 6 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1 })));
    const pend = async (deviceId: string, n: number, severity: Severity = 'unknown', lastCheckedAt: Date | null = null) => {
      for (let i = 0; i < n; i++) {
        await devicePatch({ deviceId, orgId: f.p1.orgA, patchId: await catalogPatch('third_party', severity), lastCheckedAt });
      }
    };
    await pend(y!, 2, 'critical', new Date('2026-12-03T00:00:00Z'));
    await pend(y!, 3);
    await pend(x!, 2, 'critical', new Date('2026-12-01T00:00:00Z'));
    await pend(x!, 1);
    await pend(z!, 4, 'important');
    await image(w!, f.p1.orgA, 'nginx', '1', 'behind');
    const partner = await partnerCaller(f.p1.id);
    const sorted = async (key: string, dir: 'asc' | 'desc') => (await ok(partner, { include: include(), sort: { key, dir } })).ids;
    const compliantTies = [v1!, v2!].sort();

    expect(await sorted('patch.attention', 'desc')).toEqual([y, x, z, w, ...[...compliantTies].reverse()]);
    expect(await sorted('patch.attention', 'asc')).toEqual([...compliantTies, w, z, x, y]);
    expect((await sorted('patch.critical', 'desc')).slice(0, 2)).toEqual([x, y].sort().reverse());
    expect((await sorted('patch.pending', 'asc')).slice(-3)).toEqual([x, z, y]);

    // Only x and y were scanned: everyone else is blank, last in both directions.
    const blanks = [z!, w!, v1!, v2!].sort();
    expect(await sorted('patch.lastScannedAt', 'desc')).toEqual([y, x, ...[...blanks].reverse()]);
    expect(await sorted('patch.lastScannedAt', 'asc')).toEqual([x, y, ...blanks]);
    expect(await sorted('patch.lastActivity', 'asc')).toEqual([x, y, ...blanks]);
    // Every other key orders by the projection's own value of that name: blanks last, then
    // the id tie-breaker in the sort's direction.
    const values = (await ok(partner, { include: include() })).patch as unknown as Record<string, Record<string, unknown>>;
    for (const key of ['patch.failed', 'patch.approved', 'patch.awaitingApproval', 'patch.os', 'patch.thirdParty', 'patch.staleImages', 'patch.lastInstalledAt']) {
      const field = key.slice('patch.'.length);
      for (const dir of ['asc', 'desc'] as const) {
        const sign = dir === 'asc' ? 1 : -1;
        const expected = [y!, x!, z!, w!, v1!, v2!].sort((a, b) => {
          const va = values[a]![field] as number | string | null;
          const vb = values[b]![field] as number | string | null;
          if ((va === null) !== (vb === null)) return va === null ? 1 : -1;
          if (va !== vb) return sign * (va! < vb! ? -1 : 1);
          return sign * (a < b ? -1 : 1);
        });
        expect(await sorted(key, dir), `${key} ${dir}`).toEqual(expected);
      }
    }
    const refused = await query(partner, { sort: { key: 'patch.attention', dir: 'desc' } });
    expect(refused.status).toBe(400);
  });

  runDb('every filter field matches the projection\'s value on the same device, and the count matches across pages', async () => {
    const f = await seedTwoPartners();
    const ids = await insertDevices(Array.from({ length: 9 }, (_, i) => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: `flt-${i}` })));
    const ringId = await ring(f.p1.id);
    const day = 24 * 3600_000;
    for (const [i, deviceId] of ids.entries()) {
      for (let k = 0; k < i % 4; k++) {
        const patchId = await catalogPatch(k % 2 ? 'third_party' : 'microsoft', k === 0 ? 'critical' : 'important');
        await devicePatch({ deviceId, orgId: f.p1.orgA, patchId, reportedSeverity: k === 0 ? 'critical' : 'moderate',
          lastCheckedAt: i % 3 === 0 ? null : new Date(Date.now() - i * day) });
        if ((i + k) % 2 === 0) await approve(f.p1.id, patchId, k === 1 ? ringId : null);
        if (i === 5 && k === 0) await failedJob(f.p1.orgA, deviceId, patchId);
      }
      // The first device never sent a scan.
      if (i % 4 === 0 && i > 0) {
        await devicePatch({ deviceId, orgId: f.p1.orgA, patchId: await catalogPatch(), status: 'installed',
          installedAt: new Date(Date.now() - (i + 1) * 5 * day), lastCheckedAt: new Date(Date.now() - day) });
      }
      if (i === 8) await image(deviceId, f.p1.orgA, 'nginx', '1', 'behind');
    }
    const partner = await partnerCaller(f.p1.id);

    const counts = ['pending', 'approved', 'awaitingApproval', 'failed', 'critical', 'important', 'os', 'thirdParty', 'staleImages'] as const;
    const ops: Array<[string, (a: number, b: number) => boolean]> = [
      ['equals', (a, b) => a === b], ['notEquals', (a, b) => a !== b], ['greaterThan', (a, b) => a > b],
      ['greaterThanOrEquals', (a, b) => a >= b], ['lessThan', (a, b) => a < b], ['lessThanOrEquals', (a, b) => a <= b],
    ];
    const at = (v: string | null) => (v === null ? null : Date.parse(v));
    for (const args of [{}, { ringId }]) {
      const all = await ok(partner, { include: include(args) });
      expect(all.ids.length).toBe(9);
      const cases: Array<{ condition: Record<string, unknown>; match: (v: PatchValue) => boolean }> = [];
      for (const field of counts) {
        for (const [operator, compare] of ops) {
          for (const n of [0, 2]) cases.push({ condition: { field: `patch.${field}`, operator, value: n }, match: (v) => compare(v[field], n) });
        }
      }
      for (const value of [true, false]) {
        cases.push({ condition: { field: 'patch.compliant', operator: 'equals', value }, match: (v) => v.compliant === value });
        cases.push({ condition: { field: 'patch.compliant', operator: 'notEquals', value }, match: (v) => v.compliant === !value });
      }
      cases.push({ condition: { field: 'patch.compliant', operator: 'isNull' }, match: (v) => v.compliant === null });
      cases.push({ condition: { field: 'patch.compliant', operator: 'isNotNull' }, match: (v) => v.compliant !== null });
      for (const field of ['lastInstalledAt', 'lastScannedAt', 'lastActivity'] as const) {
        const recent = Date.now() - 4.5 * day;
        cases.push({ condition: { field: `patch.${field}`, operator: 'isNull' }, match: (v) => v[field] === null });
        cases.push({ condition: { field: `patch.${field}`, operator: 'isNotNull' }, match: (v) => v[field] !== null });
        cases.push({ condition: { field: `patch.${field}`, operator: 'after', value: new Date(recent).toISOString() }, match: (v) => (at(v[field]) ?? -Infinity) > recent });
        cases.push({ condition: { field: `patch.${field}`, operator: 'before', value: new Date(recent).toISOString() }, match: (v) => (at(v[field]) ?? Infinity) < recent });
        cases.push({ condition: { field: `patch.${field}`, operator: 'withinLast', value: { amount: 4.5, unit: 'days' } }, match: (v) => (at(v[field]) ?? -Infinity) >= recent });
        cases.push({ condition: { field: `patch.${field}`, operator: 'notWithinLast', value: { amount: 4.5, unit: 'days' } }, match: (v) => (at(v[field]) ?? Infinity) < recent });
      }
      for (const { condition, match } of cases) {
        const expected = all.ids.filter((id) => match(all.patch[id]!)).sort();
        const filtered = await ok(partner, { include: include(args), filter: where(condition) });
        expect(filtered.ids.slice().sort(), `${JSON.stringify(args)} ${JSON.stringify(condition)}`).toEqual(expected);
        expect(filtered.total, `${JSON.stringify(args)} ${JSON.stringify(condition)} total`).toBe(expected.length);
      }
    }

    // The count equals the filtered rows across pages (6 + 15 devices with a pending patch, pages of 10).
    for (const deviceId of await insertDevices(Array.from({ length: 15 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA2 })))) {
      await devicePatch({ deviceId, orgId: f.p1.orgA, patchId: await catalogPatch() });
    }
    const condition = { field: 'patch.pending', operator: 'greaterThan', value: 0 };
    const seen: string[] = [];
    let total: number | null = null;
    for (let page = 1; page <= 3; page++) {
      const result = await ok(partner, { include: include(), filter: where(condition), pageSize: 10, page, sort: { key: 'patch.pending', dir: 'desc' } });
      seen.push(...result.ids);
      total = result.total;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(total).toBe(21);
    expect(seen.length).toBe(21);

    // Without the projection, every patch.* field is a 400.
    for (const field of ['patch.pending', 'patch.compliant', 'patch.lastScannedAt']) {
      const refused = await query(partner, { filter: where({ field, operator: 'isNull' }) });
      expect(refused.status, field).toBe(400);
    }
  });

  runDb('scope applies: sites, an empty allowlist, another partner, and the list\'s exclusions', async () => {
    const f = await seedTwoPartners();
    const [a1, a2, b1, foreign, ephemeral, decommissioned] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2 },
      { orgId: f.p1.orgB, siteId: f.p1.siteB1 },
      { orgId: f.p2.orgC, siteId: f.p2.siteC1 },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, isEphemeral: true },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, status: 'decommissioned' },
    ]);
    const parked = randomUUID();
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await tx.insert(devices).values({ id: parked, agentId: parked, orgId: f.p1.holding, siteId: f.p1.siteHolding, hostname: 'parked',
        status: 'online', osType: 'linux', osVersion: 'test', architecture: 'amd64', agentVersion: '1.0.0' });
    });
    for (const [deviceId, orgId] of [[a1, f.p1.orgA], [a2, f.p1.orgA], [b1, f.p1.orgB], [foreign, f.p2.orgC],
      [ephemeral, f.p1.orgA], [decommissioned, f.p1.orgA], [parked, f.p1.holding]] as const) {
      await devicePatch({ deviceId: deviceId!, orgId, patchId: await catalogPatch() });
    }
    const pending = where({ field: 'patch.pending', operator: 'greaterThan', value: 0 });

    const partner = await ok(await partnerCaller(f.p1.id), { include: include(), filter: pending });
    expect(partner.ids.sort()).toEqual([a1, a2, b1].sort());
    expect(partner.total).toBe(3);
    const siteUser = await ok(await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]), { include: include(), filter: pending });
    expect({ ids: siteUser.ids, total: siteUser.total }).toEqual({ ids: [a1], total: 1 });
    const noSites = await ok(await orgCaller(f.p1.id, f.p1.orgA, []), { include: include(), filter: pending });
    expect({ ids: noSites.ids, total: noSites.total }).toEqual({ ids: [], total: 0 });
    const other = await ok(await partnerCaller(f.p2.id), { include: include(), filter: pending });
    expect(other.ids).toEqual([foreign]);
  });

  runDb('agrees with GET /patches/compliance on every count, with and without a ring', async () => {
    const f = await seedTwoPartners();
    const ids = await insertDevices(Array.from({ length: 6 }, () => ({ orgId: f.p1.orgA, siteId: f.p1.siteA1 })));
    const ringId = await ring(f.p1.id);
    const sources: Source[] = ['microsoft', 'third_party', 'apple', 'custom', 'linux'];
    const severities: Severity[] = ['critical', 'important', 'low', 'unknown', 'critical'];
    for (const [i, deviceId] of ids.entries()) {
      for (let k = 0; k < i; k++) {
        const patchId = await catalogPatch(sources[k % 5]!, severities[(i + k) % 5]!);
        await devicePatch({ deviceId, orgId: f.p1.orgA, patchId, reportedSeverity: severities[k % 5]!, lastCheckedAt: new Date() });
        if (k % 3 === 0) await approve(f.p1.id, patchId, ringId);
        else if (k % 3 === 1) await approve(f.p1.id, patchId, null);
        if (k === 2) await failedJob(f.p1.orgA, deviceId, patchId);
        // Approved, then deferred: one with days to go, one whose date has passed.
        if (k === 3) await defer(f.p1.id, patchId, null, 3);
        if (k === 4) await defer(f.p1.id, patchId, ringId, -1);
        // Approved in one scope, then declined in the other.
        if (k === 0 && i % 2 === 0) await declineLater(f.p1.id, patchId, null);
        if (k === 1 && i % 2 === 1) await declineLater(f.p1.id, patchId, ringId);
      }
      if (i === 1) await image(deviceId, f.p1.orgA, 'nginx', '1', 'behind');
    }
    const partner = await partnerCaller(f.p1.id);
    const token = await partnerToken(f.p1.id);
    const app = new Hono().use('*', authMiddleware).route('/patches', patchRoutes);

    for (const args of [{}, { ringId }]) {
      const list = await ok(partner, { include: include(args) });
      const qs = new URLSearchParams({ orgId: f.p1.orgA, ...(args.ringId ? { ringId: args.ringId } : {}) });
      const res = await app.request(`/patches/compliance?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      const body = await res.json() as { data: { devicesNeedingPatches: Array<Record<string, number | string | undefined>>; deviceCounts: Record<string, number> } };
      const listed = Object.values(list.patch);
      expect(body.data.deviceCounts, JSON.stringify(args)).toMatchObject({
        compliant: listed.filter((v) => v.compliant === true).length,
        needsPatches: listed.filter((v) => v.compliant === false).length,
        // The first device has no patch row, in the ring or not.
        notScanned: 1,
      });
      const needing = new Map(body.data.devicesNeedingPatches.map((row) => [row.id as string, row]));
      for (const id of ids) {
        const value = list.patch[id]!;
        const row = needing.get(id);
        if (value.compliant !== false) {
          expect(row, `${JSON.stringify(args)} ${id} compliant`).toBeUndefined();
          continue;
        }
        expect(row, `${JSON.stringify(args)} ${id}`).toBeDefined();
        expect({
          pending: value.pending, approved: value.approved, awaitingApproval: value.awaitingApproval, failed: value.failed,
          critical: value.critical, important: value.important, os: value.os, thirdParty: value.thirdParty, staleImages: value.staleImages,
        }, `${JSON.stringify(args)} ${id}`).toEqual({
          pending: row!.missingCount, approved: row!.approvedMissing, awaitingApproval: row!.unapprovedMissing, failed: row!.failedMissing,
          critical: row!.criticalCount, important: row!.importantCount, os: row!.osMissing, thirdParty: row!.thirdPartyMissing,
          staleImages: row!.staleImages ?? 0,
        });
      }
    }
  });
});

/**
 * Targets and export take the same `include` as the list (feature #13852
 * W3a1): the patch projection's filter fields and sort keys choose and order
 * their rows under the list's scope, its ring is checked in the same first
 * read (404 PATCH_RING_NOT_FOUND), and its value is never returned.
 */
describe('POST /devices/query/targets and /export: the patch projection', () => {
  // The test rows hold no comma, quote or newline, so a line split is exact.
  const parseCsv = (text: string): string[][] =>
    text.split('\n').map((line) => line.split(',').map((cell) => cell.replace(/^"|"$/g, '')));
  const pendingAtLeastOne = { field: 'patch.pending', operator: 'greaterThan', value: 0 };

  runDb('a patch filter chooses the set under the caller\'s sites, its sort orders the file, and its value is never written', async () => {
    const f = await seedTwoPartners();
    const [two, one, clean, otherSite] = await insertDevices([
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'tp-two' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'tp-one' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'tp-clean' },
      { orgId: f.p1.orgA, siteId: f.p1.siteA2, hostname: 'tp-other-site' },
    ]);
    const [foreignDevice] = await insertDevices([{ orgId: f.p2.orgC, siteId: f.p2.siteC1, hostname: 'tp-foreign' }]);
    for (const [deviceId, orgId, n] of [[two!, f.p1.orgA, 2], [one!, f.p1.orgA, 1], [otherSite!, f.p1.orgA, 3], [foreignDevice!, f.p2.orgC, 1]] as const) {
      for (let i = 0; i < n; i++) await devicePatch({ deviceId, orgId, patchId: await catalogPatch() });
    }
    await insertNetworkAssets([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'tp-net' }]);
    const siteUser = await orgCaller(f.p1.id, f.p1.orgA, [f.p1.siteA1]);
    const partner = await partnerCaller(f.p1.id);
    const filtered = listQuery({ class: 'all', include: include(), filter: where(pendingAtLeastOne) });

    const targets = await siteUser.post({ query: filtered, excluded: [], action: 'run-script' }, '/query/targets');
    expect(targets.status).toBe(200);
    const resolution = await targets.json() as { eligibleIds: string[]; eligibleCount: number; deviceReportedFields: string[] };
    expect(resolution.eligibleIds.sort()).toEqual([two, one].sort());
    expect(resolution.eligibleCount).toBe(2);
    expect(resolution.deviceReportedFields).toEqual(['patch.pending']);
    expect(JSON.stringify(resolution)).not.toContain('"pending":');
    const partnerTargets = await (await partner.post({ query: filtered, excluded: [], action: 'run-script' }, '/query/targets')).json() as { eligibleIds: string[] };
    expect(partnerTargets.eligibleIds.sort()).toEqual([two, one, otherSite].sort());
    expect(partnerTargets.eligibleIds).not.toContain(foreignDevice);
    expect(partnerTargets.eligibleIds).not.toContain(clean);

    const file = await siteUser.post({
      query: listQuery({ class: 'all', include: include(), sort: { key: 'patch.pending', dir: 'desc' } }),
      columns: ['hostname'],
    }, '/query/export');
    expect(file.status).toBe(200);
    const [header, ...rows] = parseCsv(await file.text());
    expect(header).toEqual(['Device', 'Hostname']);
    expect(rows.slice(0, 2)).toEqual([['tp-two', 'tp-two'], ['tp-one', 'tp-one']]);
    expect(new Set(rows.slice(2).map((row) => row[0]))).toEqual(new Set(['tp-clean', 'tp-net']));

    const column = await partner.post({ query: listQuery({ include: include() }), columns: ['hostname', 'patch.pending'] }, '/query/export');
    expect(column.status).toBe(400);
  });

  runDb('a ring the caller cannot read is 404 PATCH_RING_NOT_FOUND on targets, preflight and export; the partner\'s own ring is read', async () => {
    const f = await seedTwoPartners();
    const [device] = await insertDevices([{ orgId: f.p1.orgA, siteId: f.p1.siteA1, hostname: 'tp-ring' }]);
    const ringId = await ring(f.p1.id);
    const patchId = await catalogPatch();
    await devicePatch({ deviceId: device!, orgId: f.p1.orgA, patchId });
    await approve(f.p1.id, patchId, ringId);
    const partner = await partnerCaller(f.p1.id);
    const inRing = (id: string) => listQuery({ include: include({ ringId: id }), filter: where(pendingAtLeastOne) });

    for (const id of [await ring(f.p2.id), await ring(f.p1.id, 'legacy'), randomUUID()]) {
      for (const [body, path] of [
        [{ query: inRing(id), excluded: [], action: 'run-script' }, '/query/targets'],
        [{ query: inRing(id), excluded: [], actions: ['run-script'], countOnly: true }, '/query/targets'],
        [{ query: inRing(id), columns: ['hostname'] }, '/query/export'],
      ] as const) {
        const res = await partner.post(body, path);
        expect(res.status, `${path} ${id}`).toBe(404);
        expect(await res.json(), `${path} ${id}`).toMatchObject({ code: 'PATCH_RING_NOT_FOUND' });
      }
    }
    // Another partner naming this partner's ring is refused the same way.
    const foreign = await partnerCaller(f.p2.id);
    expect((await foreign.post({ query: inRing(ringId), columns: ['hostname'] }, '/query/export')).status).toBe(404);

    const own = await partner.post({ query: inRing(ringId), excluded: [], action: 'run-script' }, '/query/targets');
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ eligibleIds: [device], eligibleCount: 1 });
    const file = await partner.post({ query: inRing(ringId), columns: ['hostname'] }, '/query/export');
    expect(file.status).toBe(200);
    expect(parseCsv(await file.text())).toEqual([['Device', 'Hostname'], ['tp-ring', 'tp-ring']]);
  });
});

async function partnerToken(partnerId: string): Promise<string> {
  const user = await createUser({ partnerId, email: `patch-proj-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(user.id, partnerId, role.id, 'all');
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId, scope: 'partner',
    mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
}
