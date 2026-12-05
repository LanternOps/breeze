/**
 * Live-Postgres behavioral coverage for `action_intents_block_content_update()`
 * — the BEFORE UPDATE trigger that makes an intent's content immutable once
 * created.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM `src/db/migration-action-intents.test.ts`
 * ---------------------------------------------------------------------------
 * These cases used to live inside that unit suite behind
 * `describe.runIf(!!process.env.DATABASE_URL)`. They never ran in CI:
 *
 *   - the blocking `test-api` job has no Postgres service and no DATABASE_URL,
 *     so every case skipped; and
 *   - `migration-action-intents.test.ts` was not in
 *     `vitest.integration.config.ts`'s include list, so the integration job
 *     never picked it up either.
 *
 * Net: `approval_scope`'s immutability — which IS the security value of the
 * column, because an editable scope would let an intent switch approval
 * classification after approvers had already acted on the original one — was
 * asserted nowhere that executes. Same failure mode the sibling suite's header
 * calls out for `origin_principal_kind` / `origin_principal_id`.
 *
 * Living under `src/__tests__/integration/` is what fixes that, and it is the
 * repo's established home for "prove this migration's DDL actually behaves"
 * suites (`ringThirdPartyBackfillMigration.integration.test.ts`,
 * `refreshTokenStorageHardeningMigration.integration.test.ts`, …). That
 * directory is matched wholesale by BOTH configs — `vitest.integration.config.ts`'s
 * `src/__tests__/integration/**\/*.test.ts` include AND `vitest.config.ts`'s
 * `src/__tests__/integration/**` exclude — so the file runs in the blocking
 * `integration-test` job and contributes zero skips to the unit runner, with no
 * per-file hand-listing needed in either config.
 *
 * FIXTURES ARE PER-TEST, NOT PER-FILE. The shared integration setup
 * (`./setup`) TRUNCATEs the core tenant tables in a global `beforeEach`, and
 * `action_intents.org_id` REFERENCES organizations(id), so anything seeded in a
 * `beforeAll` is CASCADE-deleted before the second test in the file. Seeding in
 * `beforeEach` is what makes the suite truncation-safe; it is also why every
 * case gets a genuinely fresh `pending_approval` intent rather than inheriting
 * whatever the previous case left behind.
 *
 * The deny-list itself is DISCOVERED from the migrations (see
 * `src/testUtils/actionIntentsTriggerDenyList.ts`), and this suite asserts it
 * has one behavioral case per column — so the next column added to the trigger
 * arrives with a real rejecting-UPDATE test or fails right here.
 *
 * AGENT-ORIGINATED BASE FIXTURE (wave 3, #3824, task 5 fix round 1): the
 * seeded intent is agent-originated (source/origin_principal_kind = 'ai_agent',
 * requesting_agent_run_id set) rather than human-originated, specifically so
 * `requesting_agent_run_id` has a non-null starting value to change FROM. A
 * second live `ai_agent_runs` row in the SAME org is also seeded — unused by
 * the generic it.each case below (which, like every other column here, uses a
 * context-free random value; see the comment on CONTENT_COLUMN_UPDATES for
 * why that's sufficient) but consumed by the dedicated
 * "blocks swapping requesting_agent_run_id..." test after the it.each block,
 * which proves the trigger blocks the swap even when the new value would
 * otherwise satisfy every CHECK and the composite FK.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql as sqlTag } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { partners, organizations, users, actionIntents, aiAgents, aiAgentRuns } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import {
  DENY_LISTED_COLUMNS,
  TRIGGER_FUNCTION_NAME,
  parseDenyListedColumns,
} from '../../testUtils/actionIntentsTriggerDenyList';

/**
 * Seeds partner -> org -> user -> agent -> two live ai_agent_runs (same org)
 * -> an agent-originated `pending_approval` action_intent attributed to the
 * FIRST run. Returns the intent id and the SECOND run's id (a valid swap
 * target under the same org, unattached to any intent). Called from
 * `beforeEach` (see the header note on the shared TRUNCATE hook).
 */
