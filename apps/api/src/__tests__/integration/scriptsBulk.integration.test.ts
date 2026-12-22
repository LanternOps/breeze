/**
 * #7947 W5a on real Postgres: POST /scripts/bulk as `breeze_app` under forced
 * RLS, through the production auth middleware (bearer tokens) and the scripts
 * router the API mounts.
 *
 *  - tenancy: another partner's script, and another organization's script for
 *    a caller limited to one organization (organization scope, or partner
 *    scope with selected organizations), are NOT_FOUND and untouched.
 *  - isolation: one item that fails in the database does not roll back the
 *    others (one transaction per script).
 *  - the row routes' refusals and the batch audit on real rows.
 *
 * Fixture writes use the privileged integration connection. The global setup
 * resets the database between tests.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import {
  createDevice,
  createOrganization,
  createSite,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { auditLogs, organizationUsers, partnerUsers, scriptExecutions, scripts } from '../../db/schema';
import { scriptRoutes } from '../../routes/scripts';
import type { ScriptBulkResult } from '../../routes/scriptsBulk';
import { clearPermissionCache } from '../../services/permissions';
import { failItemAtCommit, holdItemMidway } from './helpers/bulkAuditTiming';

const SCRIPT_PERMISSIONS = [
  { resource: 'scripts', action: 'read' },
  { resource: 'scripts', action: 'write' },
  { resource: 'scripts', action: 'delete' },
];

function app(): Hono {
  const instance = new Hono();
  instance.route('/scripts', scriptRoutes);
  return instance;
}

function request(token: string, method: string, path: string, body?: unknown) {
  return app().request(`/scripts${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function bulk(token: string, body: unknown): Promise<ScriptBulkResult> {
  const res = await request(token, 'POST', '/bulk', body);
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as ScriptBulkResult;
}

async function seedScript(opts: {
  orgId: string | null;
  partnerId: string | null;
  isSystem?: boolean;
  category?: string;
  name?: string;
}): Promise<string> {
  const [row] = await getTestDb().insert(scripts).values({
    orgId: opts.orgId,
    partnerId: opts.partnerId,
    isSystem: opts.isSystem ?? false,
    name: opts.name ?? `bulk-${randomUUID().slice(0, 8)}`,
    category: opts.category ?? 'Maintenance',
    osTypes: ['linux'],
    language: 'bash',
    content: 'echo hi',
  }).returning({ id: scripts.id });
  return row!.id;
}

async function scriptRow(id: string) {
  const [row] = await getTestDb()
    .select({ deletedAt: scripts.deletedAt, category: scripts.category, version: scripts.version })
    .from(scripts)
    .where(eq(scripts.id, id));
  return row!;
}

async function auditFor(ids: string[], action: string) {
  return getTestDb()
    .select({ resourceId: auditLogs.resourceId, details: auditLogs.details, orgId: auditLogs.orgId })
    .from(auditLogs)
    .where(and(inArray(auditLogs.resourceId, ids), eq(auditLogs.action, action)));
}

/**
 * Two partners. The partner-1 user (all organizations, scripts read, write
 * and delete, MFA session) reaches organizations A and B; partner 2 owns C.
 */
async function seedTenancy() {
  const p1 = await setupTestEnvironment({ scope: 'partner', rolePermissions: SCRIPT_PERMISSIONS, sessionWithSecondFactor: true });
  const p2 = await setupTestEnvironment({ scope: 'partner', rolePermissions: SCRIPT_PERMISSIONS, sessionWithSecondFactor: true });
  const orgA = p1.organization.id as string;
  const orgB = (await createOrganization({ partnerId: p1.partner.id })).id as string;
  const orgC = p2.organization.id as string;
  return { p1, p2, orgA, orgB, orgC, partner1: p1.partner.id as string, partner2: p2.partner.id as string };
}

async function limitPartnerUserTo(env: TestEnvironment, orgIds: string[]) {
  await getTestDb()
    .update(partnerUsers)
    .set({ orgAccess: 'selected', orgIds })
    .where(eq(partnerUsers.userId, env.user.id));
  await clearPermissionCache(env.user.id);
}

