/**
 * Moving a human API key onto a service principal, against real PostgreSQL.
 *
 * The service runs through the production `db` pool as `breeze_app` under
 * forced RLS. The race cases hold the key's row lock from a third connection
 * so both sides have read the key before either writes; the guarded UPDATE
 * (or, for an administrator's takeover, the row lock its transaction takes)
 * then decides who wins.
 */
import './setup';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { apiKeys, organizationUsers, servicePrincipals, users } from '../../db/schema';
import {
  ApiKeyNotFoundError,
  migrateHumanKeyToServicePrincipal,
  rotateServicePrincipalKey,
} from '../../services/servicePrincipals';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

function orgContext(orgId: string, userId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId };
}

async function seedOrg() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const creator = await createUser({ partnerId: partner.id, orgId: org.id, withMembership: true });
  const admin = await createUser({ partnerId: partner.id, orgId: org.id, withMembership: true });
  return { partner, org, creator, admin };
}

async function insertPrincipal(orgId: string, createdBy: string, name = 'Automation') {
  const [row] = await getTestDb()
    .insert(servicePrincipals)
    .values({ orgId, name, scopes: ['ai:read'], createdBy })
    .returning();
  return row!;
}

async function insertHumanKey(orgId: string, createdBy: string) {
  const id = randomUUID();
  await getTestDb().insert(apiKeys).values({
    id,
    orgId,
    name: 'Nightly job',
    keyHash: `hash-${id}`,
    keyPrefix: 'brz_test',
    scopes: ['ai:read'],
    createdBy,
  });
  return id;
}

async function readKey(id: string) {
  const [row] = await getTestDb()
    .select({ status: apiKeys.status, principalType: apiKeys.principalType, principalId: apiKeys.principalId })
    .from(apiKeys)
    .where(eq(apiKeys.id, id));
  return row!;
}

function migrateAs(orgId: string, actorId: string, keyId: string, principalId: string) {
  return withDbAccessContext(orgContext(orgId, actorId), () =>
    migrateHumanKeyToServicePrincipal(keyId, principalId, actorId),
  );
}

type Tx = Parameters<Parameters<ReturnType<typeof getTestDb>['transaction']>[0]>[0];

async function backendPid(tx: Tx): Promise<number> {
  const rows = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as Array<{ pid: number }>;
  return Number(rows[0]!.pid);
}

/**
 * Waits until `count` statements matching `pattern` are queued behind the lock
 * the holder transaction `holderPid` took: blocked by it directly, or by a
 * statement already waiting behind it. Only this test's own statements can be
 * queued behind its holder, so a blocked statement of another file is never
 * counted.
 */
async function waitForStatementsBlockedBehind(holderPid: number, count: number, pattern: RegExp): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const waiting = (await getTestDb().execute(sql`
      SELECT pid, pg_blocking_pids(pid) AS blockers, query FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `)) as unknown as Array<{ pid: number; blockers: number[]; query: string }>;
    const queued = new Set<number>([holderPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const row of waiting) {
        if (!queued.has(row.pid) && row.blockers.some((b) => queued.has(Number(b)))) {
          queued.add(row.pid);
          grew = true;
        }
      }
    }
    const matching = waiting.filter((row) => row.pid !== holderPid && queued.has(row.pid) && pattern.test(row.query));
    if (matching.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`expected ${count} statement(s) matching ${pattern} blocked behind ${holderPid}`);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function uniqueEmail(label: string): string {
  return `${label}-${randomUUID()}@example.test`;
}

