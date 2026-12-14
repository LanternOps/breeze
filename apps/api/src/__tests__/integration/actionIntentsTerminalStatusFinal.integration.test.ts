/**
 * #12956 W01 Task 14 — a terminal action intent's status and error_code are
 * final in the database (`action_intents_terminal_status_final`, migration
 * 2027-02-02-120200-action-intents-terminal-status-final.sql).
 *
 * Wave map C1 enumerates every path that changes an intent's status. Only
 * rows 5-6 (the deferred human fan-out and its no-approver cancel) could
 * rewrite a terminal row's status or error_code, and Task 8 closed them in
 * code. The trigger makes it structural for every intent origin.
 *
 * Every UPDATE runs on the admin connection (`getTestDb()`, triggers live) in
 * its OWN transaction: a refused UPDATE aborts its transaction, so two
 * expected failures never share one. Each refusal is pinned to SQLSTATE 23000
 * and the trigger's message, so a CHECK or FK error cannot pass as the guard.
 *
 * The allowed cases are the C1 writers that touch a terminal row without
 * changing its status (`result` retention, scope tombstones,
 * `dispatch_started_at`, `decided_by_user_id` ON DELETE SET NULL), the live
 * lifecycle, a live row entering a terminal status with an error_code, and a
 * terminal row rewritten with its own status and error_code. Each is read
 * back so a silently-skipped UPDATE cannot pass.
 *
 * Fixtures are per-test (`./setup` truncates the tenant tables before each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns } from '../../db/schema';
import type { ActionIntentStatus, NewActionIntent } from '../../db/schema/actionIntents';
import { createSite } from './db-utils';
import { insertDevice, orgWithAgent, runValues } from './agentRunLineageFixtures';
import { replayMigration } from './replayMigration';

const MIGRATION = '2027-02-02-120200-action-intents-terminal-status-final.sql';
const TERMINAL: readonly ActionIntentStatus[] = ['completed', 'failed', 'rejected', 'expired', 'cancelled'];

interface Seeded {
  id: string;
  deviceId: string;
  userId: string;
}

/** One agent-originated intent (any valid non-Wisp intent will do), inserted in `status`. */
async function seedIntent(over: Partial<NewActionIntent> = {}): Promise<Seeded> {
  const { partner, org, user, agent } = await orgWithAgent();
  const site = await createSite({ orgId: org.id });
  const device = await insertDevice(org.id, site.id);
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values(runValues(agent.id, org.id, `terminal-final-${randomUUID()}`))
      .returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId: org.id,
      partnerId: partner.id,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: agent.id,
      actionName: 'm365.mailbox.disable',
      actionVersion: 1,
      arguments: { mailbox: 'user@example.com' },
      argumentDigest: 'a'.repeat(64),
      targetSummary: 'Disable mailbox user@example.com',
      impactSummary: 'User loses mailbox access immediately',
      reason: 'Terminal status final fixture',
      riskTier: 3,
      idempotencyKey: `idem-terminal-final-${randomUUID()}`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: device.id,
      decidedByUserId: user.id,
      ...over,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    return { id: row!.id, deviceId: device.id, userId: user.id };
  });
}

/** One UPDATE in its own transaction on the admin connection (triggers live). */
async function inOwnTx(id: string, set: SQL): Promise<number> {
  return getTestDb().transaction(async (tx) => {
    const res = (await tx.execute(sql`UPDATE action_intents SET ${set} WHERE id = ${id}`)) as unknown as {
      count?: number;
      rowCount?: number;
    };
    return res.count ?? res.rowCount ?? -1;
  });
}

async function readRow(id: string) {
  const [row] = await getTestDb()
    .select({
      status: actionIntents.status,
      errorCode: actionIntents.errorCode,
      result: actionIntents.result,
      scopeDeviceId: actionIntents.scopeDeviceId,
      dispatchStartedAt: actionIntents.dispatchStartedAt,
      decidedByUserId: actionIntents.decidedByUserId,
      statusChangedAt: actionIntents.statusChangedAt,
    })
    .from(actionIntents)
    .where(eq(actionIntents.id, id));
  return row!;
}

/** SQLSTATE sits on `.cause` (DrizzleQueryError wraps the pg error): pin it and the guard's message. */
async function expectTerminalFinal(fn: () => Promise<unknown>): Promise<void> {
  let raised: unknown;
  try {
    await fn();
  } catch (err) {
    raised = err;
  }
  expect(raised, 'expected action_intents_terminal_status_final to refuse, but the UPDATE succeeded').toBeDefined();
  const cause = (raised as { cause?: { code?: string; message?: string } })?.cause;
  expect(cause?.code ?? (raised as { code?: string })?.code).toBe('23000');
  expect(cause?.message ?? (raised as Error)?.message).toMatch(/action_intents: a terminal status is final/);
}