describe('scripts bulk tenancy', () => {
  it('a partner-1 user deleting a partner-2 script id gets NOT_FOUND and the row is untouched', async () => {
    const f = await seedTenancy();
    const foreign = await seedScript({ orgId: f.orgC, partnerId: f.partner2 });
    const foreignShared = await seedScript({ orgId: null, partnerId: f.partner2 });
    const own = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });

    const body = await bulk(f.p1.token, { action: 'delete', ids: [foreign, foreignShared, own] });
    expect(body).toMatchObject({ total: 3, succeeded: 1, unchanged: 0, skipped: 2, failed: 0, skippedReasons: { NOT_FOUND: 2 } });
    expect(body.results).toEqual([
      { id: foreign, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: foreignShared, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: own, outcome: 'succeeded' },
    ]);
    expect((await scriptRow(foreign)).deletedAt).toBeNull();
    expect((await scriptRow(foreignShared)).deletedAt).toBeNull();
    expect((await scriptRow(own)).deletedAt).not.toBeNull();

    // set_category refuses the same way and leaves the category alone.
    const recat = await bulk(f.p1.token, { action: 'set_category', ids: [foreign], category: 'Cleanup' });
    expect(recat.results).toEqual([{ id: foreign, outcome: 'skipped', code: 'NOT_FOUND' }]);
    expect((await scriptRow(foreign)).category).toBe('Maintenance');
  });

  it('an organization-scope user gets NOT_FOUND for a script of another organization of the same partner', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: SCRIPT_PERMISSIONS, sessionWithSecondFactor: true });
    const orgB = (await createOrganization({ partnerId: env.partner.id })).id as string;
    const mine = await seedScript({ orgId: env.organization.id, partnerId: env.partner.id });
    const sibling = await seedScript({ orgId: orgB, partnerId: env.partner.id });
    const shared = await seedScript({ orgId: null, partnerId: env.partner.id });

    const body = await bulk(env.token, { action: 'delete', ids: [mine, sibling, shared] });
    expect(body.results).toEqual([
      { id: mine, outcome: 'succeeded' },
      { id: sibling, outcome: 'skipped', code: 'NOT_FOUND' },
      // The partner's shared script is visible to the organization, read-only.
      { id: shared, outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
    ]);
    expect((await scriptRow(sibling)).deletedAt).toBeNull();
    expect((await scriptRow(shared)).deletedAt).toBeNull();
  });

  it('a partner user limited to selected organizations gets NOT_FOUND outside them and PARTNER_WIDE_FORBIDDEN on a shared script', async () => {
    const f = await seedTenancy();
    await limitPartnerUserTo(f.p1, [f.orgA]);
    const inA = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const inB = await seedScript({ orgId: f.orgB, partnerId: f.partner1 });
    const shared = await seedScript({ orgId: null, partnerId: f.partner1 });

    const body = await bulk(f.p1.token, { action: 'set_category', ids: [inA, inB, shared], category: 'Cleanup' });
    expect(body.results).toEqual([
      { id: inA, outcome: 'succeeded' },
      { id: inB, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: shared, outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
    ]);
    expect((await scriptRow(inA)).category).toBe('Cleanup');
    expect((await scriptRow(inB)).category).toBe('Maintenance');
    expect((await scriptRow(shared)).category).toBe('Maintenance');

    // The row route answers the same script the same way.
    const row = await request(f.p1.token, 'DELETE', `/${inB}`);
    expect(row.status).toBe(404);
  });

  it('a site-limited user is judged as the row routes judge them: scripts carry no site, so the organization decides', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: SCRIPT_PERMISSIONS, sessionWithSecondFactor: true });
    await getTestDb()
      .update(organizationUsers)
      .set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    await clearPermissionCache(env.user.id);
    const viaRow = await seedScript({ orgId: env.organization.id, partnerId: env.partner.id });
    const viaBulk = await seedScript({ orgId: env.organization.id, partnerId: env.partner.id });

    const row = await request(env.token, 'DELETE', `/${viaRow}`);
    expect(row.status, await row.clone().text()).toBe(200);
    const body = await bulk(env.token, { action: 'delete', ids: [viaBulk] });
    expect(body.results).toEqual([{ id: viaBulk, outcome: 'succeeded' }]);
  });
});