/** An active key with a real secret, so authentication can be exercised. */
async function insertKeyWithSecret(opts: {
  orgId: string;
  createdBy: string;
  principalId?: string;
}): Promise<{ id: string; rawKey: string }> {
  const rawKey = `brz_${randomBytes(24).toString('hex')}`;
  const [row] = await getTestDb()
    .insert(apiKeys)
    .values({
      orgId: opts.orgId,
      name: `Nightly job ${randomUUID().slice(0, 8)}`,
      keyHash: sha256(rawKey),
      keyPrefix: rawKey.slice(0, 12),
      scopes: ['ai:read'],
      createdBy: opts.createdBy,
      principalType: opts.principalId ? 'service' : 'human',
      principalId: opts.principalId ?? null,
    })
    .returning({ id: apiKeys.id });
  return { id: row!.id, rawKey };
}

async function readKeyRow(id: string) {
  const [row] = await getTestDb().select().from(apiKeys).where(eq(apiKeys.id, id));
  return row!;
}

let app: Hono;

beforeAll(async () => {
  const { Hono: HonoCtor } = await import('hono');
  const { apiKeyAuthMiddleware } = await import('../../middleware/apiKeyAuth');
  const { mcpServerRoutes } = await import('../../routes/mcpServer');
  app = new HonoCtor();
  app.get('/keytest/protected', apiKeyAuthMiddleware, (c) => c.json({ ok: true }));
  app.route('/api/v1/mcp', mcpServerRoutes);
});

async function restStatus(rawKey: string): Promise<number> {
  const res = await app.request('/keytest/protected', { headers: { 'X-API-Key': rawKey } });
  return res.status;
}

let rpcId = 0;
async function callTool(rawKey: string, name: string, args: Record<string, unknown> = {}) {
  const res = await app.request('/api/v1/mcp/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

/**
 * An organization where the key's creator held sites read (among others), and
 * the administrator who adopts the key holds devices read only. The creator's
 * account is then disabled, membership row intact, so a key still acting as
 * the creator would keep the sites permission.
 */
async function adoptionFixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });

  const creatorRole = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  // What a human key's ai:read scope needs its creator to hold, plus sites read.
  await grantRolePermissions(creatorRole.id, ['devices', 'alerts', 'scripts', 'automations', 'sites'].map((resource) => ({ resource, action: 'read' })));
  const creator = await createUser({ partnerId: partner.id, orgId: org.id, email: uniqueEmail('creator') });
  await assignUserToOrganization(creator.id, org.id, creatorRole.id);

  const adminRole = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(adminRole.id, [{ resource: 'devices', action: 'read' }]);
  const admin = await createUser({ partnerId: partner.id, orgId: org.id, email: uniqueEmail('admin') });
  await assignUserToOrganization(admin.id, org.id, adminRole.id);

  const principal = await insertPrincipal(org.id, admin.id);
  const otherKey = await insertKeyWithSecret({ orgId: org.id, createdBy: admin.id, principalId: principal.id });
  const key = await insertKeyWithSecret({ orgId: org.id, createdBy: creator.id });

  await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, creator.id));
  return { partner, org, creator, admin, principal, otherKey, key };
}

