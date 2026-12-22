/**
 * #12956 W03a Task 3 (A4) — the proof columns on `ai_agent_fix_watches`, on a
 * live database (migrations 2027-02-02-140100 / -140200).
 *
 * After wave 2 grades a Wisp restart `held`, the fix-watch worker reserves one
 * single-service read (`wisp_proof_reserved_at` + `wisp_proof_ownership_epoch`)
 * and, once the agent's answer proves the service is running, records the
 * read's command (`wisp_proof_command_id`). `ai_agent_fix_watches_wisp_proof_guard()`
 * (BEFORE INSERT OR UPDATE) makes the database hold that shape on its own:
 *   - a new watch carries no proof;
 *   - the reservation is written once, by system scope, on a `held_qualified`
 *     watch whose intent is a Wisp attempt graded `held`, timed by the
 *     database;
 *   - the command id is written once, by system scope, after the reservation,
 *     naming a `get_service` command for the watch's own device created after
 *     the reservation;
 *   - any other change to the three columns is refused.
 *
 * Writers run as `breeze_app` through the real context helpers: system scope
 * via `withSystemDbAccessContext`, an org member via `withDbAccessContext`.
 * Every refusal is asserted OUTSIDE the helper and pinned to its SQLSTATE and
 * message, so an RLS miss, a CHECK or a fixture error cannot pass as the
 * guard; each accepted write is read back.
 *
 * Fixtures are per-test (`./setup` truncates the tenant tables before each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentRuns, aiAgents, deviceCommands } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState, NewAiAgentFixWatch } from '../../db/schema/aiAgentFixWatches';
import { splitSqlStatements } from '../../db/autoMigrate';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { replayMigration } from './replayMigration';

const PROOF = '2027-02-02-140100-ai-agent-fix-watches-wisp-proof.sql';
const PROOF_IDX = '2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql';
const SHAPE_CHECK = 'ai_agent_fix_watches_wisp_proof_shape_chk';
const DUE_INDEX = 'ai_agent_fix_watches_wisp_proof_due_idx';
const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'b'.repeat(64)}`;
const LONG_AGO = '2000-01-01T00:00:00Z';

const NEW_WATCH = /ai_agent_fix_watches: a new watch carries no wisp proof/;
const WRITE_ONCE = /ai_agent_fix_watches: wisp proof is write-once/;
const BY_SYSTEM = /ai_agent_fix_watches: a wisp proof is written by system scope/;
const HELD_ONLY = /ai_agent_fix_watches: a wisp proof is reserved only on a held wisp watch/;
const AFTER_RESERVATION = /ai_agent_fix_watches: a wisp proof command follows its reservation/;
const MATCHING_COMMAND = /ai_agent_fix_watches: a wisp proof names a get_service command for the watch's device created after its reservation/;

interface World {
  orgId: string;
  partnerId: string;
  userId: string;
  agentId: string;
  deviceId: string;
  otherDeviceId: string;
}

interface Watch {
  id: string;
  intentId: string;
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-proof-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const other = await createDevice({ orgId: org.id, siteId: site.id });
  const [agent] = await asSystem(() =>
    db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp proof', createdBy: user.id })
      .returning({ id: aiAgents.id }),
  );
  return {
    orgId: org.id,
    partnerId: partner.id,
    userId: user.id,
    agentId: agent!.id,
    deviceId: device.id,
    otherDeviceId: other.id,
  };
}

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

/** An org member's session: org scope, the person's user id. */
function asOrgMember<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: w.orgId,
      accessibleOrgIds: [w.orgId],
      accessiblePartnerIds: [],
      userId: w.userId,
      currentPartnerId: w.partnerId,
    },
    fn,
  );
}

/** One statement on the ambient context's `breeze_app` connection; returns the affected row count. */
async function runSql(statement: SQL): Promise<number> {
  const res = (await db.execute(statement)) as unknown as { count?: number; rowCount?: number };
  return res.count ?? res.rowCount ?? -1;
}