async function seedPendingIntent(): Promise<{ id: string; otherRunId: string }> {
  const sfx = randomUUID().slice(0, 8);
  return withSystemDbAccessContext(async () => {
    const [partner] = await db
      .insert(partners)
      .values({ name: `Intent Test Partner ${sfx}`, slug: `intent-test-${sfx}` })
      .returning({ id: partners.id });
    const [org] = await db
      .insert(organizations)
      .values({ currencyCode: 'USD', partnerId: partner!.id, name: 'Intent Test Org', slug: `intent-test-org-${sfx}` })
      .returning({ id: organizations.id });
    const [user] = await db
      .insert(users)
      .values({
        partnerId: partner!.id,
        orgId: org!.id,
        email: `intent-test-${sfx}@example.com`,
        name: 'Intent Test User',
        status: 'active',
      })
      .returning({ id: users.id });
    const [agent] = await db
      .insert(aiAgents)
      .values({ orgId: org!.id, partnerId: null, kind: 'triage', name: 'Triage', createdBy: user!.id })
      .returning({ id: aiAgents.id });
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: agent!.id,
        orgId: org!.id,
        triggerKind: 'alert',
        dedupeKey: `intent-immutability-${sfx}-1`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });
    // A second live run, SAME org, never attached to an intent — the valid
    // swap target for the dedicated requesting_agent_run_id test below.
    const [otherRun] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: agent!.id,
        orgId: org!.id,
        triggerKind: 'alert',
        dedupeKey: `intent-immutability-${sfx}-2`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });

    const values: NewActionIntent = {
      orgId: org!.id,
      partnerId: partner!.id,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: agent!.id,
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
    };
    const [intent] = await db.insert(actionIntents).values(values).returning({
      id: actionIntents.id,
    });
    return { id: intent!.id, otherRunId: otherRun!.id };
  });
}