describe('scripts bulk isolation and outcomes', () => {
  it('one failing item does not roll back the others', async () => {
    const f = await seedTenancy();
    const first = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const failing = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const last = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });

    // A real database error inside the failing item's own transaction.
    const fn = `bulk_fail_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await getTestDb().execute(sql.raw(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.id = '${failing}'::uuid THEN RAISE EXCEPTION 'simulated failure for one script'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${fn} BEFORE UPDATE ON scripts FOR EACH ROW EXECUTE FUNCTION ${fn}();
    `));
    let body: ScriptBulkResult;
    try {
      body = await bulk(f.p1.token, { action: 'delete', ids: [first, failing, last] });
    } finally {
      await getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${fn} ON scripts; DROP FUNCTION IF EXISTS ${fn}();`));
    }

    expect(body).toMatchObject({ total: 3, succeeded: 2, skipped: 0, failed: 1 });
    expect(body.results).toEqual([
      { id: first, outcome: 'succeeded' },
      { id: failing, outcome: 'failed' },
      { id: last, outcome: 'succeeded' },
    ]);
    expect((await scriptRow(first)).deletedAt).not.toBeNull();
    expect((await scriptRow(failing)).deletedAt).toBeNull();
    expect((await scriptRow(last)).deletedAt).not.toBeNull();

    await expect.poll(async () => (await auditFor([first, failing, last], 'script.delete')).map((r) => r.resourceId).sort())
      .toEqual([first, last].sort());
  });

  it('#14729: while a later script is still running, the earlier committed script already has its audit row', async () => {
    const f = await seedTenancy();
    const first = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const held = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });

    let auditedWhileHeld: Array<{ resourceId: string | null }> = [];
    const body = await holdItemMidway(
      { table: 'scripts', event: 'UPDATE', blockedId: held },
      () => bulk(f.p1.token, { action: 'delete', ids: [first, held] }),
      async () => {
        // Read once, no polling.
        auditedWhileHeld = (await auditFor([first, held], 'script.delete')).map((r) => ({ resourceId: r.resourceId }));
      },
    );

    expect(auditedWhileHeld).toEqual([{ resourceId: first }]);
    expect(body.results).toEqual([{ id: first, outcome: 'succeeded' }, { id: held, outcome: 'failed' }]);
    expect((await scriptRow(held)).deletedAt).toBeNull();
  });

  it('#14729: a script whose transaction fails at commit writes no success audit; the next one is audited', async () => {
    const f = await seedTenancy();
    const failing = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const next = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });

    const body = await failItemAtCommit(
      { table: 'scripts', event: 'UPDATE', failingId: failing },
      () => bulk(f.p1.token, { action: 'delete', ids: [failing, next] }),
    );

    expect(body.results).toEqual([{ id: failing, outcome: 'failed' }, { id: next, outcome: 'succeeded' }]);
    expect((await scriptRow(failing)).deletedAt).toBeNull();
    await expect.poll(async () => (await auditFor([next], 'script.delete')).length).toBe(1);
    expect((await auditFor([failing, next], 'script.delete')).map((r) => r.resourceId)).toEqual([next]);
  });

  it('refusals, a re-run and one batchId on every script.delete audit', async () => {
    const f = await seedTenancy();
    const site = await createSite({ orgId: f.orgA });
    const device = await createDevice({ orgId: f.orgA, siteId: site.id });
    const system = await seedScript({ orgId: null, partnerId: null, isSystem: true });
    const busy = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    await getTestDb().insert(scriptExecutions).values({ scriptId: busy, deviceId: device.id, orgId: f.orgA, status: 'running' });
    const a = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const b = await seedScript({ orgId: f.orgB, partnerId: f.partner1 });

    const body = await bulk(f.p1.token, { action: 'delete', ids: [system, busy, a, b] });
    expect(body).toMatchObject({
      total: 4, succeeded: 2, unchanged: 0, skipped: 2, failed: 0,
      skippedReasons: { SYSTEM_SCRIPT_READ_ONLY: 1, ACTIVE_EXECUTIONS: 1 },
    });
    expect((await scriptRow(system)).deletedAt).toBeNull();
    expect((await scriptRow(busy)).deletedAt).toBeNull();

    await expect.poll(async () => (await auditFor([a, b], 'script.delete')).length).toBe(2);
    const audits = await auditFor([a, b], 'script.delete');
    for (const audit of audits) expect((audit.details as { batchId?: string }).batchId).toBe(body.batchId);
    expect(audits.map((r) => r.orgId).sort()).toEqual([f.orgA, f.orgB].sort());

    // The same request again: what the first run deleted is unchanged, and
    // writes no second audit.
    const again = await bulk(f.p1.token, { action: 'delete', ids: [a, b] });
    expect(again).toMatchObject({ total: 2, succeeded: 0, unchanged: 2, skipped: 0, failed: 0 });
    expect(again.batchId).not.toBe(body.batchId);
    // Audits are written in order after each request; once a later delete's
    // audit has landed, a second audit for a or b would have landed too.
    const later = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    expect((await bulk(f.p1.token, { action: 'delete', ids: [later] })).succeeded).toBe(1);
    await expect.poll(async () => (await auditFor([later], 'script.delete')).length).toBe(1);
    expect(await auditFor([a, b], 'script.delete')).toHaveLength(2);
  });

  it('set_category changes the category only, keeps the version, and a re-run is unchanged', async () => {
    const f = await seedTenancy();
    const a = await seedScript({ orgId: f.orgA, partnerId: f.partner1 });
    const before = await scriptRow(a);

    const body = await bulk(f.p1.token, { action: 'set_category', ids: [a], category: 'Cleanup' });
    expect(body.results).toEqual([{ id: a, outcome: 'succeeded' }]);
    const after = await scriptRow(a);
    expect(after.category).toBe('Cleanup');
    expect(after.version).toBe(before.version);

    await expect.poll(async () => (await auditFor([a], 'script.update')).length).toBe(1);
    const [audit] = await auditFor([a], 'script.update');
    expect(audit!.details).toMatchObject({ changedFields: ['category'], batchId: body.batchId });

    const again = await bulk(f.p1.token, { action: 'set_category', ids: [a], category: 'Cleanup' });
    expect(again.results).toEqual([{ id: a, outcome: 'unchanged' }]);
  });
});