/** SQLSTATE and message sit on `.cause` (DrizzleQueryError wraps the pg error). */
async function expectRefused(fn: () => Promise<unknown>, message: RegExp, code = '23000'): Promise<void> {
  let raised: unknown;
  try {
    await fn();
  } catch (err) {
    raised = err;
  }
  expect(raised, `expected a refusal matching ${message}, but the statement succeeded`).toBeDefined();
  const cause = (raised as { cause?: { code?: string; message?: string } })?.cause;
  expect(cause?.code ?? (raised as { code?: string })?.code).toBe(code);
  expect(cause?.message ?? (raised as Error)?.message).toMatch(message);
}

/**
 * A Wisp restart attempt, completed and dispatched, with its fix watch in
 * `state`; when `verdict` is given the intent's verdict is stamped the way
 * wave 2's watch does it (system scope, after the watch holds the state).
 */
async function seedWatch(
  w: World,
  state: AiAgentFixWatchState,
  verdict: 'held' | 'unknown' | null,
  intentOver: Partial<NewActionIntent> = {},
): Promise<Watch> {
  return asSystem(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-proof-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId: w.orgId,
      partnerId: w.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.agentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: { action: 'restart', serviceName: 'Spooler' },
      argumentDigest: 'b'.repeat(64),
      targetSummary: 'Restart Spooler',
      impactSummary: 'The service restarts',
      reason: 'Wisp proof fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: w.deviceId,
      decidedByUserId: w.userId,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: EFFECT_KEY,
      status: 'executing',
      executionStartedAt: new Date(Date.now() - 60_000),
      ...intentOver,
    };
    const [intent] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    if (values.triggerKind === 'wisp_assessment') {
      expect(await runSql(sql`UPDATE action_intents
                                 SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
                               WHERE id = ${intent!.id}`)).toBe(1);
    }
    const [watch] = await db
      .insert(aiAgentFixWatches)
      .values({
        orgId: w.orgId,
        partnerId: w.partnerId,
        agentId: w.agentId,
        runId: run!.id,
        deviceId: w.deviceId,
        state,
        sourceKind: 'intent',
        intentId: intent!.id,
        opKeys: [OP_KEY],
      })
      .returning({ id: aiAgentFixWatches.id });
    if (verdict) {
      expect(await runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict} WHERE id = ${intent!.id}`)).toBe(1);
    }
    return { id: watch!.id, intentId: intent!.id };
  });
}

/** A `held_qualified` watch whose Wisp intent is graded `held`: the only watch a proof may be reserved on. */
function seedHeldWatch(w: World): Promise<Watch> {
  return seedWatch(w, 'held_qualified', 'held');
}

async function ownershipEpoch(deviceId: string): Promise<number> {
  const [row] = (await getTestDb().execute(
    sql`SELECT ownership_epoch FROM devices WHERE id = ${deviceId}`,
  )) as unknown as Array<{ ownership_epoch: number }>;
  return Number(row!.ownership_epoch);
}

/** The reservation, as the worker writes it: system scope, the device's epoch, the database's time. */
function reserveSql(watchId: string, epoch: number): SQL {
  return sql`UPDATE ai_agent_fix_watches
                SET wisp_proof_reserved_at = clock_timestamp(), wisp_proof_ownership_epoch = ${epoch}
              WHERE id = ${watchId} AND wisp_proof_reserved_at IS NULL`;
}

async function reserve(w: World, watch: Watch): Promise<void> {
  const epoch = await ownershipEpoch(w.deviceId);
  expect(await asSystem(() => runSql(reserveSql(watch.id, epoch)))).toBe(1);
}

/** A `device_commands` row in its own transaction (created_at = that transaction's now()). */
async function seedCommand(deviceId: string, type = 'get_service'): Promise<string> {
  const [cmd] = await asSystem(() =>
    db
      .insert(deviceCommands)
      .values({ deviceId, type, payload: { name: 'Spooler' }, status: 'completed' } as never)
      .returning({ id: deviceCommands.id }),
  );
  return cmd!.id;
}

function recordSql(watchId: string, commandId: string): SQL {
  return sql`UPDATE ai_agent_fix_watches SET wisp_proof_command_id = ${commandId} WHERE id = ${watchId}`;
}

async function readProof(watchId: string) {
  const [row] = await getTestDb()
    .select({
      reservedAt: aiAgentFixWatches.wispProofReservedAt,
      ownershipEpoch: aiAgentFixWatches.wispProofOwnershipEpoch,
      commandId: aiAgentFixWatches.wispProofCommandId,
      notifiedAt: aiAgentFixWatches.notifiedAt,
      state: aiAgentFixWatches.state,
    })
    .from(aiAgentFixWatches)
    .where(eq(aiAgentFixWatches.id, watchId));
  return row!;
}

/** Seconds between the stored reservation and the database's clock now (a JS clock never decides it). */
async function reservationAgeSeconds(watchId: string): Promise<number> {
  const [row] = (await getTestDb().execute(
    sql`SELECT extract(epoch from (clock_timestamp() - wisp_proof_reserved_at))::float8 AS age
          FROM ai_agent_fix_watches WHERE id = ${watchId}`,
  )) as unknown as Array<{ age: number }>;
  return Number(row!.age);
}

/** A watch with a full proof: held, reserved, then a matching command recorded. */
async function seedProven(w: World): Promise<{ watch: Watch; commandId: string }> {
  const watch = await seedHeldWatch(w);
  await reserve(w, watch);
  const commandId = await seedCommand(w.deviceId);
  expect(await asSystem(() => runSql(recordSql(watch.id, commandId)))).toBe(1);
  return { watch, commandId };
}

describe('a new watch carries no proof', () => {
  it.each([
    ['wisp_proof_reserved_at', { wispProofReservedAt: new Date() }],
    ['wisp_proof_ownership_epoch', { wispProofOwnershipEpoch: 1 }],
    ['wisp_proof_command_id', { wispProofCommandId: randomUUID() }],
    ['all three', { wispProofReservedAt: new Date(), wispProofOwnershipEpoch: 1, wispProofCommandId: randomUUID() }],
  ] as Array<[string, Partial<NewAiAgentFixWatch>]>)('set at insert (%s) → refused', async (_label, patch) => {
    const w = await seedWorld();
    const held = await seedHeldWatch(w);
    const [source] = await getTestDb()
      .select({ runId: aiAgentFixWatches.runId })
      .from(aiAgentFixWatches)
      .where(eq(aiAgentFixWatches.id, held.id));
    await expectRefused(
      () =>
        asSystem(() =>
          db.insert(aiAgentFixWatches).values({
            orgId: w.orgId,
            partnerId: w.partnerId,
            agentId: w.agentId,
            runId: source!.runId,
            deviceId: w.deviceId,
            state: 'held_qualified',
            sourceKind: 'act_run',
            opKeys: [OP_KEY],
            ...patch,
          }),
        ),
      NEW_WATCH,
    );
  });
});

describe('the reservation', () => {
  it('reserve in system scope on a held Wisp watch → accepted, timed by the database', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    const epoch = await ownershipEpoch(w.deviceId);
    // A caller-supplied time is replaced by the database's clock.
    const n = await asSystem(() =>
      runSql(sql`UPDATE ai_agent_fix_watches
                    SET wisp_proof_reserved_at = ${LONG_AGO}::timestamptz, wisp_proof_ownership_epoch = ${epoch}
                  WHERE id = ${watch.id}`),
    );
    expect(n).toBe(1);
    const row = await readProof(watch.id);
    expect(row.ownershipEpoch).toBe(epoch);
    expect(row.commandId).toBeNull();
    const age = await reservationAgeSeconds(watch.id);
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60);
  });

  it('org scope cannot reserve', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    const epoch = await ownershipEpoch(w.deviceId);
    // The org member can update the row (RLS) — the refusal is the guard's.
    expect(await asOrgMember(w, () => runSql(sql`UPDATE ai_agent_fix_watches SET notified_at = now() WHERE id = ${watch.id}`))).toBe(1);
    await expectRefused(() => asOrgMember(w, () => runSql(reserveSql(watch.id, epoch))), BY_SYSTEM);
    const row = await readProof(watch.id);
    expect(row.reservedAt).toBeNull();
    expect(row.ownershipEpoch).toBeNull();
  });

  it.each(['watching', 'pending', 'recurred', 'inconclusive', 'cancelled'] as AiAgentFixWatchState[])(
    'reserve on a watch that is not held (%s) → refused',
    async (state) => {
      const w = await seedWorld();
      const watch = await seedWatch(w, state, null);
      await expectRefused(() => asSystem(() => runSql(reserveSql(watch.id, 1))), HELD_ONLY);
      expect((await readProof(watch.id)).reservedAt).toBeNull();
    },
  );

  it('reserve on a held watch whose intent has no held verdict → refused', async () => {
    const w = await seedWorld();
    // held_qualified, verdict not yet stamped.
    const unstamped = await seedWatch(w, 'held_qualified', null);
    await expectRefused(() => asSystem(() => runSql(reserveSql(unstamped.id, 1))), HELD_ONLY);

    // Graded unknown (watch inconclusive), then the watch's state moved to held_qualified in the reserving statement.
    const unknown = await seedWatch(w, 'inconclusive', 'unknown');
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE ai_agent_fix_watches
                        SET state = 'held_qualified', wisp_proof_reserved_at = clock_timestamp(), wisp_proof_ownership_epoch = 1
                      WHERE id = ${unknown.id}`),
        ),
      HELD_ONLY,
    );
    expect((await readProof(unknown.id)).state).toBe('inconclusive');
  });

  it('reserve on a held watch whose intent is not a Wisp attempt → refused', async () => {
    const w = await seedWorld();
    const watch = await seedWatch(w, 'held_qualified', null, {
      triggerKind: 'alert',
      assessmentAutonomy: null,
      assessmentAutonomyReason: null,
      wispOpKey: null,
      wispEffectKey: null,
      status: 'pending_approval',
      executionStartedAt: null,
    });
    await expectRefused(() => asSystem(() => runSql(reserveSql(watch.id, 1))), HELD_ONLY);
  });

  it('a partial reservation (time without epoch, epoch without time) → refused', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches SET wisp_proof_reserved_at = clock_timestamp() WHERE id = ${watch.id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches SET wisp_proof_ownership_epoch = 1 WHERE id = ${watch.id}`)),
      WRITE_ONCE,
    );
  });
});

describe('the command id', () => {
  it('command id before reservation → refused (alone, and in the reserving statement)', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    const commandId = await seedCommand(w.deviceId);
    await expectRefused(() => asSystem(() => runSql(recordSql(watch.id, commandId))), AFTER_RESERVATION);
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE ai_agent_fix_watches
                        SET wisp_proof_reserved_at = clock_timestamp(), wisp_proof_ownership_epoch = 1,
                            wisp_proof_command_id = ${commandId}
                      WHERE id = ${watch.id}`),
        ),
      AFTER_RESERVATION,
    );
    expect(await readProof(watch.id)).toMatchObject({ reservedAt: null, commandId: null });
  });

  it('a command for another device is refused', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await reserve(w, watch);
    const elsewhere = await seedCommand(w.otherDeviceId);
    await expectRefused(() => asSystem(() => runSql(recordSql(watch.id, elsewhere))), MATCHING_COMMAND);
    expect((await readProof(watch.id)).commandId).toBeNull();
  });

  it('a list_services command is refused', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await reserve(w, watch);
    const list = await seedCommand(w.deviceId, 'list_services');
    await expectRefused(() => asSystem(() => runSql(recordSql(watch.id, list))), MATCHING_COMMAND);
  });

  it('a command id with no device_commands row is refused', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await reserve(w, watch);
    await expectRefused(() => asSystem(() => runSql(recordSql(watch.id, randomUUID()))), MATCHING_COMMAND);
  });

  it('a command created before the reservation is refused', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    const before = await seedCommand(w.deviceId);
    await reserve(w, watch);
    await expectRefused(() => asSystem(() => runSql(recordSql(watch.id, before))), MATCHING_COMMAND);
  });

  it('a command whose stamp sits across a UTC offset change from the reservation is refused', async () => {
    // `device_commands.created_at` is a wall clock with no offset, so a stamp
    // read across a daylight-saving change cannot be ordered against the
    // reservation (on a fall-back the same local hour occurs twice). In a
    // zone with daylight saving, a stamp at a later instant whose offset
    // differs from the reservation's must be refused even though its cast
    // reads as after the reservation.
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await reserve(w, watch);
    const commandId = await seedCommand(w.deviceId);
    await expectRefused(
      () =>
        asSystem(async () => {
          await db.execute(sql`SET LOCAL TimeZone = 'America/New_York'`);
          // A later wall-clock stamp whose UTC offset differs from the reservation's.
          await db.execute(sql`
            UPDATE device_commands
               SET created_at = (
                 SELECT CAST(g AS timestamp)
                   FROM generate_series(now() + interval '1 day', now() + interval '366 days', interval '1 day') g
                  WHERE extract(timezone FROM g) <> extract(timezone FROM now())
                  LIMIT 1)
             WHERE id = ${commandId}`);
          return runSql(recordSql(watch.id, commandId));
        }),
      MATCHING_COMMAND,
    );
  });

  it('org scope cannot record a command id', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await reserve(w, watch);
    const commandId = await seedCommand(w.deviceId);
    await expectRefused(() => asOrgMember(w, () => runSql(recordSql(watch.id, commandId))), BY_SYSTEM);
  });

  it('a matching get_service command after the reservation is accepted', async () => {
    const w = await seedWorld();
    const watch = await seedHeldWatch(w);
    await reserve(w, watch);
    const reserved = await readProof(watch.id);
    const commandId = await seedCommand(w.deviceId);
    expect(await asSystem(() => runSql(recordSql(watch.id, commandId)))).toBe(1);
    const row = await readProof(watch.id);
    expect(row.commandId).toBe(commandId);
    expect(row.reservedAt).toEqual(reserved.reservedAt);
    expect(row.ownershipEpoch).toBe(reserved.ownershipEpoch);
  });
});

