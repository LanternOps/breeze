/**
 * #7947 W7a on real Postgres: POST /monitor-definitions/bulk.
 *
 * monitor_definitions rows are org-owned XOR partner-wide
 * (monitor_definitions_one_owner_chk). Each monitor in a bulk request runs in
 * its own transaction as `breeze_app` under forced RLS, through the row routes'
 * service calls, which read the definition's current owner under the caller's
 * scope: a monitor the caller cannot read is NOT_FOUND, one it can read but
 * not write is OWNERSHIP_FORBIDDEN, never succeeded, and the row is untouched.
 *
 * Requests use the production auth middleware (bearer tokens); fixture writes
 * use the privileged integration connection. The global setup resets the
 * database between tests.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  createOrganization,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { auditLogs, monitorDefinitions, organizationUsers, partnerUsers } from '../../db/schema';
import { monitorDefinitionRoutes } from '../../routes/monitorDefinitions';
import type { MonitorBulkResult } from '../../routes/monitorDefinitionsBulk';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { failItemAtCommit, holdItemMidway } from './helpers/bulkAuditTiming';

const ALERTS_READ_WRITE = [{ resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'write' }];

function app(): Hono {
  const instance = new Hono();
  instance.route('/monitor-definitions', monitorDefinitionRoutes);
  return instance;
}

async function bulk(token: string, body: unknown): Promise<MonitorBulkResult> {
  const res = await bulkResponse(token, body);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as MonitorBulkResult;
}

async function bulkResponse(token: string, body: unknown): Promise<Response> {
  return app().request('/monitor-definitions/bulk', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** A valid cpu monitor, owned by an organization or (partnerId) partner-wide. */
async function seedMonitor(owner: { orgId: string } | { partnerId: string }, over: Partial<typeof monitorDefinitions.$inferInsert> = {}) {
  const [row] = await getTestDb()
    .insert(monitorDefinitions)
    .values({
      name: `bulk monitor ${randomUUID().slice(0, 8)}`,
      kind: 'cpu',
      condition: { operator: 'gt', value: 90 },
      severity: 'high',
      enabled: true,
      orgId: 'orgId' in owner ? owner.orgId : null,
      partnerId: 'partnerId' in owner ? owner.partnerId : null,
      ...over,
    })
    .returning({ id: monitorDefinitions.id });
  return row!.id;
}

async function stored(ids: string[]): Promise<Map<string, boolean>> {
  const rows = await getTestDb()
    .select({ id: monitorDefinitions.id, enabled: monitorDefinitions.enabled })
    .from(monitorDefinitions)
    .where(inArray(monitorDefinitions.id, ids));
  return new Map(rows.map((r) => [r.id, r.enabled]));
}

/** Audit rows for these monitors; the audit write is fire-and-forget, so poll briefly. */
async function auditRowsFor(ids: string[], expected: number) {
  const read = () => getTestDb()
    .select({ action: auditLogs.action, resourceId: auditLogs.resourceId, orgId: auditLogs.orgId, details: auditLogs.details })
    .from(auditLogs)
    .where(inArray(auditLogs.resourceId, ids));
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const rows = await read();
    if (rows.length >= expected) return rows;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return read();
}