describe('action_intents immutability trigger (live DB)', () => {
  let intentId: string;
  let otherRunId: string;

  beforeEach(async () => {
    const seeded = await seedPendingIntent();
    intentId = seeded.id;
    otherRunId = seeded.otherRunId;
  });

  // One rejecting UPDATE per deny-listed column. Keyed by DB column name so
  // the keys can be asserted equal to the parsed deny-list — that assertion
  // (below) is what forces the NEXT column added to the trigger to arrive
  // with a behavioral test rather than only a static one.
  //
  // Every value here also violates a CHECK/FK (or would, for org_id and the
  // actor columns, including requesting_agent_run_id — a fixed random UUID
  // here is not a real ai_agent_runs row, so it collides with the composite
  // FK (requesting_agent_run_id, org_id) -> ai_agent_runs(id, org_id), a
  // 23503, not action_intents_one_actor_chk: swapping the column's value
  // in place still leaves exactly one actor column non-null). That is fine
  // and deliberate:
  // action_intents_immutable_trg is a BEFORE UPDATE ... FOR EACH ROW trigger,
  // and BEFORE-row triggers run ahead of CHECK and referential-integrity
  // evaluation, so the immutability RAISE is always the error that surfaces.
  // If one of these ever reports an FK/CHECK message instead, the trigger
  // stopped firing — which is exactly the failure this suite exists to catch.
  // (A dedicated test below additionally proves the block holds even when
  // the new requesting_agent_run_id value is fully legitimate — a second
  // live, same-org run — so this case's reliance on trigger-before-CHECK
  // ordering isn't the only thing standing between this suite and a false
  // pass on that column.)
  const CONTENT_COLUMN_UPDATES: Record<string, Partial<NewActionIntent>> = {
    org_id: { orgId: randomUUID() },
    requested_by_user_id: { requestedByUserId: randomUUID() },
    requesting_api_key_id: { requestingApiKeyId: randomUUID() },
    requesting_agent_run_id: { requestingAgentRunId: randomUUID() },
    // 2027-01-06-130000 (tool catalog W04, #5219): unconditional guard. The
    // seeded intent starts with it NULL, so setting it is the blocked
    // direction; the trigger raises before the one-actor / flow-origin CHECKs
    // and the composite flow_runs FK get to complain.
    requesting_flow_run_id: { requestingFlowRunId: randomUUID() },
    source: { source: 'mcp_api' },
    origin_principal_kind: { originPrincipalKind: 'api_key' },
    origin_principal_id: { originPrincipalId: `key-${randomUUID().slice(0, 8)}` },
    // 2027-01-19-110200 (#9758): the seeded intent starts NULL; the BEFORE
    // UPDATE trigger raises before action_intents_origin_auth_epoch_chk.
    origin_auth_epoch: { originAuthEpoch: 7 },
    action_name: { actionName: 'm365.mailbox.enable' },
    action_version: { actionVersion: 2 },
    arguments: { arguments: { mailbox: 'someone-else@example.com' } },
    argument_digest: { argumentDigest: 'b'.repeat(64) },
    target_summary: { targetSummary: 'Disable mailbox someone-else@example.com' },
    impact_summary: { impactSummary: 'A different user loses access' },
    reason: { reason: 'Changed reason' },
    risk_tier: { riskTier: 2 },
    connection_id: { connectionId: randomUUID() },
    tenant_id: { tenantId: randomUUID() },
    idempotency_key: { idempotencyKey: `idem-changed-${randomUUID().slice(0, 8)}` },
    correlation_id: { correlationId: randomUUID() },
    created_at: { createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    expires_at: { expiresAt: new Date(Date.now() + 6 * 60 * 60 * 1000) },
    approval_scope: { approvalScope: 'supervised' },
    classification_version: { classificationVersion: 99 },
    effect_digest: { effectDigest: 'c'.repeat(64) },
    // 2026-09-23 (P2-2, #4189): scope_kind never changes post-creation.
    scope_kind: { scopeKind: 'device' },
    // scope_device_id's guard is conditional (see the migration + the unit
    // suite's comment): only a transition TO a non-null value is blocked —
    // the fixture's seeded intent starts with scope_device_id NULL, so
    // setting it to any UUID is the blocked direction. The allowed tombstone
    // direction (non-null -> NULL) is exercised separately in
    // aiAgentSchedulesPartnerRls.integration.test.ts, which seeds a non-null
    // starting value.
    scope_device_id: { scopeDeviceId: randomUUID() },
    // 2026-09-25 (P2-4, #4191): same conditional-guard shape as
    // scope_device_id above. The fixture's seeded intent starts with
    // scope_ticket_id NULL, so setting it to any UUID is the blocked
    // direction; the allowed tombstone (non-null -> NULL) is exercised
    // elsewhere once a Task A3/A6 fixture seeds a non-null starting value.
    scope_ticket_id: { scopeTicketId: randomUUID() },
    // 2026-10-14-100200 (#5205 W04, #5209): AI Operator operation identity.
    // Unconditional guards — no tombstone direction to permit, because
    // `action_intents_task_org_fk` is ON DELETE RESTRICT. The seeded intent
    // starts with all three NULL, so setting any one of them is the blocked
    // direction, and the BEFORE UPDATE trigger raises before either the
    // all-or-none CHECK (`action_intents_task_link_chk`) or the FK gets to
    // complain — which is what makes a single-column patch a valid probe here.
    trigger_kind: { triggerKind: 'alert' },
    trigger_ref_id: { triggerRefId: randomUUID() },
    trigger_key: { triggerKey: 'alert:disk low' },
    task_id: { taskId: randomUUID() },
    task_step_key: { taskStepKey: 'restart-service' },
    operation_key: { operationKey: 'restart:spooler:1' },
    // 2026-10-16-120300 (AI script authoring W04, #5612): the unattended
    // lane's typed decision evidence. Written once at INSERT; the seeded
    // intent starts with it NULL, so setting any blob is the blocked direction.
    // 2026-10-16-193700 (tool catalog W01 PR B, #5216): external tool
    // binding. Unconditional guards; the seeded intent starts with both NULL,
    // so setting either is the blocked direction. Single-column patches are
    // valid probes because the BEFORE UPDATE trigger raises before
    // `action_intents_external_tool_chk` gets to complain about the pairing.
    tool_source_tool_id: { toolSourceToolId: randomUUID() },
    tool_revision: { toolRevision: 'rev-2' },
    // 2027-01-06-160000 (tool catalog W05 PR A, #5220): the invoked-flow
    // binding. Same single-column probe reasoning as tool_source_tool_id.
    invoked_flow_id: { invokedFlowId: randomUUID() },
    // 2027-02-02-120000 (Wisp autonomy ladder W01, #12956): the seeded intent
    // starts with both NULL, so setting either is the blocked direction; the
    // BEFORE UPDATE trigger raises before
    // action_intents_assessment_autonomy_origin_chk gets to complain. The
    // dedicated wisp_assessment case below changes a level that every CHECK
    // would accept.
    assessment_autonomy: { assessmentAutonomy: 'ask' },
    assessment_autonomy_reason: { assessmentAutonomyReason: 'grant_live:ask' },
    // 2027-02-02-130000 (Wisp autonomy ladder W02, #12956): a Wisp proposal's
    // identity. The seeded intent starts with both NULL, so setting either is
    // the blocked direction; the BEFORE UPDATE trigger raises before
    // action_intents_wisp_columns_origin_chk gets to complain. The dedicated
    // wisp_assessment case below changes keys every CHECK would accept.
    wisp_op_key: { wispOpKey: 'manage_services:restart' },
    wisp_effect_key: { wispEffectKey: `sha256:${'d'.repeat(64)}` },
    script_reviewer_evidence: {
      scriptReviewerEvidence: {
        proposalId: randomUUID(), reviewId: randomUUID(), contentDigest: 'a'.repeat(64), scannerVersion: '2026-09-11.1',
        reviewerModel: 'test', reviewerPromptVersion: 'test', touchClasses: ['temp_files'],
        policySnapshot: { ceiling: 'low', allowedClasses: ['temp_files'], perHour: 10 },
        laneReservationAt: new Date().toISOString(), checkpointRequired: false,
      },
    },
  };

  it('has a behavioral case for every column on the trigger deny-list', () => {
    expect(Object.keys(CONTENT_COLUMN_UPDATES).sort()).toEqual(DENY_LISTED_COLUMNS);
  });

  it('the live function body matches the migration this suite parsed', async () => {
    // Belt-and-braces on the drift gate: the static list is derived from the
    // migration FILE, this checks the function actually installed in the
    // database agrees. Catches a DB whose migration ledger is behind, and a
    // hand-patched function in a long-lived environment.
    const [fn] = await withSystemDbAccessContext(() =>
      db.execute<{ prosrc: string }>(sqlTag`
        SELECT p.prosrc AS prosrc
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = ${TRIGGER_FUNCTION_NAME}
      `),
    );
    expect(fn?.prosrc, 'immutability trigger function missing from the database').toBeDefined();
    expect(parseDenyListedColumns(fn!.prosrc)).toEqual(DENY_LISTED_COLUMNS);
  });

  it.each(Object.entries(CONTENT_COLUMN_UPDATES) as Array<[string, Partial<NewActionIntent>]>)(
    'rejects an UPDATE that changes the content column %s',
    async (_column, patch) => {
      // Drizzle/postgres-js wraps the underlying Postgres error: the thrown
      // error's own `.message` is a generic "Failed query: ..." summary,
      // and the actual RAISE EXCEPTION text lands on `.cause.message`.
      let caught: unknown;
      try {
        await withSystemDbAccessContext(() =>
          db.update(actionIntents).set(patch).where(eq(actionIntents.id, intentId)),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught, 'expected the immutability trigger to reject the UPDATE').toBeDefined();
      const cause = (caught as { cause?: unknown })?.cause;
      const causeMessage = cause instanceof Error ? cause.message : undefined;
      const topMessage = caught instanceof Error ? caught.message : String(caught);
      expect(causeMessage ?? topMessage).toMatch(/action_intents content is immutable/);
    },
  );

  // Stronger companion to the generic requesting_agent_run_id case above:
  // otherRunId is a REAL, LIVE ai_agent_runs row in the SAME org as the
  // intent. Swapping to it would satisfy action_intents_one_actor_chk
  // (still exactly one actor), action_intents_agent_origin_chk and
  // action_intents_agent_source_chk (origin/source stay 'ai_agent'), and the
  // composite (requesting_agent_run_id, org_id) -> ai_agent_runs(id, org_id)
  // FK — every constraint Task 2 added except the immutability trigger
  // itself. If the trigger ever stopped firing (or fired after CHECK/FK
  // instead of before), this is the case that would catch it: the generic
  // it.each case above would still "pass" on an FK/CHECK error message by
  // accident, but this one cannot, because there is no other constraint left
  // to fail.
  it('blocks swapping requesting_agent_run_id even to a second, valid, same-org run', async () => {
    let caught: unknown;
    try {
      await withSystemDbAccessContext(() =>
        db
          .update(actionIntents)
          .set({ requestingAgentRunId: otherRunId })
          .where(eq(actionIntents.id, intentId)),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught, 'expected the immutability trigger to reject the UPDATE').toBeDefined();
    const cause = (caught as { cause?: unknown })?.cause;
    const causeMessage = cause instanceof Error ? cause.message : undefined;
    const topMessage = caught instanceof Error ? caught.message : String(caught);
    expect(causeMessage ?? topMessage).toMatch(/action_intents content is immutable/);
  });

  // #12956 (2027-02-02-120000): on a wisp_assessment row, moving the level
  // from 'ask' to 'record_only' (with a new reason) satisfies every CHECK on
  // the table, so only the immutability trigger can refuse it.
  it('blocks changing a wisp_assessment row\'s level and reason even to valid values', async () => {
    const wispId = await withSystemDbAccessContext(async () => {
      const [row] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
      const { id: _id, createdAt: _c, ...rest } = row!;
      const [inserted] = await db.insert(actionIntents).values({
        ...(rest as NewActionIntent),
        idempotencyKey: `wisp-proposal:${row!.requestingAgentRunId}:0`,
        correlationId: randomUUID(),
        triggerKind: 'wisp_assessment',
        assessmentAutonomy: 'ask',
        assessmentAutonomyReason: 'grant_live:ask',
      }).returning({ id: actionIntents.id });
      return inserted!.id;
    });
    let caught: unknown;
    try {
      await withSystemDbAccessContext(() =>
        db
          .update(actionIntents)
          .set({ assessmentAutonomy: 'record_only', assessmentAutonomyReason: 'grant_live:record_only' })
          .where(eq(actionIntents.id, wispId)),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught, 'expected the immutability trigger to reject the UPDATE').toBeDefined();
    const cause = (caught as { cause?: unknown })?.cause;
    const causeMessage = cause instanceof Error ? cause.message : undefined;
    const topMessage = caught instanceof Error ? caught.message : String(caught);
    expect(causeMessage ?? topMessage).toMatch(/action_intents content is immutable/);
  });

  // #12956 W02 (2027-02-02-130000): on a wisp_assessment row, re-keying the
  // proposal to another valid op key and effect key satisfies every CHECK on
  // the table (and the lifecycle guard, which governs other columns), so only
  // the immutability trigger can refuse it. Each key is tried on its own.
  it.each([
    ['wisp_op_key', { wispOpKey: 'manage_services:stop' }],
    ['wisp_effect_key', { wispEffectKey: `sha256:${'e'.repeat(64)}` }],
  ] as Array<[string, Partial<NewActionIntent>]>)(
    'blocks re-keying a wisp_assessment row\'s %s even to a valid value',
    async (_column, patch) => {
      const wispId = await withSystemDbAccessContext(async () => {
        const [row] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
        const { id: _id, createdAt: _c, ...rest } = row!;
        const [inserted] = await db.insert(actionIntents).values({
          ...(rest as NewActionIntent),
          idempotencyKey: `wisp-proposal:${row!.requestingAgentRunId}:0`,
          correlationId: randomUUID(),
          triggerKind: 'wisp_assessment',
          assessmentAutonomy: 'ask',
          assessmentAutonomyReason: 'grant_live:ask',
          wispOpKey: 'manage_services:restart',
          wispEffectKey: `sha256:${'d'.repeat(64)}`,
        }).returning({ id: actionIntents.id });
        return inserted!.id;
      });
      let caught: unknown;
      try {
        await withSystemDbAccessContext(() =>
          db.update(actionIntents).set(patch).where(eq(actionIntents.id, wispId)),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught, 'expected the immutability trigger to reject the UPDATE').toBeDefined();
      const cause = (caught as { cause?: unknown })?.cause;
      const causeMessage = cause instanceof Error ? cause.message : undefined;
      const topMessage = caught instanceof Error ? caught.message : String(caught);
      expect(causeMessage ?? topMessage).toMatch(/action_intents content is immutable/);
    },
  );

  it('allows an UPDATE to a lifecycle column (status) to succeed', async () => {
    await withSystemDbAccessContext(() =>
      db.update(actionIntents).set({ status: 'approved' }).where(eq(actionIntents.id, intentId)),
    );
    const [row] = await withSystemDbAccessContext(() =>
      db.select({ status: actionIntents.status }).from(actionIntents).where(eq(actionIntents.id, intentId)),
    );
    expect(row?.status).toBe('approved');
  });

  // The mirror image of the deny-list cases, and the reason they matter:
  // release_by MUST be writable after creation or the approve fan-in
  // (routes/approvals.ts, stamping the RELEASE_LEASE_MS lease in the same
  // CAS that flips the intent to approved) throws at runtime, and the
  // release worker's COALESCE(release_by, expires_at) claim never gets a
  // fresh lease. Without this test, adding release_by to the trigger
  // deny-list would break production with a green suite.
  it('allows an UPDATE to release_by (the decide-path lease stamp)', async () => {
    const lease = new Date(Date.now() + 10 * 60 * 1000);
    await withSystemDbAccessContext(() =>
      db.update(actionIntents).set({ releaseBy: lease }).where(eq(actionIntents.id, intentId)),
    );
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({ releaseBy: actionIntents.releaseBy })
        .from(actionIntents)
        .where(eq(actionIntents.id, intentId)),
    );
    expect(row?.releaseBy?.getTime()).toBe(lease.getTime());
  });

  it('allows an UPDATE to approval_expires_at (the pending-approval deadline)', async () => {
    const deadline = new Date(Date.now() + 30 * 60 * 1000);
    await withSystemDbAccessContext(() =>
      db
        .update(actionIntents)
        .set({ approvalExpiresAt: deadline })
        .where(eq(actionIntents.id, intentId)),
    );
    const [row] = await withSystemDbAccessContext(() =>
      db
        .select({ approvalExpiresAt: actionIntents.approvalExpiresAt })
        .from(actionIntents)
        .where(eq(actionIntents.id, intentId)),
    );
    expect(row?.approvalExpiresAt?.getTime()).toBe(deadline.getTime());
  });
});

// Tool catalog W01 PR B (#5216): the external tool binding is a PAIR — both
// columns set or both NULL — pinned by `action_intents_external_tool_chk`
// (migrations/2026-10-16-193700-action-intents-external-tool.sql). A tool id
// without a revision is an unrevalidatable half-record; a revision without a
// tool id pins nothing.
describe('action_intents external tool binding CHECK (live DB)', () => {
  let intentId: string;
  beforeEach(async () => {
    intentId = (await seedPendingIntent()).id;
  });

  async function cloneIntentWith(overrides: Partial<NewActionIntent>): Promise<void> {
    await withSystemDbAccessContext(async () => {
      const [row] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
      const { id: _id, createdAt: _c, ...rest } = row!;
      await db.insert(actionIntents).values({
        ...(rest as NewActionIntent),
        idempotencyKey: `idem-ext-${randomUUID().slice(0, 8)}`,
        correlationId: randomUUID(),
        ...overrides,
      });
    });
  }

  it('rejects a tool id without a revision with 23514', async () => {
    await expect(cloneIntentWith({ toolSourceToolId: randomUUID(), toolRevision: null }))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'action_intents_external_tool_chk' } });
  });

  it('rejects a revision without a tool id with 23514', async () => {
    await expect(cloneIntentWith({ toolSourceToolId: null, toolRevision: 'rev-1' }))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'action_intents_external_tool_chk' } });
  });

  it('accepts a full binding, and the id carries no FK (a stale id is evidence, not an error)', async () => {
    // A random uuid names no tool_source_tools row: the column is deliberately
    // FK-less (schema/actionIntents.ts), so this must insert cleanly.
    await expect(cloneIntentWith({ toolSourceToolId: randomUUID(), toolRevision: 'rev-1' })).resolves.toBeUndefined();
  });
});

