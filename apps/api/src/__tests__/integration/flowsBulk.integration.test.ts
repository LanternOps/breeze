/**
 * #7947 W6a on real Postgres: POST /flows/bulk.
 *
 * Route requests use the production auth middleware (bearer tokens) and run
 * as the unprivileged application role under forced RLS; each flow is its own
 * transaction (lib/bulkOps.ts runBulkItems). Fixture writes and the checks
 * after use the privileged integration connection. The global setup resets
 * the database between tests.
 *
 * Covered: another tenant's flow is NOT_FOUND and untouched; one enable that
 * fails validation does not stop the next; a site-limited caller and an
 * organization-limited partner caller get the row routes' per-flow refusals,
 * from the flow's current row; one batchId on every audit row of a request.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import { createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { db, withDbAccessContext } from '../../db';
import { auditLogs, flows, organizationUsers, partnerUsers } from '../../db/schema';
import { flowsRoutes } from '../../routes/flows';
import type { FlowBulkResult } from '../../routes/flowsBulk';
import { clearPermissionCache } from '../../services/permissions';
import { SYSTEM_CTX } from './helpers/flowRls';
import { failItemAtCommit, holdItemMidway } from './helpers/bulkAuditTiming';

const AUTOMATIONS = [
  { resource: 'automations', action: 'read' },
  { resource: 'automations', action: 'write' },
  { resource: 'automations', action: 'delete' },
];

const VALID = { version: 1, name: 'Bulk', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'wait', input: { minutes: 1 } }] };
const INVALID = { version: 1, name: 'Bulk', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'no_such_tool', input: {} }] };

function app(): Hono {
  const instance = new Hono();
  instance.route('/flows', flowsRoutes);
  return instance;
}

async function bulk(token: string, body: unknown): Promise<{ status: number; body: FlowBulkResult }> {
  const res = await app().request('/flows/bulk', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as FlowBulkResult };
}

async function seedFlow(owner: { orgId?: string; partnerId?: string }, definition: Record<string, unknown> = VALID): Promise<string> {
  const [row] = await getTestDb().insert(flows).values({
    orgId: owner.orgId ?? null,
    partnerId: owner.orgId ? null : owner.partnerId ?? null,
    slug: `bulk_${randomUUID().slice(0, 8)}`,
    name: 'Bulk',
    definition,
    effectiveTier: 1,
  }).returning({ id: flows.id });
  return row!.id;
}

async function flowState(ids: string[]): Promise<Record<string, string | undefined>> {
  const rows = await getTestDb().select({ id: flows.id, status: flows.status }).from(flows).where(inArray(flows.id, ids));
  return Object.fromEntries(ids.map((id) => [id, rows.find((r) => r.id === id)?.status]));
}

function outcomes(result: FlowBulkResult): Record<string, string> {
  return Object.fromEntries(result.results.map((r) => [r.id, r.code ? `${r.outcome}:${r.code}` : r.outcome]));
}

async function orgEnv(): Promise<TestEnvironment> {
  return setupTestEnvironment({ scope: 'organization', rolePermissions: AUTOMATIONS, sessionWithSecondFactor: true });
}

describe('POST /flows/bulk on real Postgres (#7947 W6a)', () => {
  it('runs as breeze_app without BYPASSRLS', async () => {
    const [row] = await withDbAccessContext(SYSTEM_CTX, () =>
      db.execute(sql`select current_user as role, (select rolbypassrls from pg_roles where rolname = current_user) as bypass`));
    expect(row).toMatchObject({ role: 'breeze_app', bypass: false });
  });

  it('a flow id of another tenant is NOT_FOUND and its row is untouched; the caller\'s own flow is written', async () => {
    const mine = await orgEnv();
    const other = await orgEnv(); // another partner and organization
    const own = await seedFlow({ orgId: mine.organization.id });
    const foreign = await seedFlow({ orgId: other.organization.id });

    const del = await bulk(mine.token, { action: 'delete_draft', items: [{ id: foreign, expectedVersion: 1 }, { id: own, expectedVersion: 1 }] });
    expect(del.status).toBe(200);
    expect(outcomes(del.body)).toEqual({ [foreign]: 'skipped:NOT_FOUND', [own]: 'succeeded' });
    expect(await flowState([own, foreign])).toEqual({ [own]: undefined, [foreign]: 'draft' });

    // Enable and disable reach the other tenant's flow no better.
    const foreignEnabled = await bulk(other.token, { action: 'enable', items: [{ id: foreign, expectedVersion: 1 }] });
    expect(outcomes(foreignEnabled.body)).toEqual({ [foreign]: 'succeeded' });
    const dis = await bulk(mine.token, { action: 'disable', items: [{ id: foreign }] });
    expect(outcomes(dis.body)).toEqual({ [foreign]: 'skipped:NOT_FOUND' });
    const en = await bulk(mine.token, { action: 'enable', items: [{ id: foreign, expectedVersion: 1 }] });
    expect(outcomes(en.body)).toEqual({ [foreign]: 'skipped:NOT_FOUND' });
    expect(await flowState([foreign])).toEqual({ [foreign]: 'enabled' });
  });

  it('one enable that fails validation does not stop the next; a re-run is unchanged; delete of a published flow is FLOW_HAS_HISTORY', async () => {
    const env = await orgEnv();
    const bad = await seedFlow({ orgId: env.organization.id }, INVALID);
    const good = await seedFlow({ orgId: env.organization.id });
    const later = await seedFlow({ orgId: env.organization.id });

    const first = await bulk(env.token, {
      action: 'enable',
      items: [{ id: bad, expectedVersion: 1 }, { id: good, expectedVersion: 1 }, { id: later, expectedVersion: 2 }],
    });
    expect(first.status).toBe(200);
    expect(outcomes(first.body)).toEqual({ [bad]: 'skipped:VALIDATION_FAILED', [good]: 'succeeded', [later]: 'skipped:VERSION_CONFLICT' });
    expect(first.body).toMatchObject({ total: 3, succeeded: 1, skipped: 2, failed: 0, skippedReasons: { VALIDATION_FAILED: 1, VERSION_CONFLICT: 1 } });
    expect(await flowState([bad, good, later])).toEqual({ [bad]: 'draft', [good]: 'enabled', [later]: 'draft' });

    const again = await bulk(env.token, { action: 'enable', items: [{ id: good, expectedVersion: 1 }] });
    expect(outcomes(again.body)).toEqual({ [good]: 'unchanged:ALREADY_ENABLED' });

    const del = await bulk(env.token, { action: 'delete_draft', items: [{ id: good, expectedVersion: 1 }, { id: later, expectedVersion: 1 }] });
    expect(outcomes(del.body)).toEqual({ [good]: 'skipped:FLOW_HAS_HISTORY', [later]: 'succeeded' });

    const dis = await bulk(env.token, { action: 'disable', items: [{ id: good }, { id: bad }] });
    expect(outcomes(dis.body)).toEqual({ [good]: 'succeeded', [bad]: 'unchanged:NOT_ENABLED' });
    expect(await flowState([good, later])).toEqual({ [good]: 'disabled', [later]: undefined });
  });

  it('a site-limited caller is refused enable and disable per flow (the delegation ceiling)', async () => {
    const env = await orgEnv();
    const a = await seedFlow({ orgId: env.organization.id });
    const b = await seedFlow({ orgId: env.organization.id });
    // Enabled while unrestricted, then the user's organization membership gains a site ceiling.
    expect(outcomes((await bulk(env.token, { action: 'enable', items: [{ id: b, expectedVersion: 1 }] })).body)).toEqual({ [b]: 'succeeded' });
    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    await clearPermissionCache(env.user.id);

    const en = await bulk(env.token, { action: 'enable', items: [{ id: a, expectedVersion: 1 }] });
    expect(en.status).toBe(200);
    expect(outcomes(en.body)).toEqual({ [a]: 'skipped:DELEGATION_SCOPE_RESTRICTED' });
    // The flow runs for the whole organization, so stopping it is no decision of one site.
    const dis = await bulk(env.token, { action: 'disable', items: [{ id: b }] });
    expect(outcomes(dis.body)).toEqual({ [b]: 'skipped:DELEGATION_SCOPE_RESTRICTED' });
    expect(await flowState([a, b])).toEqual({ [a]: 'draft', [b]: 'enabled' });
  });

  it('an organization-limited partner caller: a flow of an organization it does not reach is NOT_FOUND, a partner-wide flow PARTNER_WIDE_FORBIDDEN', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: AUTOMATIONS, sessionWithSecondFactor: true });
    const reached = env.organization.id;
    const unreached = (await createOrganization({ partnerId: env.partner.id })).id as string;
    await createSite({ orgId: unreached });
    const inReached = await seedFlow({ orgId: reached });
    const inUnreached = await seedFlow({ orgId: unreached });
    const partnerWide = await seedFlow({ partnerId: env.partner.id });
    await getTestDb().update(partnerUsers).set({ orgAccess: 'selected', orgIds: [reached] })
      .where(and(eq(partnerUsers.userId, env.user.id), eq(partnerUsers.partnerId, env.partner.id)));
    await clearPermissionCache(env.user.id);

    const items = [inReached, inUnreached, partnerWide].map((id) => ({ id, expectedVersion: 1 }));
    const en = await bulk(env.token, { action: 'enable', items });
    expect(outcomes(en.body)).toEqual({
      [inReached]: 'succeeded',
      [inUnreached]: 'skipped:NOT_FOUND',
      [partnerWide]: 'skipped:PARTNER_WIDE_FORBIDDEN',
    });
    const del = await bulk(env.token, { action: 'delete_draft', items: items.slice(1) });
    expect(outcomes(del.body)).toEqual({ [inUnreached]: 'skipped:NOT_FOUND', [partnerWide]: 'skipped:PARTNER_WIDE_FORBIDDEN' });
    expect(await flowState([inReached, inUnreached, partnerWide])).toEqual({ [inReached]: 'enabled', [inUnreached]: 'draft', [partnerWide]: 'draft' });
  });

  it('every flow.disable audit row of one request carries its batchId', async () => {
    const env = await orgEnv();
    const ids = [await seedFlow({ orgId: env.organization.id }), await seedFlow({ orgId: env.organization.id })];
    await bulk(env.token, { action: 'enable', items: ids.map((id) => ({ id, expectedVersion: 1 })) });
    const dis = await bulk(env.token, { action: 'disable', items: ids.map((id) => ({ id })) });
    expect(dis.body).toMatchObject({ succeeded: 2 });

    // The audit write is fire-and-forget (services/auditEvents.ts writeAuditEvent).
    const rows = await waitFor(async () => {
      const found = await getTestDb().select({ resourceId: auditLogs.resourceId, details: auditLogs.details }).from(auditLogs)
        .where(and(eq(auditLogs.action, 'flow.disable'), inArray(auditLogs.resourceId, ids)));
      return found.length === 2 ? found : null;
    });
    expect(rows.map((r) => (r.details as { batchId?: string }).batchId)).toEqual([dis.body.batchId, dis.body.batchId]);
  });

  it('#14729: a flow whose transaction fails at commit writes no success audit, for enable, disable and delete_draft; the next flow is audited', async () => {
    const env = await orgEnv();
    const audited = async (ids: string[], action: string) => (await getTestDb()
      .select({ resourceId: auditLogs.resourceId }).from(auditLogs)
      .where(and(eq(auditLogs.action, action), inArray(auditLogs.resourceId, ids)))).map((r) => r.resourceId);
    const cases = [
      { action: 'enable', event: 'UPDATE', audit: 'flow.enable', after: ['draft', 'enabled'] },
      { action: 'disable', event: 'UPDATE', audit: 'flow.disable', after: ['enabled', 'disabled'] },
      { action: 'delete_draft', event: 'DELETE', audit: 'flow.draft.delete', after: ['draft', undefined] },
    ] as const;
    for (const c of cases) {
      const failing = await seedFlow({ orgId: env.organization.id });
      const next = await seedFlow({ orgId: env.organization.id });
      if (c.action === 'disable') {
        await bulk(env.token, { action: 'enable', items: [failing, next].map((id) => ({ id, expectedVersion: 1 })) });
      }

      const res = await failItemAtCommit(
        { table: 'flows', event: c.event, failingId: failing },
        () => bulk(env.token, { action: c.action, items: [failing, next].map((id) => ({ id, expectedVersion: 1 })) }),
      );

      expect(res.status, c.action).toBe(200);
      expect(outcomes(res.body), c.action).toEqual({ [failing]: 'failed', [next]: 'succeeded' });
      expect(await flowState([failing, next]), c.action).toEqual({ [failing]: c.after[0], [next]: c.after[1] });
      // The failing flow's audit would have been started before the next flow's.
      await waitFor(async () => ((await audited([next], c.audit)).length === 1 ? true : null));
      expect(await audited([failing, next], c.audit), c.action).toEqual([next]);
    }
  });

  it('#14729: while a later flow is still running, the earlier committed flow already has its audit row', async () => {
    const env = await orgEnv();
    const first = await seedFlow({ orgId: env.organization.id });
    const held = await seedFlow({ orgId: env.organization.id });
    await bulk(env.token, { action: 'enable', items: [first, held].map((id) => ({ id, expectedVersion: 1 })) });

    let auditedWhileHeld: Array<{ resourceId: string | null }> = [];
    const res = await holdItemMidway(
      { table: 'flows', event: 'UPDATE', blockedId: held },
      () => bulk(env.token, { action: 'disable', items: [{ id: first }, { id: held }] }),
      async () => {
        // Read once, no polling.
        auditedWhileHeld = await getTestDb().select({ resourceId: auditLogs.resourceId }).from(auditLogs)
          .where(and(eq(auditLogs.action, 'flow.disable'), inArray(auditLogs.resourceId, [first, held])));
      },
    );

    expect(auditedWhileHeld).toEqual([{ resourceId: first }]);
    expect(outcomes(res.body)).toEqual({ [first]: 'succeeded', [held]: 'failed' });
    expect(await flowState([first, held])).toEqual({ [first]: 'disabled', [held]: 'enabled' });
  });
});

async function waitFor<T>(probe: () => Promise<T | null>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
