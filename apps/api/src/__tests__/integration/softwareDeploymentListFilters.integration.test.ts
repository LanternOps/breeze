/**
 * The deployments list filters in SQL (#14905). Real Postgres is the point:
 * `softwareDeploymentStatusSql` states in SQL the same rule as
 * `computeSoftwareDeploymentAggregateStatus`, and only running both over the
 * same rows shows that they agree. Every subset of result statuses is stored,
 * the empty one included.
 */
import './setup';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  deploymentResults,
  deploymentStatusEnum,
  devices,
  softwareCatalog,
  softwareDeployments,
  softwareVersions,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../../services/permissions';
import { listFleetDeploymentRequests } from '../../services/fleetDeploymentRequests';
import {
  computeSoftwareDeploymentAggregateStatus,
  listSoftwareDeployments,
  softwareDeploymentStatusSql,
  type SoftwareDeploymentAggregateStatus,
} from '../../services/softwareDeploymentQueries';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const AGGREGATE_STATUSES: SoftwareDeploymentAggregateStatus[] = [
  'pending', 'in_progress', 'completed', 'completed_with_errors', 'failed', 'cancelled',
];
type ResultStatus = (typeof deploymentStatusEnum.enumValues)[number];

let partnerId: string;
let orgId: string;
let versionId: string;
let siteDevices: string[];
let otherSiteDevice: string;
let siteId: string;

async function makeDevices(org: string, site: string, count: number): Promise<string[]> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, (_, i) => ({
    orgId: org,
    siteId: site,
    agentId: `deployment-filter-${stamp}-${i}`,
    hostname: `deployment-filter-${i}`,
    osType: 'windows' as const,
    osVersion: '11',
    architecture: 'x86_64',
    agentVersion: 'test',
    status: 'online' as const,
    enrolledAt: new Date(),
  }))).returning({ id: devices.id });
  return rows.map((row) => row.id);
}

async function makeDeployment(input: {
  name: string;
  org?: string;
  scheduleType?: 'immediate' | 'scheduled' | 'maintenance';
  createdAt?: string;
  requestId?: string;
  results?: Array<[deviceId: string, status: ResultStatus]>;
}): Promise<string> {
  const [row] = await getTestDb().insert(softwareDeployments).values({
    orgId: input.org ?? orgId,
    name: input.name,
    softwareVersionId: versionId,
    deploymentType: 'install',
    targetType: 'devices',
    scheduleType: input.scheduleType ?? 'immediate',
    ...(input.createdAt ? { createdAt: new Date(input.createdAt) } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
  }).returning({ id: softwareDeployments.id });
  if (input.results?.length) {
    await getTestDb().insert(deploymentResults).values(
      input.results.map(([deviceId, status]) => ({ deploymentId: row!.id, deviceId, status })),
    );
  }
  return row!.id;
}

const list = (
  filters: Partial<Parameters<typeof listSoftwareDeployments>[0]> = {},
  permissions?: Partial<UserPermissions>,
) => withSystemDbAccessContext(() => listSoftwareDeployments({
  auth: {} as AuthContext,
  permissions: permissions as UserPermissions | undefined,
  orgId,
  page: 1,
  limit: 100,
  ...filters,
}));

const names = (result: { data: Array<{ name: string }> }) => result.data.map((row) => row.name).sort();

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  partnerId = (await createPartner()).id;
  orgId = (await createOrganization({ partnerId })).id;
  siteId = (await createSite({ orgId })).id;
  const otherSiteId = (await createSite({ orgId })).id;
  siteDevices = await makeDevices(orgId, siteId, deploymentStatusEnum.enumValues.length * 2);
  [otherSiteDevice] = await makeDevices(orgId, otherSiteId, 1) as [string];
  const [catalog] = await getTestDb().insert(softwareCatalog)
    .values({ orgId, name: 'filter fixture' }).returning({ id: softwareCatalog.id });
  const [version] = await getTestDb().insert(softwareVersions).values({
    catalogId: catalog!.id,
    version: '1.0.0',
    downloadUrl: 'https://example.invalid/package.exe',
  }).returning({ id: softwareVersions.id });
  versionId = version!.id;
});

