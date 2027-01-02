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
import {
  deviceCommands, softwareComplianceStatus, softwareInventory, softwarePolicies, softwareRemovalRunTargets, softwareRemovalRuns,
} from '../../db/schema';
import { deviceRoutes } from '../../routes/devices';
import { createDevice, createOrganization, setupTestEnvironment } from './db-utils';
import { listQuery } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

type Row = { id: string; projections?: { softwareRemoval?: { status: string | null; runId: string | null; reason: string | null; automatic?: string | null } } };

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

  it('a removed target whose device reports the title again reads found_again, and the filter tells the two apart (#14796)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }] });
    const orgId = env.organization.id;
    const sfx = randomUUID().slice(0, 8);
    const title = `Example App ${sfx}`;
    const back = (await createDevice({ orgId, siteId: env.site.id, hostname: `back-a-${sfx}` })).id;
    const gone = (await createDevice({ orgId, siteId: env.site.id, hostname: `back-b-${sfx}` })).id;
    const otherVendor = (await createDevice({ orgId, siteId: env.site.id, hostname: `back-c-${sfx}` })).id;
    await seedRun(orgId, title, 'Example', new Date(), [back, gone, otherVendor].map((deviceId) => ({ deviceId, status: 'removed' })));
    await getTestDb().insert(softwareInventory).values([
      { orgId, deviceId: back, name: title.toUpperCase(), vendor: 'EXAMPLE', version: '1.0' },
      // The same name from another vendor is another application.
      { orgId, deviceId: otherVendor, name: title, vendor: 'Somebody Else', version: '1.0' },
    ]);

    const include = [{ name: 'softwareRemoval', args: { name: title, vendor: 'Example' } }];
    const all = new Map((await query(env.token, { include })).map((r) => [r.id, r.projections?.softwareRemoval?.status]));
    expect(all.get(back)).toBe('found_again');
    expect(all.get(gone)).toBe('removed');
    expect(all.get(otherVendor)).toBe('removed');

    const only = async (value: string) => (await query(env.token, {
      include,
      filter: { operator: 'AND', conditions: [{ field: 'softwareRemoval.status', operator: 'equals', value }] },
    })).map((r) => r.id).sort();
    expect(await only('found_again')).toEqual([back]);
    expect(await only('removed')).toEqual([gone, otherVendor].sort());
  });

  it('carries the title\'s automatic uninstall on the device, and never a person\'s (#14796)', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }] });
    const orgId = env.organization.id;
    const sfx = randomUUID().slice(0, 8);
    const title = `Example App ${sfx}`;
    const make = async (n: string) => (await createDevice({ orgId, siteId: env.site.id, hostname: `auto-${n}-${sfx}` })).id;
    const [queued, running, failed, cancelled, person] = [await make('a'), await make('b'), await make('c'), await make('d'), await make('e')];
    const [other, movedOpen, movedFailed, personFailed, settled] = [await make('f'), await make('g'), await make('h'), await make('i'), await make('j')];
    const otherOrg = (await createOrganization({ partnerId: env.partner.id, name: `Earlier org ${sfx}` }))!.id;
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId, name: `Blocklist ${sfx}`, mode: 'blocklist', rules: { software: [{ name: title }] },
    }).returning({ id: softwarePolicies.id });
    const command = async (deviceId: string, status: string, extra: Partial<typeof deviceCommands.$inferInsert> = {}) => {
      const [row] = await getTestDb().insert(deviceCommands).values({
        deviceId, type: 'software_uninstall', status, submittedOrgId: orgId,
        payload: { name: title.toLowerCase(), policyId: policy!.id, source: 'software_policy' }, ...extra,
      }).returning({ id: deviceCommands.id });
      return row!.id;
    };
    const compliance = async (deviceId: string, commandId: string, errorStatus: string, softwareName = title, remediationStatus = 'failed') => {
      await getTestDb().insert(softwareComplianceStatus).values({
        deviceId, policyId: policy!.id, status: 'violation', lastChecked: new Date(), remediationStatus,
        remediationErrors: [{ commandId, softwareName, message: 'no', status: errorStatus, failedAt: new Date().toISOString() }] as never,
      });
    };
    await command(queued, 'pending');
    await command(running, 'pending');
    await command(running, 'sent');
    await compliance(failed, await command(failed, 'failed'), 'failed');
    await compliance(cancelled, await command(cancelled, 'cancelled'), 'cancelled');
    await command(person, 'pending', { createdBy: env.user.id });
    // Another application's, queued while the device was in another organization, a person's, or on a settled row.
    const otherTitle = { payload: { name: `Other ${sfx}`, policyId: policy!.id, source: 'software_policy' } };
    await command(other, 'pending', otherTitle);
    await compliance(other, await command(other, 'failed', otherTitle), 'failed', `Other ${sfx}`);
    await command(movedOpen, 'pending', { submittedOrgId: otherOrg });
    await compliance(movedFailed, await command(movedFailed, 'failed', { submittedOrgId: otherOrg }), 'failed');
    await compliance(personFailed, await command(personFailed, 'failed', { createdBy: env.user.id }), 'failed');
    await compliance(settled, await command(settled, 'failed'), 'failed', title, 'none');
    // An open uninstall wins over an earlier failure.
    await compliance(queued, await command(queued, 'failed'), 'failed');

    const include = [{ name: 'softwareRemoval', args: { name: title, vendor: 'Example' } }];
    const all = new Map((await query(env.token, { include })).map((r) => [r.id, r.projections?.softwareRemoval]));
    expect(all.get(queued)).toMatchObject({ status: null, automatic: 'queued' });
    expect(all.get(running)).toMatchObject({ status: null, automatic: 'running' });
    expect(all.get(failed)).toMatchObject({ status: null, automatic: 'failed' });
    expect(all.get(cancelled)).toMatchObject({ status: null, automatic: null });
    for (const none of [person, other, movedOpen, movedFailed, personFailed, settled]) {
      expect(all.get(none)).toMatchObject({ status: null, automatic: null });
    }

    const filtered = await query(env.token, {
      include,
      filter: { operator: 'AND', conditions: [{ field: 'softwareRemoval.automatic', operator: 'in', value: ['queued', 'failed'] }] },
    });
    expect(filtered.map((r) => r.id).sort()).toEqual([queued, failed].sort());
  });
});
