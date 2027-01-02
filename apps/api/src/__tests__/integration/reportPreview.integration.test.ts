/**
 * `POST /reports/generate` with `previewRows` (#15373), on real Postgres as
 * `breeze_app`: the preview holds the first rows of the whole report, and its
 * rows and both counts stay inside the caller's organization and sites.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { organizationUsers } from '../../db/schema';
import { reportRoutes } from '../../routes/reports';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { insertDevices } from './deviceListQuery.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const app = new Hono().route('/reports', reportRoutes);

type Data = { rows: Array<{ hostname: string }>; rowCount: number; rowCountBeforeFilter?: number };

async function caller(partnerId: string, orgId: string, siteIds?: string[]) {
  const user = await createUser({ partnerId, orgId, email: `rp-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [{ resource: 'reports', action: 'read' }, { resource: 'reports', action: 'export' }]);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId, partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return async (previewRows?: number): Promise<Data> => {
    const res = await app.request('/reports/generate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'device_inventory', ...(previewRows === undefined ? {} : { previewRows }) }),
    });
    if (res.status !== 200) throw new Error(`expected 200, got ${res.status}: ${await res.text()}`);
    return ((await res.json()) as { data: Data }).data;
  };
}

/** Two organizations; the first has four devices at one site and three at another. */
async function seed() {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const site1 = await createSite({ orgId: orgA.id });
  const site2 = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  // Names interleave, so a leaked row would be among the first ones.
  await insertDevices([
    ...['a1-one', 'a3-one', 'a5-one', 'a7-one'].map((hostname) => ({ orgId: orgA.id, siteId: site1.id, hostname })),
    ...['a2-two', 'a4-two', 'a6-two'].map((hostname) => ({ orgId: orgA.id, siteId: site2.id, hostname })),
    ...['a0-foreign', 'a9-foreign'].map((hostname) => ({ orgId: orgB.id, siteId: siteB.id, hostname })),
  ]);
  return { partnerId: partner.id, orgA: orgA.id, orgB: orgB.id, site1: site1.id };
}

const names = (data: Data) => data.rows.map((row) => row.hostname);

describe('report preview (#15373)', () => {
  runDb('holds the first rows of the whole report and the count of all of them', async () => {
    const f = await seed();
    const generate = await caller(f.partnerId, f.orgA);

    const whole = await generate();
    expect(names(whole).sort()).toEqual(['a1-one', 'a2-two', 'a3-one', 'a4-two', 'a5-one', 'a6-two', 'a7-one']);
    expect(whole).not.toHaveProperty('rowCountBeforeFilter');

    const again = await generate();
    const preview = await generate(5);
    expect(preview.rows).toEqual(again.rows.slice(0, 5));
    expect(preview.rowCount).toBe(7);
    expect(preview.rowCountBeforeFilter).toBe(7);
  });

  runDb('rows and both counts of a site-limited user hold nothing of the other site or organization', async () => {
    const f = await seed();
    const generate = await caller(f.partnerId, f.orgA, [f.site1]);

    const all = await generate(50);
    expect(names(all).sort()).toEqual(['a1-one', 'a3-one', 'a5-one', 'a7-one']);
    expect(all.rowCount).toBe(4);
    expect(all.rowCountBeforeFilter).toBe(4);

    const first = await generate(2);
    expect(first.rows).toEqual(all.rows.slice(0, 2));
    expect(first.rowCount).toBe(4);
    expect(first.rowCountBeforeFilter).toBe(4);
  });

  runDb('a user of the other organization sees only that one', async () => {
    const f = await seed();
    const preview = await (await caller(f.partnerId, f.orgB))(1);
    expect(names(preview)).toHaveLength(1);
    expect(names(preview)[0]).toMatch(/-foreign$/);
    expect(preview.rowCount).toBe(2);
    expect(preview.rowCountBeforeFilter).toBe(2);
  });
});