describe('the status of a deployment in SQL', () => {
  runDb('is what computeSoftwareDeploymentAggregateStatus says, for every combination of result statuses', async () => {
    const statuses = deploymentStatusEnum.enumValues;
    const subsets = Array.from({ length: 2 ** statuses.length }, (_, mask) =>
      statuses.filter((_status, bit) => mask & (1 << bit)));
    expect(subsets[0]).toEqual([]);

    const inserted = await getTestDb().insert(softwareDeployments).values(subsets.map((_subset, mask) => ({
      orgId,
      name: `mask-${mask}`,
      softwareVersionId: versionId,
      deploymentType: 'install',
      targetType: 'devices',
      scheduleType: 'immediate',
    }))).returning({ id: softwareDeployments.id, name: softwareDeployments.name });
    const idByMask = new Map(inserted.map((row) => [Number(row.name.slice('mask-'.length)), row.id]));

    // Odd masks hold each status on two devices, so a count is never taken for a flag.
    const rows = subsets.flatMap((subset, mask) => subset.flatMap((status, i) =>
      Array.from({ length: mask % 2 ? 2 : 1 }, (_, copy) => ({
        deploymentId: idByMask.get(mask)!,
        deviceId: siteDevices[i * 2 + copy]!,
        status,
      }))));
    for (let i = 0; i < rows.length; i += 2000) {
      await getTestDb().insert(deploymentResults).values(rows.slice(i, i + 2000));
    }

    const fromSql = await withSystemDbAccessContext(() => db
      .select({ name: softwareDeployments.name, status: softwareDeploymentStatusSql() })
      .from(softwareDeployments)
      .where(eq(softwareDeployments.orgId, orgId)));
    const sqlByMask = new Map(fromSql.map((row) => [Number(row.name.slice('mask-'.length)), row.status]));

    const expected = subsets.map((subset, mask) => computeSoftwareDeploymentAggregateStatus(
      subset.map((status) => ({ status, count: mask % 2 ? 2 : 1 })),
    ));
    expect(subsets.map((subset, mask) => `${subset.join('+') || 'none'}: ${sqlByMask.get(mask)}`))
      .toEqual(subsets.map((subset, mask) => `${subset.join('+') || 'none'}: ${expected[mask]}`));
    expect(new Set(expected)).toEqual(new Set(AGGREGATE_STATUSES));

    // The filter gives exactly those deployments, and its total counts them all.
    for (const status of AGGREGATE_STATUSES) {
      const page = await list({ status, limit: 5 });
      expect(page.pagination.total, status).toBe(expected.filter((value) => value === status).length);
      expect(page.data.every((row) => row.status === status), status).toBe(true);
    }
  });
});

describe('listSoftwareDeployments filters', () => {
  runDb('by status, kind of schedule and period, alone and together, on rows and total alike', async () => {
    const [d1, d2] = siteDevices as [string, string];
    await makeDeployment({ name: 'old-failed', createdAt: '2026-01-01T10:00:00.000Z', results: [[d1, 'failed']] });
    await makeDeployment({ name: 'new-failed', createdAt: '2026-03-01T10:00:00.000Z', scheduleType: 'scheduled', results: [[d1, 'failed']] });
    await makeDeployment({ name: 'mixed', createdAt: '2026-03-02T10:00:00.000Z', results: [[d1, 'failed'], [d2, 'completed']] });
    await makeDeployment({ name: 'empty', createdAt: '2026-03-03T10:00:00.000Z', scheduleType: 'maintenance' });

    const all = await list();
    expect(all.data.map((row) => row.name)).toEqual(['empty', 'mixed', 'new-failed', 'old-failed']);
    expect(all.pagination.total).toBe(4);

    const failed = await list({ status: 'failed' });
    expect(names(failed)).toEqual(['new-failed', 'old-failed']);
    expect(failed.pagination.total).toBe(2);

    const secondPage = await list({ status: 'failed', page: 2, limit: 1 });
    expect(names(secondPage)).toEqual(['old-failed']);
    expect(secondPage.pagination).toEqual({ page: 2, limit: 1, total: 2 });

    expect(names(await list({ scheduleType: 'scheduled' }))).toEqual(['new-failed']);
    expect(names(await list({ status: 'failed', scheduleType: 'immediate' }))).toEqual(['old-failed']);
    expect(names(await list({ status: 'pending' }))).toEqual(['empty']);
  });

  runDb('takes the start of a period in and leaves its end out', async () => {
    await makeDeployment({ name: 'before', createdAt: '2026-02-28T23:59:59.999Z' });
    await makeDeployment({ name: 'at-start', createdAt: '2026-03-01T00:00:00.000Z' });
    await makeDeployment({ name: 'last', createdAt: '2026-03-01T23:59:59.999Z' });
    await makeDeployment({ name: 'at-end', createdAt: '2026-03-02T00:00:00.000Z' });

    const day = await list({
      createdFrom: new Date('2026-03-01T00:00:00.000Z'),
      createdBefore: new Date('2026-03-02T00:00:00.000Z'),
    });
    expect(names(day)).toEqual(['at-start', 'last']);
    expect(day.pagination.total).toBe(2);
  });

  runDb('keeps the organization and the sites of a person on rows and total', async () => {
    const [d1] = siteDevices as [string];
    const otherOrg = (await createOrganization({ partnerId })).id;
    await makeDeployment({ name: 'visible', results: [[d1, 'failed']] });
    await makeDeployment({ name: 'other-site', results: [[otherSiteDevice, 'failed']] });
    await makeDeployment({ name: 'both-sites', results: [[d1, 'failed'], [otherSiteDevice, 'failed']] });
    await makeDeployment({ name: 'other-org', org: otherOrg, results: [[d1, 'failed']] });

    const oneSite = { allowedSiteIds: [siteId] };
    for (const filters of [{}, { status: 'failed' as const }, { scheduleType: 'immediate' as const }]) {
      const limited = await list(filters, oneSite);
      expect(names(limited)).toEqual(['visible']);
      expect(limited.pagination.total).toBe(1);
      const unlimited = await list(filters);
      expect(names(unlimited)).toEqual(['both-sites', 'other-site', 'visible']);
      expect(unlimited.pagination.total).toBe(3);
    }
    const none = await list({ status: 'failed' }, { allowedSiteIds: [] });
    expect(none).toEqual({ data: [], pagination: { page: 1, limit: 100, total: 0 } });
  });
});

