/**
 * Live-Postgres behavioral coverage for the `trigger_kind`/`trigger_ref_id`/
 * `trigger_key` CHECK constraints the W01 migration
 * (`2026-10-16-182900-remediation-trigger-provenance.sql`) added on
 * `action_intents`, `script_executions`, and `automation_action_results`:
 *
 *   - `<table>_trigger_kind_chk`  — `trigger_kind` must be NULL or one of the
 *     twelve `REMEDIATION_TRIGGER_KINDS` values (the eleven of that migration
 *     plus `wisp_assessment`, added by
 *     `2027-02-02-120000-wisp-assessment-trigger-kind.sql`, #12956).
 *   - `<table>_trigger_shape_chk` — a `trigger_ref_id`/`trigger_key` without a
 *     `trigger_kind` is an unreadable half-record; both must be NULL unless
 *     `trigger_kind` is set.
 *
 * The #12956 migration also adds, on `action_intents` only:
 *
 *   - `action_intents_assessment_autonomy_chk` / `_reason_chk` /
 *     `_origin_chk` — a `wisp_assessment` row carries a level and a reason,
 *     and no other row carries either;
 *   - `action_intents_wisp_proposal_uq` — one row per (org, run, key) for
 *     `wisp_assessment`, in every status (unlike the live-only
 *     `action_intents_org_idem_uniq`).
 *
 * Review fix (PR #5780, "CHECK constraints have no runtime coverage") — the
 * migration and the Drizzle schema both declare these, but nothing before
 * this file executed an actual violating INSERT against a real database, so
 * a typo'd CHECK expression or a dropped constraint would have shipped green.
 *
 * Same fixture-per-test posture as the sibling
 * `actionIntentsImmutabilityTrigger.integration.test.ts`: the shared setup
 * TRUNCATEs core tenant tables in a global `beforeEach`, so every case seeds
 * its own partner/org/device from scratch via `db-utils.ts`'s helpers, which
 * write through `getTestDb()` — the privileged, RLS-bypassing test
 * connection also used by `automationTerminalReconciliation.integration.test.ts`
 * for the same tables. CHECK constraints are enforced by Postgres
 * independently of role/RLS, so bypassing RLS here removes noise without
 * weakening what's being proven.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  automationActionResults,
  automationRuns,
  devices,
  scriptExecutions,
  scripts,
} from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

interface Fixture {
  orgId: string;
  partnerId: string;
  deviceId: string;
  userId: string;
}

async function seedFixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const unique = randomUUID().slice(0, 8);
  const user = await createUser({
    partnerId: partner.id,
    orgId: org.id,
    email: `trigger-check-${unique}@example.test`,
  });
  const [device] = await getTestDb().insert(devices).values({
    orgId: org.id,
    siteId: site.id,
    agentId: `trigger-check-agent-${unique}`,
    hostname: `trigger-check-host-${unique}`,
    osType: 'linux',
    osVersion: '22.04',
    architecture: 'x86_64',
    agentVersion: '0.0.0-test',
    status: 'online',
  }).returning();
  if (!device) throw new Error('fixture seeding failed');
  return { orgId: org.id, partnerId: partner.id, deviceId: device.id, userId: user.id };
}

/** A SQLSTATE-bearing error, however postgres-js/drizzle wraps it — some
 *  paths put the code directly on the thrown error, others nest it one level
 *  under `.cause` (same posture as the sibling immutability suite). */
function sqlState(err: unknown): string | undefined {
  const direct = (err as { code?: string })?.code;
  if (direct) return direct;
  return ((err as { cause?: { code?: string } })?.cause)?.code;
}

async function expectCheckViolation(insert: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await insert;
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected a CHECK constraint violation').toBeDefined();
  expect(sqlState(caught)).toBe('23514');
}