describe('action_intents_terminal_status_final (live DB)', () => {
  it.each(TERMINAL)('a %s row cannot change status', async (s) => {
    const { id } = await seedIntent({ status: s, errorCode: 'x' });
    for (const to of ['pending_approval', 'approved', 'executing', ...TERMINAL.filter((t) => t !== s)]) {
      await expectTerminalFinal(() => inOwnTx(id, sql`status = ${to}`));
    }
    expect(await readRow(id)).toMatchObject({ status: s, errorCode: 'x' });
  });

  it.each(TERMINAL)('a %s row cannot change error_code', async (s) => {
    const { id } = await seedIntent({ status: s, errorCode: 'x' });
    await expectTerminalFinal(() => inOwnTx(id, sql`error_code = 'y'`));
    await expectTerminalFinal(() => inOwnTx(id, sql`error_code = NULL`));
    expect(await readRow(id)).toMatchObject({ status: s, errorCode: 'x' });
  });

  it.each(TERMINAL)('a %s row with no error_code cannot gain one', async (s) => {
    const { id } = await seedIntent({ status: s, errorCode: null });
    await expectTerminalFinal(() => inOwnTx(id, sql`error_code = 'y'`));
    expect(await readRow(id)).toMatchObject({ status: s, errorCode: null });
  });

  it('a terminal row cannot move status and error_code together (the no-approver cancel rewrite)', async () => {
    const { id } = await seedIntent({ status: 'expired', errorCode: null });
    await expectTerminalFinal(() =>
      inOwnTx(id, sql`status = 'cancelled', error_code = 'no_eligible_approvers', decided_at = now()`),
    );
    expect(await readRow(id)).toMatchObject({ status: 'expired', errorCode: null });
  });

  it.each(TERMINAL)('a %s row still takes the C1 writers that leave status alone', async (s) => {
    const { id, userId } = await seedIntent({ status: s, errorCode: 'x', result: { a: 1 } });
    const before = await readRow(id);
    expect(before.result).toEqual({ a: 1 });
    expect(before.decidedByUserId).toBe(userId);

    // aiToolOutputRetention / intentExpiryReaper / resultSecrets: result nulled.
    expect(await inOwnTx(id, sql`result = NULL`)).toBe(1);
    // Device deletion / device-org move: scope tombstone.
    expect(await inOwnTx(id, sql`scope_device_id = NULL`)).toBe(1);
    // callerVerification/dispatch.ts: dispatch_started_at.
    expect(await inOwnTx(id, sql`dispatch_started_at = now()`)).toBe(1);
    // users FK ON DELETE SET NULL.
    expect(await inOwnTx(id, sql`decided_by_user_id = NULL`)).toBe(1);

    const after = await readRow(id);
    expect(after).toMatchObject({
      status: s,
      errorCode: 'x',
      result: null,
      scopeDeviceId: null,
      decidedByUserId: null,
    });
    expect(after.dispatchStartedAt).toBeInstanceOf(Date);
    // The status_changed_at stamper keeps the old stamp: nothing moved the status.
    expect(after.statusChangedAt?.getTime()).toBe(before.statusChangedAt?.getTime());
  });

  it.each(TERMINAL)('a %s row rewritten with its own status and error_code is allowed (no-op on both)', async (s) => {
    const { id } = await seedIntent({ status: s, errorCode: 'x' });
    expect(await inOwnTx(id, sql`status = ${s}, error_code = 'x'`)).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: s, errorCode: 'x' });
  });

  it('live transitions are untouched: pending_approval -> approved -> executing -> completed', async () => {
    const { id } = await seedIntent({ status: 'pending_approval', errorCode: null });
    for (const s of ['approved', 'executing', 'completed'] as const) {
      expect(await inOwnTx(id, sql`status = ${s}`)).toBe(1);
      expect((await readRow(id)).status).toBe(s);
    }
  });

  it('a live row may enter a terminal status with an error_code (pending_approval -> cancelled)', async () => {
    const { id } = await seedIntent({ status: 'pending_approval', errorCode: null });
    expect(await inOwnTx(id, sql`status = 'cancelled', error_code = 'no_eligible_approvers', decided_at = now()`)).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: 'cancelled', errorCode: 'no_eligible_approvers' });
    // ...and from then on it is final.
    await expectTerminalFinal(() => inOwnTx(id, sql`status = 'pending_approval'`));
  });

  it('a live row may change its error_code', async () => {
    const { id } = await seedIntent({ status: 'executing', errorCode: null });
    expect(await inOwnTx(id, sql`error_code = 'y'`)).toBe(1);
    expect(await inOwnTx(id, sql`error_code = NULL`)).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: 'executing', errorCode: null });
  });

  it('the migration re-runs cleanly and leaves exactly one guard trigger in force', async () => {
    await replayMigration(MIGRATION);
    await replayMigration(MIGRATION);

    const triggers = (await getTestDb().execute(sql`
      SELECT tgname
        FROM pg_trigger
       WHERE tgrelid = 'public.action_intents'::regclass
         AND tgname = 'action_intents_terminal_status_final'
         AND NOT tgisinternal`)) as unknown as Array<{ tgname: string }>;
    expect(triggers).toHaveLength(1);

    const { id } = await seedIntent({ status: 'completed', errorCode: null });
    await expectTerminalFinal(() => inOwnTx(id, sql`status = 'failed'`));
  });
});