describe('write-once', () => {
  it('a second write is refused (reservation and command id)', async () => {
    const w = await seedWorld();
    const reservedOnly = await seedHeldWatch(w);
    await reserve(w, reservedOnly);
    const epoch = await ownershipEpoch(w.deviceId);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_reserved_at = clock_timestamp(), wisp_proof_ownership_epoch = ${epoch}
      WHERE id = ${reservedOnly.id}`)), WRITE_ONCE);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_ownership_epoch = ${epoch + 1} WHERE id = ${reservedOnly.id}`)), WRITE_ONCE);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_reserved_at = clock_timestamp() WHERE id = ${reservedOnly.id}`)), WRITE_ONCE);

    const { watch, commandId } = await seedProven(w);
    const second = await seedCommand(w.deviceId);
    await expectRefused(() => asSystem(() => runSql(recordSql(watch.id, second))), WRITE_ONCE);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_reserved_at = clock_timestamp(), wisp_proof_ownership_epoch = ${epoch}
      WHERE id = ${watch.id}`)), WRITE_ONCE);
    expect((await readProof(watch.id)).commandId).toBe(commandId);
  });

  it('clearing is refused', async () => {
    const w = await seedWorld();
    const reservedOnly = await seedHeldWatch(w);
    await reserve(w, reservedOnly);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_reserved_at = NULL, wisp_proof_ownership_epoch = NULL WHERE id = ${reservedOnly.id}`)), WRITE_ONCE);
    await expectRefused(() => asOrgMember(w, () => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_reserved_at = NULL, wisp_proof_ownership_epoch = NULL WHERE id = ${reservedOnly.id}`)), WRITE_ONCE);

    const { watch } = await seedProven(w);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_command_id = NULL WHERE id = ${watch.id}`)), WRITE_ONCE);
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_reserved_at = NULL, wisp_proof_ownership_epoch = NULL, wisp_proof_command_id = NULL
      WHERE id = ${watch.id}`)), WRITE_ONCE);
    const row = await readProof(watch.id);
    expect(row.reservedAt).not.toBeNull();
    expect(row.commandId).not.toBeNull();
  });

  it('an unrelated column update still works (system and org scope)', async () => {
    const w = await seedWorld();
    const { watch, commandId } = await seedProven(w);
    const before = await readProof(watch.id);
    expect(await asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches SET notified_at = now() WHERE id = ${watch.id}`))).toBe(1);
    expect(await asOrgMember(w, () => runSql(sql`UPDATE ai_agent_fix_watches SET notified_at = NULL WHERE id = ${watch.id}`))).toBe(1);
    // Naming a proof column with its own value is not a change.
    expect(await asOrgMember(w, () => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_command_id = ${commandId}, notified_at = now() WHERE id = ${watch.id}`))).toBe(1);
    const after = await readProof(watch.id);
    expect(after.notifiedAt).not.toBeNull();
    expect({ ...after, notifiedAt: null }).toEqual({ ...before, notifiedAt: null });
  });
});