/** The violated constraint's name, from the error or its `.cause`. */
function constraintName(err: unknown): string | undefined {
  const direct = (err as { constraint_name?: string })?.constraint_name;
  if (direct) return direct;
  return ((err as { cause?: { constraint_name?: string } })?.cause)?.constraint_name;
}

/** Each call is one autocommit INSERT, so every expected failure is its own transaction. */
async function expectViolation(insert: Promise<unknown>, code: string, constraint: string): Promise<void> {
  let caught: unknown;
  try {
    await insert;
  } catch (err) {
    caught = err;
  }
  expect(caught, `expected ${constraint} to refuse the INSERT`).toBeDefined();
  expect(sqlState(caught)).toBe(code);
  expect(constraintName(caught)).toBe(constraint);
}

describe('remediation trigger CHECK constraints (live DB)', () => {
  describe('action_intents', () => {
    function baseValues(fx: Fixture, overrides: Partial<NewActionIntent>): NewActionIntent {
      const sfx = randomUUID().slice(0, 8);
      return {
        orgId: fx.orgId,
        partnerId: fx.partnerId,
        // Exactly one actor (action_intents_one_actor_chk is a three-way
        // XOR over user/api-key/agent-run) — a human, chat-originated
        // intent is the simplest shape that satisfies it without also
        // needing an `api_keys`/`ai_agent_runs` fixture row.
        requestedByUserId: fx.userId,
        requestingApiKeyId: null,
        requestingAgentRunId: null,
        source: 'chat',
        originPrincipalKind: 'user_session',
        originPrincipalId: null,
        actionName: 'm365.mailbox.disable',
        actionVersion: 1,
        arguments: { mailbox: 'user@example.com' },
        argumentDigest: 'a'.repeat(64),
        targetSummary: 'Disable mailbox user@example.com',
        impactSummary: 'User loses mailbox access immediately',
        reason: 'Offboarding',
        riskTier: 3,
        connectionId: randomUUID(),
        tenantId: randomUUID(),
        idempotencyKey: `idem-${sfx}`,
        correlationId: randomUUID(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        ...overrides,
      };
    }

    it('rejects an invalid trigger_kind (action_intents_trigger_kind_chk)', async () => {
      const fx = await seedFixture();
      await expectCheckViolation(
        getTestDb().insert(actionIntents).values(
          baseValues(fx, { triggerKind: 'not_a_real_kind' as never }),
        ),
      );
    });

    it('rejects trigger_ref_id set with trigger_kind NULL (action_intents_trigger_shape_chk)', async () => {
      const fx = await seedFixture();
      await expectCheckViolation(
        getTestDb().insert(actionIntents).values(
          baseValues(fx, { triggerKind: null, triggerRefId: randomUUID() }),
        ),
      );
    });

    it('rejects trigger_key set with trigger_kind NULL (action_intents_trigger_shape_chk)', async () => {
      const fx = await seedFixture();
      await expectCheckViolation(
        getTestDb().insert(actionIntents).values(
          baseValues(fx, { triggerKind: null, triggerKey: 'alert:disk low' }),
        ),
      );
    });
  });

  // #12956 (2027-02-02-120000): Wisp assessment proposals. A realistic
  // proposal is agent-originated, so the fixture seeds an ai_agent run and
  // every row names it. That matters for the identity index: its columns are
  // (org_id, requesting_agent_run_id, idempotency_key), and NULLs are
  // distinct, so a NULL run id would never collide and the uniqueness case
  // would pass vacuously.
  describe('action_intents wisp_assessment proposals', () => {
    interface AgentFixture extends Fixture {
      agentId: string;
      runId: string;
    }

    async function seedAgentFixture(): Promise<AgentFixture> {
      const fx = await seedFixture();
      const sfx = randomUUID().slice(0, 8);
      const [agent] = await getTestDb().insert(aiAgents).values({
        orgId: fx.orgId, partnerId: null, kind: 'triage', name: 'Wisp proposal check', createdBy: fx.userId,
      }).returning({ id: aiAgents.id });
      const [run] = await getTestDb().insert(aiAgentRuns).values({
        agentId: agent!.id,
        orgId: fx.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-proposal-check-${sfx}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      }).returning({ id: aiAgentRuns.id });
      if (!agent || !run) throw new Error('agent fixture seeding failed');
      return { ...fx, agentId: agent.id, runId: run.id };
    }

    function insertIntent(fx: AgentFixture, overrides: Partial<NewActionIntent>, db: Pick<ReturnType<typeof getTestDb>, 'insert'> = getTestDb()) {
      const sfx = randomUUID().slice(0, 8);
      return db.insert(actionIntents).values({
        orgId: fx.orgId,
        partnerId: fx.partnerId,
        requestedByUserId: null,
        requestingApiKeyId: null,
        requestingAgentRunId: fx.runId,
        source: 'ai_agent',
        originPrincipalKind: 'ai_agent',
        originPrincipalId: fx.agentId,
        actionName: 'run_script',
        actionVersion: 1,
        arguments: { deviceId: fx.deviceId },
        argumentDigest: 'a'.repeat(64),
        targetSummary: 'Restart a service',
        impactSummary: 'The service restarts',
        reason: 'Assessment found the service stopped',
        riskTier: 3,
        idempotencyKey: `idem-${sfx}`,
        correlationId: randomUUID(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        ...overrides,
      }).returning({ id: actionIntents.id });
    }

    const ALL_STATUSES = [
      'pending_approval', 'approved', 'executing', 'completed',
      'failed', 'rejected', 'expired', 'cancelled',
    ] as const;

    it('accepts the wisp_assessment kind with a level and reason', async () => {
      const fx = await seedAgentFixture();
      const rows = await insertIntent(fx, {
        triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask',
      });
      expect(rows).toHaveLength(1);
      const [stored] = await getTestDb()
        .select({ level: actionIntents.assessmentAutonomy, reason: actionIntents.assessmentAutonomyReason })
        .from(actionIntents)
        .where(eq(actionIntents.id, rows[0]!.id));
      expect(stored).toEqual({ level: 'ask', reason: 'grant_live:ask' });
    });

    it('pairs the level and reason with wisp_assessment, both ways', async () => {
      const fx = await seedAgentFixture();
      // A wisp_assessment row without a level.
      await expectViolation(
        insertIntent(fx, { triggerKind: 'wisp_assessment', assessmentAutonomy: null, assessmentAutonomyReason: null }),
        '23514', 'action_intents_assessment_autonomy_origin_chk',
      );
      // A level on any other kind, and on a row with no kind at all.
      await expectViolation(
        insertIntent(fx, { triggerKind: 'alert', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'x' }),
        '23514', 'action_intents_assessment_autonomy_origin_chk',
      );
      await expectViolation(
        insertIntent(fx, { triggerKind: null, assessmentAutonomy: 'ask', assessmentAutonomyReason: 'x' }),
        '23514', 'action_intents_assessment_autonomy_origin_chk',
      );
      // A level without its reason, and a reason without its level.
      await expectViolation(
        insertIntent(fx, { triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: null }),
        '23514', 'action_intents_assessment_autonomy_origin_chk',
      );
      await expectViolation(
        insertIntent(fx, { triggerKind: 'alert', assessmentAutonomy: null, assessmentAutonomyReason: 'x' }),
        '23514', 'action_intents_assessment_autonomy_origin_chk',
      );
      // A level that is not on the ladder.
      await expectViolation(
        insertIntent(fx, { triggerKind: 'wisp_assessment', assessmentAutonomy: 'bogus' as never, assessmentAutonomyReason: 'x' }),
        '23514', 'action_intents_assessment_autonomy_chk',
      );
      // A reason one past ASSESSMENT_AUTONOMY_REASON_MAX (200); 200 itself fits.
      await expectViolation(
        insertIntent(fx, { triggerKind: 'wisp_assessment', assessmentAutonomy: 'ask', assessmentAutonomyReason: 'x'.repeat(201) }),
        '23514', 'action_intents_assessment_autonomy_reason_chk',
      );
      await expect(
        insertIntent(fx, { triggerKind: 'wisp_assessment', assessmentAutonomy: 'record_only', assessmentAutonomyReason: 'x'.repeat(200) }),
      ).resolves.toHaveLength(1);
      // Every level on the ladder is storable; the API, not the column, limits what a person may select.
      for (const level of ['record_only', 'ask', 'act_within_policy', 'full_auto'] as const) {
        await expect(
          insertIntent(fx, { triggerKind: 'wisp_assessment', assessmentAutonomy: level, assessmentAutonomyReason: `r:${level}` }),
        ).resolves.toHaveLength(1);
      }
    });

    it('one row per (org, run, key) for wisp_assessment, in every status', async () => {
      const fx = await seedAgentFixture();
      const row = {
        triggerKind: 'wisp_assessment', assessmentAutonomy: 'record_only', assessmentAutonomyReason: 'r',
        idempotencyKey: `wisp-proposal:${fx.runId}:0`, status: 'cancelled',
      } as const;
      await insertIntent(fx, row);
      await expectViolation(insertIntent(fx, row), '23505', 'action_intents_wisp_proposal_uq');

      // Whatever status the first row reached, a second closed row for the
      // same identity is refused. The live-only action_intents_org_idem_uniq
      // cannot be the refuser: the second row is 'cancelled', outside its
      // predicate.
      for (const [ordinal, status] of ALL_STATUSES.entries()) {
        const key = `wisp-proposal:${fx.runId}:${ordinal + 1}`;
        // A Wisp row that has already run (executing, completed, failed) is
        // written only by system scope (action_intents_wisp_lifecycle_guard),
        // so the first row of each status is inserted the way the release
        // worker writes it.
        await getTestDb().transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('breeze.scope', 'system', true)`);
          await insertIntent(fx, { ...row, idempotencyKey: key, status }, tx);
        });
        await expectViolation(
          insertIntent(fx, { ...row, idempotencyKey: key, status: 'cancelled' }),
          '23505', 'action_intents_wisp_proposal_uq',
        );
      }
    });

    it('the identity index ignores every other trigger kind', async () => {
      const fx = await seedAgentFixture();
      for (const triggerKind of ['alert', null] as const) {
        const row = { triggerKind, idempotencyKey: `k-${triggerKind ?? 'none'}`, status: 'cancelled' } as const;
        await insertIntent(fx, row);
        await expect(insertIntent(fx, row)).resolves.toHaveLength(1);
      }
    });
  });

  describe('script_executions', () => {
    async function seedScript(fx: Fixture) {
      const unique = randomUUID().slice(0, 8);
      const [script] = await getTestDb().insert(scripts).values({
        orgId: fx.orgId,
        name: `Trigger check script ${unique}`,
        language: 'bash',
        osTypes: ['linux'],
        content: 'true',
      }).returning();
      if (!script) throw new Error('script seeding failed');
      return script.id;
    }

    it('accepts the wisp_assessment kind (#12956: a released proposal carries its trigger)', async () => {
      const fx = await seedFixture();
      const scriptId = await seedScript(fx);
      await expect(
        getTestDb().insert(scriptExecutions).values({
          scriptId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          triggerKind: 'wisp_assessment',
        }).returning({ id: scriptExecutions.id }),
      ).resolves.toHaveLength(1);
    });

    it('rejects an invalid trigger_kind (script_executions_trigger_kind_chk)', async () => {
      const fx = await seedFixture();
      const scriptId = await seedScript(fx);
      await expectCheckViolation(
        getTestDb().insert(scriptExecutions).values({
          scriptId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          triggerKind: 'not_a_real_kind' as never,
        }),
      );
    });

    it('rejects trigger_ref_id set with trigger_kind NULL (script_executions_trigger_shape_chk)', async () => {
      const fx = await seedFixture();
      const scriptId = await seedScript(fx);
      await expectCheckViolation(
        getTestDb().insert(scriptExecutions).values({
          scriptId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          triggerKind: null,
          triggerRefId: randomUUID(),
        }),
      );
    });

    it('rejects trigger_key set with trigger_kind NULL (script_executions_trigger_shape_chk)', async () => {
      const fx = await seedFixture();
      const scriptId = await seedScript(fx);
      await expectCheckViolation(
        getTestDb().insert(scriptExecutions).values({
          scriptId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          triggerKind: null,
          triggerKey: 'sweep:disk_pressure:C:',
        }),
      );
    });
  });

  describe('automation_action_results', () => {
    async function seedRun() {
      const [run] = await getTestDb().insert(automationRuns).values({
        triggeredBy: 'trigger-check-integration',
      }).returning();
      if (!run) throw new Error('automation run seeding failed');
      return run.id;
    }

    it('accepts the wisp_assessment kind (#12956)', async () => {
      const fx = await seedFixture();
      const runId = await seedRun();
      await expect(
        getTestDb().insert(automationActionResults).values({
          runId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          actionIndex: 0,
          actionType: 'restart_service',
          triggerKind: 'wisp_assessment',
        }).returning({ id: automationActionResults.id }),
      ).resolves.toHaveLength(1);
    });

    it('rejects an invalid trigger_kind (automation_action_results_trigger_kind_chk)', async () => {
      const fx = await seedFixture();
      const runId = await seedRun();
      await expectCheckViolation(
        getTestDb().insert(automationActionResults).values({
          runId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          actionIndex: 0,
          actionType: 'restart_service',
          triggerKind: 'not_a_real_kind' as never,
        }),
      );
    });

    it('rejects trigger_ref_id set with trigger_kind NULL (automation_action_results_trigger_shape_chk)', async () => {
      const fx = await seedFixture();
      const runId = await seedRun();
      await expectCheckViolation(
        getTestDb().insert(automationActionResults).values({
          runId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          actionIndex: 0,
          actionType: 'restart_service',
          triggerKind: null,
          triggerRefId: randomUUID(),
        }),
      );
    });

    it('rejects trigger_key set with trigger_kind NULL (automation_action_results_trigger_shape_chk)', async () => {
      const fx = await seedFixture();
      const runId = await seedRun();
      await expectCheckViolation(
        getTestDb().insert(automationActionResults).values({
          runId,
          deviceId: fx.deviceId,
          orgId: fx.orgId,
          actionIndex: 0,
          actionType: 'restart_service',
          triggerKind: null,
          triggerKey: 'automation:1',
        }),
      );
    });
  });

  // 2027-02-02-120000 adds these CHECKs NOT VALID (no scan under ACCESS
  // EXCLUSIVE on agent-hot tables); 2027-02-02-120300 validates them in its own
  // transaction. A constraint left NOT VALID would never prove existing rows.
  it('every CHECK the wisp_assessment migration adds is validated once all migrations apply', async () => {
    const names = [
      'action_intents_trigger_kind_chk',
      'action_intents_assessment_autonomy_chk',
      'action_intents_assessment_autonomy_reason_chk',
      'action_intents_assessment_autonomy_origin_chk',
      'script_executions_trigger_kind_chk',
      'automation_action_results_trigger_kind_chk',
    ];
    const rows = (await getTestDb().execute(sql`
      SELECT conname, convalidated FROM pg_constraint
       WHERE contype = 'c' AND conname IN (${sql.join(names.map((n) => sql`${n}`), sql`, `)})
       ORDER BY conname
    `)) as unknown as Array<{ conname: string; convalidated: boolean }>;
    expect(rows.map((r) => r.conname)).toEqual([...names].sort());
    expect(rows.filter((r) => !r.convalidated).map((r) => r.conname)).toEqual([]);
  });
});