// #9758 (2027-01-19-110200): origin_auth_epoch is recorded only for an
// MCP-origin OAuth intent; action_intents_origin_auth_epoch_chk refuses it on
// every other origin.
describe('action_intents origin_auth_epoch CHECK (live DB)', () => {
  let intentId: string;
  beforeEach(async () => {
    intentId = (await seedPendingIntent()).id;
  });

  async function cloneIntentWith(overrides: Partial<NewActionIntent>): Promise<void> {
    await withSystemDbAccessContext(async () => {
      const [row] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).limit(1);
      const { id: _id, createdAt: _c, ...rest } = row!;
      await db.insert(actionIntents).values({
        ...(rest as NewActionIntent),
        idempotencyKey: `idem-epoch-${randomUUID().slice(0, 8)}`,
        correlationId: randomUUID(),
        ...overrides,
      });
    });
  }

  /** The seeded org's user, so an mcp_api clone has a requester (one-actor CHECK). */
  async function seededUserId(): Promise<string> {
    return withSystemDbAccessContext(async () => {
      const [row] = await db.select({ orgId: actionIntents.orgId }).from(actionIntents)
        .where(eq(actionIntents.id, intentId)).limit(1);
      const [user] = await db.select({ id: users.id }).from(users).where(eq(users.orgId, row!.orgId)).limit(1);
      return user!.id;
    });
  }

  it('rejects an epoch on a non-OAuth (ai_agent) intent with 23514', async () => {
    await expect(cloneIntentWith({ originAuthEpoch: 3 }))
      .rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'action_intents_origin_auth_epoch_chk' } });
  });

  it('rejects an epoch on an mcp_api api_key intent with 23514', async () => {
    const userId = await seededUserId();
    await expect(cloneIntentWith({
      source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: randomUUID(),
      requestingAgentRunId: null, requestedByUserId: userId, originAuthEpoch: 3,
    })).rejects.toMatchObject({ cause: { code: '23514', constraint_name: 'action_intents_origin_auth_epoch_chk' } });
  });

  it('accepts an epoch on an mcp_api oauth_grant intent', async () => {
    const userId = await seededUserId();
    await expect(cloneIntentWith({
      source: 'mcp_api', originPrincipalKind: 'oauth_grant', originPrincipalId: 'grant-epoch',
      requestingAgentRunId: null, requestedByUserId: userId, originAuthEpoch: 3,
    })).resolves.toBeUndefined();
  });
});
