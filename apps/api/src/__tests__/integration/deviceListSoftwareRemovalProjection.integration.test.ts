/**
 * The `softwareRemoval` projection of `POST /devices/query` (feature #14640
 * W3b) on real Postgres as `breeze_app`: the latest removal target of the
 * requested title per device, its filter field, and the request's RLS context
 * (another organization's target is never read). Run and target rows are
 * seeded directly; how they settle is covered by
 * softwareRemovalOutcomes.integration.test.ts.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { softwareRemovalRunTargets, softwareRemovalRuns } from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { createDevice, createOrganization, setupTestEnvironment } from './db-utils';
import { listQuery } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

type Row = { id: string; projections?: { softwareRemoval?: { status: string | null; runId: string | null; reason: string | null } } };

const app = new Hono().route('/devices', deviceRoutes);

async function query(token: string, body: Record<string, unknown>): Promise<Row[]> {
  const res = await app.request('/devices/query', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(listQuery(body)),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { data: Row[] }).data;
}

async function seedRun(orgId: string, title: string, vendor: string | null, createdAt: Date,
  targets: Array<{ deviceId: string; status: string; reason?: string; orgId?: string }>): Promise<string> {
  const [run] = await getTestDb().insert(softwareRemovalRuns).values({
    orgId, softwareName: title, vendor, devicesTargeted: targets.length, createdAt,
  }).returning({ id: softwareRemovalRuns.id });
  await getTestDb().insert(softwareRemovalRunTargets).values(targets.map((t) => ({
    runId: run!.id, orgId: t.orgId ?? orgId, targetDeviceUuid: t.deviceId, status: t.status as never, resultSummary: t.reason ?? null,
  })));
  return run!.id;
}

describe('POST /devices/query: softwareRemoval projection', () => {
  it('returns the latest target of the title per device and filters on its status', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }] });
    const orgId = env.organization.id;
    const sfx = randomUUID().slice(0, 8);
    const title = `Example App ${sfx}`;
    const failed = (await createDevice({ orgId, siteId: env.site.id, hostname: `proj-a-${sfx}` })).id;
    const queued = (await createDevice({ orgId, siteId: env.site.id, hostname: `proj-b-${sfx}` })).id;
    const untouched = (await createDevice({ orgId, siteId: env.site.id, hostname: `proj-c-${sfx}` })).id;
    const older = await seedRun(orgId, title, 'Example', new Date(Date.now() - 60_000), [
      { deviceId: failed, status: 'failed', reason: 'exit code 1602' },
      { deviceId: queued, status: 'failed', reason: 'exit code 1602' },
    ]);
    const newer = await seedRun(orgId, title, 'Example', new Date(), [{ deviceId: queued, status: 'queued' }]);
    // Another title on the same device is never the projection's value.
    await seedRun(orgId, `Other ${sfx}`, 'Example', new Date(Date.now() + 1000), [{ deviceId: failed, status: 'removed' }]);

    const include = [{ name: 'softwareRemoval', args: { name: title, vendor: 'Example' } }];
    const all = new Map((await query(env.token, { include })).map((r) => [r.id, r.projections?.softwareRemoval]));
    expect(all.get(failed)).toMatchObject({ status: 'failed', runId: older, reason: 'exit code 1602' });
    expect(all.get(queued)).toMatchObject({ status: 'queued', runId: newer });
    expect(all.get(untouched)).toMatchObject({ status: null, runId: null });

    const filtered = await query(env.token, {
      include,
      filter: { operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'equals', value: 'failed' }] },
    });
    expect(filtered.map((r) => r.id)).toEqual([failed]);
    const notNull = await query(env.token, {
      include,
      filter: { operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'isNotNull' }] },
    });
    expect(notNull.map((r) => r.id).sort()).toEqual([failed, queued].sort());
  });

  it('reads under the request\'s organization: another organization\'s target is not returned', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }] });
    const sfx = randomUUID().slice(0, 8);
    const title = `Example App ${sfx}`;
    const device = (await createDevice({ orgId: env.organization.id, siteId: env.site.id, hostname: `proj-x-${sfx}` })).id;
    const otherOrg = await createOrganization({ partnerId: env.partner.id, name: `Other org ${sfx}` });
    await seedRun(otherOrg.id, title, null, new Date(), [{ deviceId: device, status: 'failed', orgId: otherOrg.id }]);

    const rows = await query(env.token, { include: [{ name: 'softwareRemoval', args: { name: title } }] });
    expect(rows.find((r) => r.id === device)?.projections?.softwareRemoval).toMatchObject({ status: null, runId: null });
  });
});