/** An organization-scope user in an existing organization, with alerts read + write and an MFA session. */
async function orgUserToken(partnerId: string, orgId: string): Promise<{ token: string; userId: string }> {
  const user = await createUser({ partnerId, orgId });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, ALERTS_READ_WRITE);
  await assignUserToOrganization(user.id, orgId, role.id);
  const token = await createAccessToken({
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId,
    partnerId,
    scope: 'organization',
    mfa: true,
    mfa_src: 'factor',
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
  return { token, userId: user.id };
}

/**
 * Partner 1 (organizations A and B, one partner-wide monitor) and partner 2
 * (organization C, one partner-wide monitor), one enabled monitor per owner.
 * The partner-1 user has full organization access, alerts read + write, MFA.
 */
async function seedTenancy() {
  const p1 = await setupTestEnvironment({ scope: 'partner', rolePermissions: ALERTS_READ_WRITE, sessionWithSecondFactor: true });
  const p2 = await setupTestEnvironment({ scope: 'partner', rolePermissions: ALERTS_READ_WRITE, sessionWithSecondFactor: true });
  const partner1 = p1.partner.id as string;
  const partner2 = p2.partner.id as string;
  const orgA = p1.organization.id as string;
  const orgB = (await createOrganization({ partnerId: partner1 })).id as string;
  const orgC = p2.organization.id as string;
  const monitors = {
    a: await seedMonitor({ orgId: orgA }),
    b: await seedMonitor({ orgId: orgB }),
    p1Wide: await seedMonitor({ partnerId: partner1 }),
    c: await seedMonitor({ orgId: orgC }),
    p2Wide: await seedMonitor({ partnerId: partner2 }),
  };
  return { p1, p2, partner1, partner2, orgA, orgB, orgC, monitors };
}

describe('POST /monitor-definitions/bulk on real Postgres', () => {
  it('a partner-1 user disabling partner-2 monitor ids gets NOT_FOUND and those rows are untouched; its own succeed', async () => {
    const f = await seedTenancy();
    const missing = randomUUID();
    const { a, b, p1Wide, c, p2Wide } = f.monitors;

    const body = await bulk(f.p1.token, { action: 'disable', ids: [a, c, p1Wide, p2Wide, b, missing] });
    expect(body).toMatchObject({
      total: 6,
      succeeded: 3,
      unchanged: 0,
      skipped: 3,
      failed: 0,
      skippedReasons: { NOT_FOUND: 3 },
      results: [
        { id: a, outcome: 'succeeded' },
        { id: c, outcome: 'skipped', code: 'NOT_FOUND' },
        { id: p1Wide, outcome: 'succeeded' },
        { id: p2Wide, outcome: 'skipped', code: 'NOT_FOUND' },
        { id: b, outcome: 'succeeded' },
        { id: missing, outcome: 'skipped', code: 'NOT_FOUND' },
      ],
    });

    const after = await stored([a, b, p1Wide, c, p2Wide]);
    expect(Object.fromEntries(after)).toEqual({ [a]: false, [b]: false, [p1Wide]: false, [c]: true, [p2Wide]: true });
  });

  it('a partner-1 user deleting a partner-2 monitor id gets NOT_FOUND and the row stays; its own is deleted', async () => {
    const f = await seedTenancy();
    const { a, c, p2Wide } = f.monitors;

    const body = await bulk(f.p1.token, { action: 'delete', ids: [c, a, p2Wide] });
    expect(body.results).toEqual([
      { id: c, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: a, outcome: 'succeeded' },
      { id: p2Wide, outcome: 'skipped', code: 'NOT_FOUND' },
    ]);

    const after = await stored([a, c, p2Wide]);
    expect(after.has(a)).toBe(false);
    expect(after.get(c)).toBe(true);
    expect(after.get(p2Wide)).toBe(true);
  });

  it('an organization token cannot disable or delete a partner-wide monitor (OWNERSHIP_FORBIDDEN, never succeeded) nor reach another organization', async () => {
    const f = await seedTenancy();
    const { a, b, p1Wide } = f.monitors;
    const orgUser = await orgUserToken(f.partner1, f.orgA);

    const disabled = await bulk(orgUser.token, { action: 'disable', ids: [p1Wide, a, b] });
    expect(disabled.results).toEqual([
      { id: p1Wide, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' },
      { id: a, outcome: 'succeeded' },
      { id: b, outcome: 'skipped', code: 'NOT_FOUND' },
    ]);

    // Already enabled: still refused, never reported unchanged to a caller who cannot write it.
    const enabled = await bulk(orgUser.token, { action: 'enable', ids: [p1Wide] });
    expect(enabled.results).toEqual([{ id: p1Wide, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' }]);

    const deleted = await bulk(orgUser.token, { action: 'delete', ids: [p1Wide, b] });
    expect(deleted.results).toEqual([
      { id: p1Wide, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' },
      { id: b, outcome: 'skipped', code: 'NOT_FOUND' },
    ]);

    expect(Object.fromEntries(await stored([a, b, p1Wide]))).toEqual({ [a]: false, [b]: true, [p1Wide]: true });
  });

  it('a partner user limited to organization A: A succeeds, B is NOT_FOUND, the partner-wide monitor is OWNERSHIP_FORBIDDEN', async () => {
    const f = await seedTenancy();
    const { a, b, p1Wide } = f.monitors;
    await getTestDb()
      .update(partnerUsers)
      .set({ orgAccess: 'selected', orgIds: [f.orgA] })
      .where(eq(partnerUsers.userId, f.p1.user.id));
    await clearPermissionCache(f.p1.user.id);

    const body = await bulk(f.p1.token, { action: 'disable', ids: [a, b, p1Wide] });
    expect(body.results).toEqual([
      { id: a, outcome: 'succeeded' },
      { id: b, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: p1Wide, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' },
    ]);
    expect(Object.fromEntries(await stored([a, b, p1Wide]))).toEqual({ [a]: false, [b]: true, [p1Wide]: true });
  });

  it('a site-limited organization user is refused at the site-ceiling gate and nothing changes', async () => {
    const f = await seedTenancy();
    const { a } = f.monitors;
    const orgUser = await orgUserToken(f.partner1, f.orgA);
    const site = (await createSite({ orgId: f.orgA })).id as string;
    await getTestDb()
      .update(organizationUsers)
      .set({ siteIds: [site] })
      .where(and(eq(organizationUsers.userId, orgUser.userId), eq(organizationUsers.orgId, f.orgA)));
    await clearPermissionCache(orgUser.userId);

    for (const action of ['disable', 'delete'] as const) {
      const res = await bulkResponse(orgUser.token, { action, ids: [a] });
      expect(res.status, await res.clone().text()).toBe(403);
      expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    }
    expect((await stored([a])).get(a)).toBe(true);
  });

  it('one refused monitor does not roll back the others, and a re-run is unchanged', async () => {
    const f = await seedTenancy();
    const { a, b } = f.monitors;
    // Stored before today's checks: the PATCH write path refuses it (400 on the row route).
    const invalid = await seedMonitor({ orgId: f.orgA }, { condition: {} });

    const first = await bulk(f.p1.token, { action: 'disable', ids: [a, invalid, b] });
    expect(first.results).toEqual([
      { id: a, outcome: 'succeeded' },
      { id: invalid, outcome: 'skipped', code: 'VALIDATION_FAILED' },
      { id: b, outcome: 'succeeded' },
    ]);
    expect(Object.fromEntries(await stored([a, invalid, b]))).toEqual({ [a]: false, [invalid]: true, [b]: false });

    const again = await bulk(f.p1.token, { action: 'disable', ids: [a, b] });
    expect(again).toMatchObject({ succeeded: 0, unchanged: 2, skipped: 0, failed: 0 });
  });

  it('enable writes and recompiles org-owned and partner-wide monitors; a re-run is unchanged; an org token is refused on a disabled partner-wide one', async () => {
    const f = await seedTenancy();
    const offOrg = await seedMonitor({ orgId: f.orgA }, { enabled: false });
    const offWide = await seedMonitor({ partnerId: f.partner1 }, { enabled: false });
    const orgUser = await orgUserToken(f.partner1, f.orgA);

    const refused = await bulk(orgUser.token, { action: 'enable', ids: [offWide] });
    expect(refused.results).toEqual([{ id: offWide, outcome: 'skipped', code: 'OWNERSHIP_FORBIDDEN' }]);
    expect((await stored([offWide])).get(offWide)).toBe(false);

    const first = await bulk(f.p1.token, { action: 'enable', ids: [offOrg, offWide] });
    expect(first.results).toEqual([{ id: offOrg, outcome: 'succeeded' }, { id: offWide, outcome: 'succeeded' }]);
    const rows = await getTestDb()
      .select({ id: monitorDefinitions.id, enabled: monitorDefinitions.enabled, rule: monitorDefinitions.compiledAlertRuleId })
      .from(monitorDefinitions)
      .where(inArray(monitorDefinitions.id, [offOrg, offWide]));
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.enabled).toBe(true);
      expect(row.rule, 'compiled on the PATCH write path').not.toBeNull();
    }

    const again = await bulk(f.p1.token, { action: 'enable', ids: [offOrg, offWide] });
    expect(again).toMatchObject({ succeeded: 0, unchanged: 2, skipped: 0, failed: 0 });
  });

  it('a partner-wide and an org monitor deleted together: both gone, one monitor.delete audit each with the response batchId', async () => {
    const f = await seedTenancy();
    const { a, p1Wide } = f.monitors;

    const body = await bulk(f.p1.token, { action: 'delete', ids: [p1Wide, a] });
    expect(body.results).toEqual([{ id: p1Wide, outcome: 'succeeded' }, { id: a, outcome: 'succeeded' }]);
    expect((await stored([a, p1Wide])).size).toBe(0);

    const audits = await auditRowsFor([a, p1Wide], 2);
    expect(audits.map((row) => ({ ...row, details: { batchId: (row.details as { batchId?: string }).batchId } }))
      .sort((x, y) => String(x.resourceId).localeCompare(String(y.resourceId))))
      .toEqual([
        { action: 'monitor.delete', resourceId: a, orgId: f.orgA, details: { batchId: body.batchId } },
        { action: 'monitor.delete', resourceId: p1Wide, orgId: null, details: { batchId: body.batchId } },
      ].sort((x, y) => x.resourceId.localeCompare(y.resourceId)));
  });

  it('#14729: while a later monitor is still running, the earlier committed monitor already has its audit row; the refused and the failed one get none', async () => {
    const f = await seedTenancy();
    const { a, b, c } = f.monitors;

    let auditedWhileHeld: unknown[] = [];
    const body = await holdItemMidway(
      { table: 'monitor_definitions', event: 'UPDATE', blockedId: b },
      () => bulk(f.p1.token, { action: 'disable', ids: [a, c, b] }),
      async () => {
        // Read once, no polling: the audit is written before the next monitor starts.
        auditedWhileHeld = (await getTestDb()
          .select({ action: auditLogs.action, resourceId: auditLogs.resourceId })
          .from(auditLogs)
          .where(inArray(auditLogs.resourceId, [a, b, c])));
      },
    );

    expect(auditedWhileHeld).toEqual([{ action: 'monitor.update', resourceId: a }]);
    expect(body.results).toEqual([
      { id: a, outcome: 'succeeded' },
      { id: c, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: b, outcome: 'failed' },
    ]);
    expect(Object.fromEntries(await stored([a, b]))).toEqual({ [a]: false, [b]: true });
    const after = await auditRowsFor([a, b, c], 1);
    expect(after.map((row) => [row.action, row.resourceId, (row.details as { batchId?: string }).batchId]))
      .toEqual([['monitor.update', a, body.batchId]]);
  });

  it('#14729: a monitor whose transaction fails at commit writes no success audit', async () => {
    const f = await seedTenancy();
    const { a, b } = f.monitors;

    const body = await failItemAtCommit(
      { table: 'monitor_definitions', event: 'UPDATE', failingId: a },
      () => bulk(f.p1.token, { action: 'disable', ids: [a, b] }),
    );

    expect(body.results).toEqual([{ id: a, outcome: 'failed' }, { id: b, outcome: 'succeeded' }]);
    expect(Object.fromEntries(await stored([a, b]))).toEqual({ [a]: true, [b]: false });
    // b's audit was written after a's would have been; once it is there, none for a.
    const rows = await auditRowsFor([a, b], 1);
    expect(rows.map((row) => row.resourceId)).toEqual([b]);
  });

  it('without alerts.write, or without an MFA session, the real middleware refuses and nothing changes', async () => {
    const readOnly = await setupTestEnvironment({ scope: 'partner', rolePermissions: [{ resource: 'alerts', action: 'read' }], sessionWithSecondFactor: true });
    const noMfa = await setupTestEnvironment({ scope: 'partner', rolePermissions: ALERTS_READ_WRITE, sessionWithSecondFactor: false });
    const ro = await seedMonitor({ orgId: readOnly.organization.id as string });
    const nm = await seedMonitor({ orgId: noMfa.organization.id as string });

    expect((await bulkResponse(readOnly.token, { action: 'disable', ids: [ro] })).status).toBe(403);
    expect((await bulkResponse(noMfa.token, { action: 'disable', ids: [nm] })).status).toBe(403);
    expect(Object.fromEntries(await stored([ro, nm]))).toEqual({ [ro]: true, [nm]: true });
  });
});