describe('listFleetDeploymentRequests filters', () => {
  runDb('by the status of the whole request and by its first deployment, on rows and total alike', async () => {
    const [d1, d2] = siteDevices as [string, string];
    const orgB = (await createOrganization({ partnerId })).id;
    const hiddenOrg = (await createOrganization({ partnerId })).id;
    const [r1, r2, r3] = ['1', '2', '3'].map((n) => `${n.repeat(8)}-1111-4111-8111-111111111111`) as [string, string, string];
    // r1: failed in one organization, completed in the other.
    await makeDeployment({ name: 'r1', requestId: r1, createdAt: '2026-03-01T10:00:00.000Z', results: [[d1, 'failed']] });
    await makeDeployment({ name: 'r1', org: orgB, requestId: r1, createdAt: '2026-03-05T10:00:00.000Z', results: [[d2, 'completed']] });
    // r2: failed; what an organization out of reach reports does not change it.
    await makeDeployment({ name: 'r2', requestId: r2, createdAt: '2026-03-02T10:00:00.000Z', results: [[d1, 'failed']] });
    await makeDeployment({ name: 'r2', org: hiddenOrg, requestId: r2, createdAt: '2026-03-02T10:00:00.000Z', results: [[d2, 'completed']] });
    // r3: no results.
    await makeDeployment({ name: 'r3', requestId: r3, createdAt: '2026-03-03T10:00:00.000Z' });
    await makeDeployment({ name: 'plain', results: [[d1, 'failed']] });

    const auth = {
      orgCondition: (column: typeof softwareDeployments.orgId) => sql`${column} IN (${orgId}::uuid, ${orgB}::uuid)`,
    } as unknown as AuthContext;
    const fleet = (filters: Partial<Parameters<typeof listFleetDeploymentRequests>[0]> = {}) =>
      withSystemDbAccessContext(() => listFleetDeploymentRequests({ auth, page: 1, limit: 25, ...filters }));
    const seen = (result: Awaited<ReturnType<typeof fleet>>) =>
      ({ names: result.data.map((row) => row.name), total: result.pagination.total });

    expect(seen(await fleet())).toEqual({ names: ['r3', 'r2', 'r1'], total: 3 });
    for (const status of AGGREGATE_STATUSES) {
      const page = await fleet({ status });
      expect(page.data.every((row) => row.status === status), status).toBe(true);
    }
    expect(seen(await fleet({ status: 'failed' }))).toEqual({ names: ['r2'], total: 1 });
    expect(seen(await fleet({ status: 'completed_with_errors' }))).toEqual({ names: ['r1'], total: 1 });
    expect(seen(await fleet({ status: 'pending' }))).toEqual({ names: ['r3'], total: 1 });
    // A request is dated by its first deployment, as the list shows it.
    expect(seen(await fleet({ createdFrom: new Date('2026-03-02T10:00:00.000Z') }))).toEqual({ names: ['r3', 'r2'], total: 2 });
    expect(seen(await fleet({ createdBefore: new Date('2026-03-03T10:00:00.000Z') }))).toEqual({ names: ['r2', 'r1'], total: 2 });
    expect(seen(await fleet({ createdBefore: new Date('2026-03-03T10:00:00.000Z'), limit: 1, page: 2 }))).toEqual({ names: ['r1'], total: 2 });
  });
});