describe('the files, the CHECK and the index', () => {
  it('the shape CHECK is in place and validated', async () => {
    const rows = (await getTestDb().execute(sql`
      SELECT conname, convalidated, pg_get_constraintdef(oid) AS def
        FROM pg_constraint
       WHERE conrelid = 'public.ai_agent_fix_watches'::regclass AND conname = ${SHAPE_CHECK}`)) as unknown as Array<{
      conname: string;
      convalidated: boolean;
      def: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.convalidated).toBe(true);
  });

  it('the index exists and is valid, with its key and predicate', async () => {
    const rows = (await getTestDb().execute(sql`
      SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS indexdef
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.ai_agent_fix_watches'::regclass AND c.relname = ${DUE_INDEX}`)) as unknown as Array<{
      indisvalid: boolean;
      indexdef: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indisvalid).toBe(true);
    expect(rows[0]!.indexdef).toMatch(/\(evaluated_at\) WHERE \(\(state = 'held_qualified'::text\) AND \(wisp_proof_reserved_at IS NULL\)\)$/);
  });

  it('both files re-run as no-ops', async () => {
    const w = await seedWorld();
    const { watch } = await seedProven(w);
    const before = await readProof(watch.id);

    await replayMigration(PROOF);
    // The @no-transaction file runs statement by statement, as autoMigrate runs it.
    const indexSql = await readFile(new URL(`../../../migrations/${PROOF_IDX}`, import.meta.url), 'utf8');
    for (const statement of splitSqlStatements(indexSql)) {
      await getTestDb().execute(sql.raw(statement));
    }

    expect(await readProof(watch.id)).toEqual(before);
    const triggers = (await getTestDb().execute(sql`
      SELECT tgname FROM pg_trigger
       WHERE tgrelid = 'public.ai_agent_fix_watches'::regclass
         AND tgname = 'ai_agent_fix_watches_wisp_proof_guard' AND NOT tgisinternal`)) as unknown as Array<{ tgname: string }>;
    expect(triggers).toHaveLength(1);
    const indexes = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n, bool_and(i.indisvalid) AS valid
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.ai_agent_fix_watches'::regclass AND c.relname = ${DUE_INDEX}`)) as unknown as Array<{ n: number; valid: boolean }>;
    expect(indexes[0]).toEqual({ n: 1, valid: true });

    // The guard is still in force after the replay.
    await expectRefused(() => asSystem(() => runSql(sql`UPDATE ai_agent_fix_watches
        SET wisp_proof_command_id = NULL WHERE id = ${watch.id}`)), WRITE_ONCE);
  });
});
