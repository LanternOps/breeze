/**
 * PATCH /software-policies/:id keeps the rule lists the request leaves out, on
 * real Postgres as `breeze_app` under forced RLS, through the production auth
 * middleware (bearer tokens). The kept list is the one of the row the update
 * locked, so an update that lands beside another one neither restores a list
 * the other changed nor drops one the other added.
 *
 * Fixture writes and the other writer of the concurrent cases use the
 * privileged integration connection. The global setup resets the database
 * between tests.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// The compliance check the save queues is a BullMQ job; not under test.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import { softwarePolicies, type SoftwarePolicyRulesDefinition } from '../../db/schema';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const EDITOR = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
];
const EDITOR_AND_PAM = [...EDITOR, { resource: 'pam', action: 'manage_policy' }];

const SETUP = { name: 'setup.exe', publisher: 'Example Corp', pathGlob: 'C:\\Tools\\*' };
const UPDATER = { name: 'updater.exe', signer: 'Example Corp' };
const STORED: SoftwarePolicyRulesDefinition = { software: [{ name: '7-Zip' }], allowUnknown: true, executable: [SETUP] };

async function seed(rolePermissions: typeof EDITOR) {
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions, sessionWithSecondFactor: true });
  const [row] = await getTestDb().insert(softwarePolicies).values({
    orgId: env.organization.id,
    partnerId: null,
    name: `List ${randomUUID().slice(0, 6)}`,
    mode: 'allowlist',
    rules: STORED,
    enforceMode: false,
    isActive: true,
  }).returning({ id: softwarePolicies.id });
  return { env, policyId: row!.id };
}

async function stored(policyId: string) {
  const [row] = await getTestDb()
    .select({ rules: softwarePolicies.rules, generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies)
    .where(eq(softwarePolicies.id, policyId));
  return row!;
}

const patch = (env: TestEnvironment, policyId: string, rules: Record<string, unknown>) => patchPolicy(env, policyId, { rules });

async function patchPolicy(env: TestEnvironment, policyId: string, body: Record<string, unknown>): Promise<Response> {
  const instance = new Hono();
  instance.route('/software-policies', softwarePoliciesRoutes);
  return instance.request(`/software-policies/${policyId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Resolves once some backend waits on a lock that `blockerPid` holds; rejects if none ever does. */
async function waitUntilBlockedBy(blockerPid: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [row] = await getTestDb().execute<{ blocked: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE ${blockerPid}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%software_policies%'
      ) AS blocked`);
    if (row?.blocked) return;
    if (Date.now() > deadline) throw new Error(`nothing waited on backend ${blockerPid}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('PATCH /software-policies/:id keeps the rule lists the request leaves out', () => {
  it('an editor update keeps the executable list', async () => {
    const { env, policyId } = await seed(EDITOR);

    const res = await patch(env, policyId, { software: [{ name: 'Example Notes' }], allowUnknown: false });

    expect(res.status, await res.clone().text()).toBe(200);
    expect((await stored(policyId)).rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: false, executable: [SETUP] });
  });

  it('clearing the executable list needs pam.manage_policy, and a refusal leaves the policy as it was', async () => {
    const { env, policyId } = await seed(EDITOR);
    const before = await stored(policyId);

    const res = await patch(env, policyId, { software: [{ name: 'Example Notes' }], executable: [] });

    expect(res.status, await res.clone().text()).toBe(403);
    expect(await stored(policyId)).toEqual(before);
  });
});

describe('an allowlist that permits no software and automatic uninstall', () => {
  const ON = { enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 72 } };
  const EMPTY: SoftwarePolicyRulesDefinition = { software: [], allowUnknown: false, executable: [SETUP] };
  const EXECUTOR = [...EDITOR, { resource: 'devices', action: 'execute' }];

  it('turning it on is a 400 on the option, and the policy stays as it was', async () => {
    const { env, policyId } = await seed(EXECUTOR);
    await getTestDb().update(softwarePolicies).set({ rules: EMPTY }).where(eq(softwarePolicies.id, policyId));
    const before = await stored(policyId);

    const res = await patchPolicy(env, policyId, ON);

    expect(res.status, await res.clone().text()).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'SOFTWARE_ALLOWLIST_WOULD_BE_EMPTY', field: 'remediationOptions.autoUninstall' });
    expect(await stored(policyId)).toEqual(before);
  });

  it('a policy stored that way is renamed and deactivated, and not activated again', async () => {
    const { env, policyId } = await seed(EXECUTOR);
    await getTestDb().update(softwarePolicies).set({ rules: EMPTY, ...ON }).where(eq(softwarePolicies.id, policyId));

    for (const body of [{ name: 'Renamed', description: 'Edited' }, { isActive: false }]) {
      const res = await patchPolicy(env, policyId, body);
      expect(res.status, await res.clone().text()).toBe(200);
    }
    const res = await patchPolicy(env, policyId, { isActive: true });
    expect(res.status, await res.clone().text()).toBe(400);
  });
});

describe('two updates of one policy at once', () => {
  it.each<[string, SoftwarePolicyRulesDefinition['executable']]>([
    ['replaced', [UPDATER]],
    ['removed', undefined],
  ])('the executable list the other update %s stays that way under the waiting update', async (_change, executable) => {
    const { env, policyId } = await seed(EDITOR);
    const others: SoftwarePolicyRulesDefinition = { software: [{ name: '7-Zip' }], allowUnknown: true, ...(executable ? { executable } : {}) };

    let waiting: Promise<Response> | undefined;
    await getTestDb().transaction(async (tx) => {
      const [backend] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      await tx.update(softwarePolicies)
        .set({ rules: others, approvalGeneration: sql`${softwarePolicies.approvalGeneration} + 1` })
        .where(eq(softwarePolicies.id, policyId));
      waiting = patch(env, policyId, { software: [{ name: 'Example Notes' }], allowUnknown: false });
      // Committed only once the request provably waits on this row, so it began on the earlier version.
      await waitUntilBlockedBy(backend!.pid);
    });
    const res = await waiting!;

    expect(res.status, await res.clone().text()).toBe(200);
    expect((await stored(policyId)).rules).toEqual({
      software: [{ name: 'Example Notes' }],
      allowUnknown: false,
      ...(executable ? { executable } : {}),
    });
  });

  it('two requests that each send one list both land', async () => {
    const { env, policyId } = await seed(EDITOR_AND_PAM);

    const responses = await Promise.all([
      patch(env, policyId, { software: [{ name: 'Example Notes' }], allowUnknown: true }),
      patch(env, policyId, { executable: [UPDATER] }),
    ]);

    for (const res of responses) expect(res.status, await res.clone().text()).toBe(200);
    expect((await stored(policyId)).rules).toEqual({ software: [{ name: 'Example Notes' }], allowUnknown: true, executable: [UPDATER] });
  });
});