describe('migrate-key on a real database', () => {
  runDb('the creator moves their own live key', async () => {
    const { org, creator } = await seedOrg();
    const principal = await insertPrincipal(org.id, creator.id);
    const keyId = await insertHumanKey(org.id, creator.id);

    const migrated = await migrateAs(org.id, creator.id, keyId, principal.id);

    expect(migrated.principalId).toBe(principal.id);
    expect(await readKey(keyId)).toEqual({ status: 'active', principalType: 'service', principalId: principal.id });
  });

  runDb('an administrator moves a key whose creator was disabled or removed from the org', async () => {
    const { partner, org, creator, admin } = await seedOrg();
    const principal = await insertPrincipal(org.id, admin.id);
    const disabledCreatorKey = await insertHumanKey(org.id, creator.id);
    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, creator.id));

    const removed = await createUser({ partnerId: partner.id, orgId: org.id, withMembership: true });
    const removedCreatorKey = await insertHumanKey(org.id, removed.id);
    await getTestDb().delete(organizationUsers).where(eq(organizationUsers.userId, removed.id));

    for (const keyId of [disabledCreatorKey, removedCreatorKey]) {
      const migrated = await migrateAs(org.id, admin.id, keyId, principal.id);
      expect(migrated.principalId).toBe(principal.id);
      expect(await readKey(keyId)).toEqual({ status: 'active', principalType: 'service', principalId: principal.id });
    }
  });

  runDb('an administrator cannot move a live colleague\'s key, and is told it does not exist', async () => {
    const { org, creator, admin } = await seedOrg();
    const principal = await insertPrincipal(org.id, admin.id);
    const keyId = await insertHumanKey(org.id, creator.id);

    const refusal = await migrateAs(org.id, admin.id, keyId, principal.id).catch((e) => e);
    const missing = await migrateAs(org.id, admin.id, randomUUID(), principal.id).catch((e) => e);

    expect(refusal).toBeInstanceOf(ApiKeyNotFoundError);
    expect(missing).toBeInstanceOf(ApiKeyNotFoundError);
    expect(await readKey(keyId)).toEqual({ status: 'active', principalType: 'human', principalId: null });
  });

  runDb('a caller in another partner cannot reach the key', async () => {
    const a = await seedOrg();
    const b = await seedOrg();
    const keyId = await insertHumanKey(a.org.id, a.creator.id);
    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, a.creator.id));
    const principalInB = await insertPrincipal(b.org.id, b.admin.id);

    const refusal = await migrateAs(b.org.id, b.admin.id, keyId, principalInB.id).catch((e) => e);

    expect(refusal).toBeInstanceOf(ApiKeyNotFoundError);
    expect(await readKey(keyId)).toEqual({ status: 'active', principalType: 'human', principalId: null });
  });

  runDb('two concurrent migrations of one key: one wins, the other is refused', async () => {
    const { org, creator } = await seedOrg();
    const first = await insertPrincipal(org.id, creator.id, 'First');
    const second = await insertPrincipal(org.id, creator.id, 'Second');
    const keyId = await insertHumanKey(org.id, creator.id);

    let outcomes: PromiseSettledResult<Awaited<ReturnType<typeof migrateHumanKeyToServicePrincipal>>>[] = [];
    let pending: Promise<typeof outcomes> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM api_keys WHERE id = ${keyId} FOR UPDATE`);
      pending = Promise.allSettled([
        migrateAs(org.id, creator.id, keyId, first.id),
        migrateAs(org.id, creator.id, keyId, second.id),
      ]);
      // Both have read the live human key and now wait on its row lock.
      await waitForStatementsBlockedBehind(await backendPid(tx), 2, /^update "api_keys"/i);
    });
    outcomes = await pending!;

    const won = outcomes.filter((o) => o.status === 'fulfilled');
    const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ name: 'ApiKeyNotMigratableError' });
    const winner = (won[0] as PromiseFulfilledResult<{ principalId: string | null }>).value.principalId;
    expect([first.id, second.id]).toContain(winner);
    expect(await readKey(keyId)).toEqual({ status: 'active', principalType: 'service', principalId: winner });
  });

  runDb('a key revoked between the read and the write is not moved', async () => {
    const { org, creator } = await seedOrg();
    const principal = await insertPrincipal(org.id, creator.id);
    const keyId = await insertHumanKey(org.id, creator.id);

    let pending: Promise<unknown> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM api_keys WHERE id = ${keyId} FOR UPDATE`);
      pending = migrateAs(org.id, creator.id, keyId, principal.id).catch((e) => e);
      await waitForStatementsBlockedBehind(await backendPid(tx), 1, /^update "api_keys"/i);
      await tx.update(apiKeys).set({ status: 'revoked' }).where(eq(apiKeys.id, keyId));
    });
    const outcome = await pending;

    expect(outcome).toMatchObject({ name: 'ApiKeyNotMigratableError' });
    expect(await readKey(keyId)).toEqual({ status: 'revoked', principalType: 'human', principalId: null });
  });

  runDb('an administrator\'s takeover replaces the secret and makes the administrator the key\'s creator', async () => {
    const f = await adoptionFixture();
    const before = await readKeyRow(f.key.id);

    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);

    expect(adopted.key).toMatch(/^brz_/);
    expect(adopted.key).not.toBe(f.key.rawKey);
    const after = await readKeyRow(f.key.id);
    expect(after).toMatchObject({
      id: before.id,
      name: before.name,
      scopes: before.scopes,
      status: 'active',
      principalType: 'service',
      principalId: f.principal.id,
      createdBy: f.admin.id,
      keyHash: sha256(adopted.key!),
      keyPrefix: adopted.key!.slice(0, 12),
    });

    // REST: the departed creator's copy is dead, the new secret works.
    expect(await restStatus(f.key.rawKey)).toBe(401);
    expect(await restStatus(adopted.key!)).toBe(200);
    // MCP: the same.
    expect((await callTool(f.key.rawKey, 'query_devices')).status).toBe(401);
    expect((await callTool(adopted.key!, 'query_devices')).status).toBe(200);
  });

  runDb('over MCP an adopted key acts with the administrator\'s permissions, not the departed creator\'s', async () => {
    const f = await adoptionFixture();
    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);

    const allowed = await callTool(adopted.key!, 'query_devices');
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.text).error).toBeUndefined();
    expect(allowed.text).not.toContain('Insufficient permissions');

    // The creator held sites read; the administrator does not.
    const refused = await callTool(adopted.key!, 'list_sites');
    expect(refused.status).toBe(200);
    expect(refused.text).toContain('Insufficient permissions: requires sites.read');
  });

  runDb('a takeover leaves the principal\'s other keys working', async () => {
    const f = await adoptionFixture();
    expect(await restStatus(f.otherKey.rawKey)).toBe(200);

    await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);

    expect(await restStatus(f.otherKey.rawKey)).toBe(200);
    expect(await readKeyRow(f.otherKey.id)).toMatchObject({ status: 'active', keyHash: sha256(f.otherKey.rawKey) });
  });

  runDb('a takeover through one principal does not move a key that sits on another principal', async () => {
    const f = await adoptionFixture();
    // A second principal of the same org holds a key the departed creator made.
    const other = await insertPrincipal(f.org.id, f.admin.id, 'Other');
    const onOther = await insertKeyWithSecret({ orgId: f.org.id, createdBy: f.creator.id, principalId: other.id });
    const before = await readKeyRow(onOther.id);

    const refusal = await migrateAs(f.org.id, f.admin.id, onOther.id, f.principal.id).catch((e) => e);

    expect(refusal).toMatchObject({ name: 'ApiKeyNotMigratableError' });
    expect(await readKeyRow(onOther.id)).toMatchObject({
      status: 'active',
      principalType: 'service',
      principalId: other.id,
      createdBy: f.creator.id,
      keyHash: before.keyHash,
      keyPrefix: before.keyPrefix,
    });
  });

  runDb('the creator\'s own move keeps the secret and the creator', async () => {
    const { org, creator } = await seedOrg();
    const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: org.partnerId });
    // What a human key's ai:read scope needs its creator to hold.
    await grantRolePermissions(role.id, ['devices', 'alerts', 'scripts', 'automations'].map((resource) => ({ resource, action: 'read' })));
    await getTestDb().update(organizationUsers).set({ roleId: role.id }).where(eq(organizationUsers.userId, creator.id));
    const principal = await insertPrincipal(org.id, creator.id);
    const key = await insertKeyWithSecret({ orgId: org.id, createdBy: creator.id });
    expect(await restStatus(key.rawKey)).toBe(200);

    const migrated = await migrateAs(org.id, creator.id, key.id, principal.id);

    expect(migrated.key).toBeUndefined();
    expect(await readKeyRow(key.id)).toMatchObject({
      principalType: 'service',
      principalId: principal.id,
      createdBy: creator.id,
      keyHash: sha256(key.rawKey),
    });
    expect(await restStatus(key.rawKey)).toBe(200);
  });

  runDb('two concurrent takeovers of one key: one wins and one secret is issued', async () => {
    const f = await adoptionFixture();
    const secondAdmin = await createUser({ partnerId: f.partner.id, orgId: f.org.id, email: uniqueEmail('admin2') });

    let pending: Promise<PromiseSettledResult<Awaited<ReturnType<typeof migrateHumanKeyToServicePrincipal>>>[]> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM api_keys WHERE id = ${f.key.id} FOR UPDATE`);
      pending = Promise.allSettled([
        migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id),
        migrateAs(f.org.id, secondAdmin.id, f.key.id, f.principal.id),
      ]);
      await waitForStatementsBlockedBehind(await backendPid(tx), 2, /"api_keys"/i);
    });
    const outcomes = await pending!;

    const won = outcomes.filter((o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof migrateHumanKeyToServicePrincipal>>> => o.status === 'fulfilled');
    const lost = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ name: 'ApiKeyNotMigratableError' });
    const issued = won[0]!.value.key!;
    expect(issued).toMatch(/^brz_/);
    const row = await readKeyRow(f.key.id);
    expect(row.keyHash).toBe(sha256(issued));
    expect([f.admin.id, secondAdmin.id]).toContain(row.createdBy);
    expect(await restStatus(issued)).toBe(200);
    expect(await restStatus(f.key.rawKey)).toBe(401);
  });

  runDb('a creator re-activated while a takeover waits keeps the key', async () => {
    const f = await adoptionFixture();

    let pending: Promise<unknown> | undefined;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM api_keys WHERE id = ${f.key.id} FOR UPDATE`);
      // The takeover has already seen the creator as gone and now waits on the key.
      pending = migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id).catch((e) => e);
      await waitForStatementsBlockedBehind(await backendPid(tx), 1, /"api_keys"/i);
      await getTestDb().update(users).set({ status: 'active' }).where(eq(users.id, f.creator.id));
    });
    const outcome = await pending;

    expect(outcome).toBeInstanceOf(ApiKeyNotFoundError);
    expect(await readKeyRow(f.key.id)).toMatchObject({
      principalType: 'human',
      principalId: null,
      createdBy: f.creator.id,
      keyHash: sha256(f.key.rawKey),
    });
    expect(await restStatus(f.key.rawKey)).toBe(200);
  });
});

