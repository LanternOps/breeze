/**
 * Inserts whose ON CONFLICT names a partial index or an index on an expression
 * keep working once Postgres reuses a generic plan for them, on real Postgres.
 *
 * With DB_AUTO_PREPARE=on such an insert becomes a prepared statement. After
 * five custom plans Postgres may switch to a generic plan, in which a bound
 * value is unknown, so it cannot match the index and every further
 * execution on that connection fails with 42P10. Each case therefore runs one
 * writer more often than that on a single pooled connection and checks that a
 * generic plan was really used. `onConflictLiteralArbiter.contract.test.ts`
 * is the guard over all writers.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  // Read once, when the database module loads: every statement is prepared
  // from its first run on, and all of them run on one backend.
  process.env.DB_AUTO_PREPARE = 'on';
  process.env.DB_AUTO_PREPARE_MIN_HITS = '1';
  process.env.DB_POOL_MAX = '1';
});

import { startAutoPrepareCounting, stopAutoPrepareLog } from '../../db/autoPrepare';
import { db, withSystemDbAccessContext } from '../../db';
import { patchApprovals, patches } from '../../db/schema';
import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { upsertPatchApproval } from '../../routes/patches/helpers';
import { createActionIntent } from '../../services/actionIntents/intentService';
import { PERMISSIONS } from '../../services/permissions';
import { createSelfHostedIntegration, upsertConnection } from '../../services/unifi/unifiConnectionService';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';

/** More than the five custom plans that come first. */
const RUNS = 12;

beforeEach(() => startAutoPrepareCounting(() => {}));
afterEach(() => stopAutoPrepareLog());

/** Checks that each of the `count` ON CONFLICT inserts into `table` ran with a generic plan. */
async function expectGenericPlans(table: string, count = 1): Promise<void> {
  const rows = (await withSystemDbAccessContext(() => db.execute(sql.raw(`
    SELECT statement, sum(generic_plans)::int AS n FROM pg_prepared_statements
     WHERE statement ~* 'insert into "?${table}"?\\s.*on conflict' AND statement NOT LIKE '%pg_prepared_statements%'
     GROUP BY statement`)))) as unknown as Array<{ statement: string; n: number }>;
  expect(rows).toHaveLength(count);
  expect(rows.filter((row) => row.n === 0)).toEqual([]);
}

describe('ON CONFLICT with a generic plan', () => {
  it('creates approval requests', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const role = await createRole({ scope: 'organization', orgId: org.id });
    await grantRolePermissions(role.id, [PERMISSIONS.APPROVALS_DECIDE]);
    const [requester, approver] = await Promise.all(['req', 'apr'].map((name) =>
      createUser({ partnerId: partner.id, orgId: org.id, email: `${name}-${randomUUID()}@generic-plan.test` })));
    await assignUserToOrganization(requester!.id, org.id, role.id);
    await assignUserToOrganization(approver!.id, org.id, role.id);
    const apiKeyId = randomUUID();
    const auth: AuthContext = {
      principal: { kind: 'api_key', apiKeyId },
      user: { id: requester!.id, email: requester!.email, name: 'API Key: ci', isPlatformAdmin: false },
      token: {} as AuthContext['token'],
      partnerId: partner.id,
      orgId: org.id,
      scope: 'organization',
      accessibleOrgIds: [org.id],
      ...buildOrgAccessClosures([org.id]),
    };
    const create = (n: number, input: Record<string, unknown>) => createActionIntent(auth, {
      toolName: 'restore_snapshot',
      input,
      source: 'mcp_api',
      orgId: org.id,
      idempotencyKey: `mcp:v1:${apiKeyId}:${n}`,
      correlationId: randomUUID(),
      requestingClientLabel: 'MCP · ci',
      maxLiveForOrigin: 100,
    });

    const input = { snapshotId: randomUUID(), deviceId: randomUUID() };
    const ids: string[] = [];
    for (let n = 0; n < RUNS; n += 1) ids.push((await create(n, input)).id);
    expect(new Set(ids).size).toBe(RUNS);
    await expectGenericPlans('action_intents');
    // The index still decides: the same live request again is the same row.
    expect((await create(0, input)).id).toBe(ids[0]);
  }, 120_000);

  it('saves a UniFi connection of either kind', async () => {
    const partner = await createPartner();
    const ids = new Set<string>();
    for (let n = 0; n < RUNS; n += 1) {
      ids.add((await withSystemDbAccessContext(() => createSelfHostedIntegration(db, partner.id, { accountLabel: `L${n}` }))).id);
    }
    for (let n = 0; n < RUNS; n += 1) {
      ids.add((await withSystemDbAccessContext(() => upsertConnection(db, partner.id, {
        apiKey: `key-${n}`, baseUrl: 'https://api.ui.com', accountLabel: `C${n}`,
      }))).id);
    }
    expect(ids.size).toBe(1);
    await expectGenericPlans('unifi_integrations', 2);
  }, 120_000);

  it('approves patches in bulk, and declines one of them again', async () => {
    const partner = await createPartner();
    const auth = { scope: 'system', partnerOrgAccess: null } as const;
    await withSystemDbAccessContext(async () => {
      const rows = await db.insert(patches).values(Array.from({ length: RUNS }, (_, n) => ({
        source: 'microsoft' as const, externalId: `KB-${n}-${randomUUID()}`, title: `Update ${n}`,
      }))).returning({ id: patches.id });
      // One transaction, as the bulk route has it: a failure here loses all of them.
      for (const { id } of rows) {
        await upsertPatchApproval({ partnerId: partner.id, patchId: id, ringId: null, status: 'approved', approvedAt: new Date() }, auth);
      }
      await upsertPatchApproval({ partnerId: partner.id, patchId: rows[0]!.id, ringId: null, status: 'rejected', notes: 'breaks printing' }, auth);
    });
    const stored = await withSystemDbAccessContext(() =>
      db.select({ status: patchApprovals.status }).from(patchApprovals).where(eq(patchApprovals.partnerId, partner.id)));
    expect(stored.map((row) => row.status).sort()).toEqual([...Array<string>(RUNS - 1).fill('approved'), 'rejected']);
    await expectGenericPlans('patch_approvals');
  }, 120_000);
});