/** Whether a tools/call answer is a tool result rather than a refusal. */
function toolRan(answer: { status: number; text: string }): boolean {
  if (answer.status !== 200) return false;
  const body = JSON.parse(answer.text) as { error?: unknown };
  return body.error === undefined && !answer.text.includes('Insufficient permissions');
}

const OWNER_GONE = 'no longer an active member';

describe('a service key\'s tools and the person recorded as its owner', () => {
  /** An administrator with devices and sites read, able to adopt a key of the org. */
  async function addAdmin(f: Awaited<ReturnType<typeof adoptionFixture>>, label: string, resources: string[]) {
    const role = await createRole({ scope: 'organization', orgId: f.org.id, partnerId: f.partner.id });
    await grantRolePermissions(role.id, resources.map((resource) => ({ resource, action: 'read' })));
    const user = await createUser({ partnerId: f.partner.id, orgId: f.org.id, email: uniqueEmail(label) });
    await assignUserToOrganization(user.id, f.org.id, role.id);
    return user;
  }

  runDb('the adopting administrator disabled, membership kept: permission-gated tools are refused, whoami still answers', async () => {
    const f = await adoptionFixture();
    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);
    expect(toolRan(await callTool(adopted.key!, 'query_devices'))).toBe(true);

    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, f.admin.id));
    const [membership] = await getTestDb().select().from(organizationUsers).where(eq(organizationUsers.userId, f.admin.id));
    expect(membership).toBeDefined();

    const refused = await callTool(adopted.key!, 'query_devices');
    expect(refused.status).toBe(200);
    expect(refused.text).toContain(OWNER_GONE);
    expect(refused.text).toMatch(/administrator can adopt/i);
    // A tool with no permission requirement is unchanged.
    expect(toolRan(await callTool(adopted.key!, 'whoami'))).toBe(true);
    // REST with the principal's scopes is unchanged.
    expect(await restStatus(adopted.key!)).toBe(200);
  });

  runDb('a rotated key whose rotating user is disabled: permission-gated tools are refused', async () => {
    const f = await adoptionFixture();
    const rotated = await withDbAccessContext(orgContext(f.org.id, f.admin.id), () =>
      rotateServicePrincipalKey(f.principal.id, f.admin.id),
    );
    expect(toolRan(await callTool(rotated.key, 'query_devices'))).toBe(true);

    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, f.admin.id));

    const refused = await callTool(rotated.key, 'query_devices');
    expect(refused.text).toContain(OWNER_GONE);
    expect(toolRan(await callTool(rotated.key, 'whoami'))).toBe(true);
  });

  runDb('an active owner: tools act with the owner\'s role, unchanged', async () => {
    const f = await adoptionFixture();
    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);

    expect(toolRan(await callTool(adopted.key!, 'query_devices'))).toBe(true);
    const roleRefusal = await callTool(adopted.key!, 'list_sites');
    expect(roleRefusal.text).toContain('Insufficient permissions: requires sites.read');
    expect(roleRefusal.text).not.toContain(OWNER_GONE);
  });

  runDb('another administrator adopts the key again: it works with that administrator\'s role', async () => {
    const f = await adoptionFixture();
    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);
    await getTestDb().update(users).set({ status: 'disabled' }).where(eq(users.id, f.admin.id));
    expect((await callTool(adopted.key!, 'query_devices')).text).toContain(OWNER_GONE);

    const second = await addAdmin(f, 'admin2', ['devices', 'sites']);
    const readopted = await migrateAs(f.org.id, second.id, f.key.id, f.principal.id);

    expect(readopted.key).toMatch(/^brz_/);
    expect(await readKeyRow(f.key.id)).toMatchObject({
      principalType: 'service',
      principalId: f.principal.id,
      createdBy: second.id,
      keyHash: sha256(readopted.key!),
    });
    // The disabled administrator's copy is dead; the new one acts with the second administrator's role.
    expect(await restStatus(adopted.key!)).toBe(401);
    expect(toolRan(await callTool(readopted.key!, 'query_devices'))).toBe(true);
    expect(toolRan(await callTool(readopted.key!, 'list_sites'))).toBe(true);
  });

  runDb('a key whose owner is active cannot be adopted again by a colleague', async () => {
    const f = await adoptionFixture();
    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);
    const second = await addAdmin(f, 'admin2', ['devices']);

    const refusal = await migrateAs(f.org.id, second.id, f.key.id, f.principal.id).catch((e) => e);

    expect(refusal).toBeInstanceOf(ApiKeyNotFoundError);
    expect(await readKeyRow(f.key.id)).toMatchObject({ createdBy: f.admin.id, keyHash: sha256(adopted.key!) });
  });

  runDb('the result carries no key hash, on the creator\'s move and on a takeover', async () => {
    const own = await seedOrg();
    const ownPrincipal = await insertPrincipal(own.org.id, own.creator.id);
    const ownKey = await insertHumanKey(own.org.id, own.creator.id);
    const moved = await migrateAs(own.org.id, own.creator.id, ownKey, ownPrincipal.id);

    const f = await adoptionFixture();
    const adopted = await migrateAs(f.org.id, f.admin.id, f.key.id, f.principal.id);

    expect(moved).not.toHaveProperty('keyHash');
    expect(adopted).not.toHaveProperty('keyHash');
    expect(JSON.stringify(adopted)).not.toContain(sha256(adopted.key!));
  });
});
