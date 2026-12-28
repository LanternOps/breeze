import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WISP_DISPATCH_DISPOSITIONS, WISP_VERIFICATION_VERDICTS } from '@breeze/shared';
import {
  DENY_LISTED_COLUMNS,
  EFFECTIVE_TRIGGER_MIGRATION,
  MIGRATIONS_DIR,
  TRIGGER_FUNCTION_NAME,
  TRIGGER_MIGRATION_FILES,
  extractTriggerGuard,
} from '../testUtils/actionIntentsTriggerDenyList';

// ---------------------------------------------------------------------------
// action_intents_block_content_update() — static half
// ---------------------------------------------------------------------------
//
// This file is the DDL/text half of the immutability contract and runs under
// the no-database unit runner (`vitest.config.ts`, blocking `test-api` job).
// The deny-list it asserts against is DISCOVERED from the migrations rather
// than hand-listed here — see `src/testUtils/actionIntentsTriggerDenyList.ts`
// for why (the trigger function is CREATE OR REPLACE'd by three migrations and
// reading only the first one is how origin_principal_kind/origin_principal_id
// shipped with zero coverage).
//
// The BEHAVIORAL half — one rejecting UPDATE per deny-listed column against a
// real Postgres, plus the positive controls for the mutable lifecycle columns
// — lives in
// `src/__tests__/integration/actionIntentsImmutabilityTrigger.integration.test.ts`
// and runs in the blocking `integration-test` job. It used to live here behind
// `describe.runIf(!!process.env.DATABASE_URL)`, where it never executed in CI
// at all: `test-api` has no Postgres service and this file was not in
// `vitest.integration.config.ts`'s include list, so all ~28 cases silently
// skipped and approval_scope's immutability — the entire security value of the
// column — was asserted nowhere. Do not move them back.

describe('Action intents migration', () => {
  const migrationPath = join(__dirname, '../../migrations/2026-07-18-action-intents.sql');
  const sql = readFileSync(migrationPath, 'utf8');

  it('is idempotent: only IF NOT EXISTS / IF EXISTS / DO-guarded DDL', () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS action_intents/i);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS intent_outbox/i);
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS action_intents_org_idem_uniq/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS action_intents_org_status_idx/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS intent_outbox_unpublished_idx/i);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS intent_outbox_intent_id_idx/i);
    expect(sql).toMatch(/ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS intent_id/i);
    expect(sql).toMatch(
      /ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS bound_argument_digest/i,
    );
    expect(sql).toMatch(
      /ALTER TABLE approval_requests DROP CONSTRAINT IF EXISTS approval_requests_one_source_chk/i,
    );
    expect(sql).toMatch(/DROP POLICY IF EXISTS breeze_org_isolation_select ON action_intents/i);
  });

  it('never calls gen_random_bytes and never opens an inner transaction', () => {
    expect(sql).not.toMatch(/gen_random_bytes\(/i);
    expect(sql).not.toMatch(/^\s*BEGIN;/im);
    expect(sql).not.toMatch(/^\s*COMMIT;/im);
    expect(sql).toMatch(/gen_random_uuid\(\)/);
  });

  it('uses gen_random_uuid() (pgcrypto-free) for the PK default', () => {
    expect(sql).toMatch(/id UUID PRIMARY KEY DEFAULT gen_random_uuid\(\)/);
  });

  // Every column the immutability trigger guards TODAY, across all three
  // migrations that have (re)defined the function. Hand-written on purpose so
  // adding a column to the trigger is a deliberate, reviewed act — but it is
  // asserted EQUAL to the list parsed out of the effective migration below, so
  // it cannot silently drift the way it did for origin_principal_kind /
  // origin_principal_id (2026-08-06-e) and approval_scope /
  // classification_version / effect_digest (2026-08-14).
  const IMMUTABLE_CONTENT_COLUMNS = [
    // §3.1/§3.4 identity + attribution
    'org_id',
    'requested_by_user_id',
    'requesting_api_key_id',
    'source',
    // 2026-08-06-e: durable origin-principal fact
    'origin_principal_kind',
    'origin_principal_id',
    // 2027-01-19-110200 (#9758): the requester's auth_epoch at filing for an
    // MCP OAuth intent. Release compares it to the live row; an editable
    // value could be rewritten to match.
    'origin_auth_epoch',
    // §3.1/§3.4 action content
    'action_name',
    'action_version',
    'arguments',
    'argument_digest',
    'target_summary',
    'impact_summary',
    'reason',
    'risk_tier',
    'connection_id',
    'tenant_id',
    'idempotency_key',
    'correlation_id',
    'created_at',
    'expires_at',
    // 2026-08-14: tier-3 supervised/four_eyes classification. approval_scope's
    // immutability IS the security value of the column — an editable scope
    // would let an intent switch classification after approvers acted on the
    // original one.
    'approval_scope',
    'classification_version',
    'effect_digest',
    // 2026-09-05-a: the originating agent run is part of the intent's
    // immutable content, for the same reason as the origin fields above — an
    // intent whose attributed run could be swapped after approval would
    // defeat release revalidation.
    'requesting_agent_run_id',
    // 2027-01-06-130000 (tool catalog W04, #5219): the originating flow run,
    // for the same reason as requesting_agent_run_id. Unconditional — its FK
    // is ON DELETE RESTRICT, so there is no tombstone transition to permit.
    'requesting_flow_run_id',
    // 2026-09-23 (P2-2, #4189): typed target scope. scope_kind is a plain
    // deny-listed column (never changes post-creation). scope_device_id's
    // guard is actually conditional — `NEW.scope_device_id IS DISTINCT FROM
    // OLD.scope_device_id AND NEW.scope_device_id IS NOT NULL` — so a
    // non-null->NULL tombstone (the device-delete FK's ON DELETE SET NULL)
    // is allowed through, but the regex parser can't see the AND clause and
    // lists it as a plain deny-listed column regardless. That is fine: this
    // list's job is drift detection, and the column genuinely is guarded.
    'scope_kind',
    'scope_device_id',
    // 2026-09-25 (P2-4, #4191): same conditional-guard shape as
    // scope_device_id above — `NEW.scope_ticket_id IS DISTINCT FROM
    // OLD.scope_ticket_id AND NEW.scope_ticket_id IS NOT NULL` permits only
    // the non-null->NULL tombstone transition (the ticket-delete FK's ON
    // DELETE SET NULL, or a moveOrg detach step), never a retarget.
    'scope_ticket_id',
    // 2026-10-14-100200 (#5205 W04, #5209): AI Operator operation identity.
    // UNCONDITIONAL, unlike the two scope columns above — there is no
    // tombstone direction to permit. `action_intents_task_org_fk` is ON DELETE
    // RESTRICT precisely because SET NULL would strand `task_step_key` /
    // `operation_key` and instantly violate `action_intents_task_link_chk`, so
    // all three are set at INSERT and never written again. They are the
    // identity `ai_operator_operations` is keyed on: an editable `task_id`
    // would let a live intent be re-pointed at a different task after
    // approval.
    'task_id',
    'task_step_key',
    'operation_key',
    // 2026-10-16-120300 (AI script authoring W04, #5612): the unattended
    // lane's typed decision evidence. Written once at INSERT alongside
    // status/decided_via; a release that could rewrite it could relax the
    // very invariants it records.
    'script_reviewer_evidence',
    'trigger_kind',
    'trigger_ref_id',
    'trigger_key',
    // 2026-10-16-193700 (tool catalog W01 PR B, #5216): the external
    // tool-source binding an approver approved. Unconditional — a release
    // that could re-point the intent at a different tool/revision after
    // approval would defeat the drift check in revalidateRelease.ts.
    'tool_source_tool_id',
    'tool_revision',
    // 2027-01-06-160000 (tool catalog W05 PR A, #5220): the flow a chat
    // Tier-3 flow-tool call approved, bound with tool_revision
    // 'flowpub:<publicationId>' (plan Decision 8). Immutable for the same reason.
    'invoked_flow_id',
    // 2027-02-02-120000 (Wisp autonomy ladder W01, #12956): the level a Wisp
    // proposal was decided at and the resolver's reason. Written once at
    // INSERT; an editable level would let a closed Record only proposal be
    // re-labelled as one a person was asked about, or the reverse.
    'assessment_autonomy',
    'assessment_autonomy_reason',
    // 2027-02-02-130000 (Wisp autonomy ladder W02, #12956): a Wisp proposal's
    // identity. The effect guard, derived suspension and the trust report key
    // on it; an editable key would let an attempt leave its operation's
    // suspension or stop holding its effect.
    'wisp_op_key',
    'wisp_effect_key',
  ] as const;

  // 2027-02-02-130000 (W02): written AFTER creation, each once, by its own
  // writer — governed by action_intents_wisp_lifecycle_guard(), never by the
  // content deny-list (a deny-listed column could not be written at all).
  const WISP_WRITE_ONCE_COLUMNS = [
    'wisp_dispatch',
    'wisp_verification',
    'wisp_verified_at',
    'wisp_ack_at',
    'wisp_ack_by_user_id',
    'wisp_ack_reason',
    // 2027-02-02-160000 (W03b): the unattended decision, the bound command and
    // the report phase, each written after creation by system scope.
    'wisp_unattended_reason',
    'wisp_decision_promotion_id',
    'wisp_command_id',
    'wisp_reported',
  ] as const;

  // Deliberately MUTABLE. release_by is written by the approve fan-in
  // (routes/approvals.ts stamps the RELEASE_LEASE_MS lease in the same CAS
  // that flips the intent to approved) and approval_expires_at is a lifecycle
  // deadline; adding either to the deny-list would break the decide path at
  // runtime. Asserted absent here AND exercised positively against a live DB
  // below, so a future "tighten the trigger" change fails a test instead of
  // production.
  const MUTABLE_LIFECYCLE_COLUMNS = [
    'status',
    'approval_expires_at',
    'release_by',
    'decided_at',
    'decided_by_user_id',
    'decided_assurance_level',
    'decided_via',
    'execution_started_at',
    'executed_at',
    'result',
    'error_code',
    'requesting_client_label',
  ] as const;

  it('discovers every migration that redefines the immutability trigger, base first', () => {
    // The base migration CREATEs the table; every later definition is a
    // CREATE OR REPLACE that must sort AFTER it, or a fresh-DB replay applies
    // the replacement before the function's table exists.
    expect(TRIGGER_MIGRATION_FILES[0]).toBe('2026-07-18-action-intents.sql');
    expect(TRIGGER_MIGRATION_FILES.length).toBeGreaterThan(1);
    for (const filename of TRIGGER_MIGRATION_FILES.slice(1)) {
      const body = readFileSync(join(MIGRATIONS_DIR, filename), 'utf8');
      expect(
        body,
        `${filename} must use CREATE OR REPLACE FUNCTION (a bare CREATE is not re-appliable)`,
      ).toMatch(
        new RegExp(`CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+${TRIGGER_FUNCTION_NAME}`, 'i'),
      );
    }
  });

  it('declares the immutability trigger over exactly the content columns', () => {
    expect(sql).toMatch(/action_intents_block_content_update/);
    expect(sql).toMatch(/action_intents_immutable_trg/);
    expect(sql).toMatch(/RAISE EXCEPTION 'action_intents content is immutable'/);

    // Drift gate: the hand-written list must be exactly the trigger's
    // deny-list as of the LAST migration that defines it. Adding a column to
    // the trigger without adding it here (or vice versa) fails right here.
    expect(DENY_LISTED_COLUMNS).toEqual([...IMMUTABLE_CONTENT_COLUMNS].sort());

    // ...and the lifecycle columns must NOT be in it.
    for (const lifecycleCol of MUTABLE_LIFECYCLE_COLUMNS) {
      expect(
        DENY_LISTED_COLUMNS,
        `${lifecycleCol} must stay mutable — it is written after creation`,
      ).not.toContain(lifecycleCol);
    }
    for (const writeOnceCol of WISP_WRITE_ONCE_COLUMNS) {
      expect(
        DENY_LISTED_COLUMNS,
        `${writeOnceCol} is write-once (action_intents_wisp_lifecycle_guard), not immutable content`,
      ).not.toContain(writeOnceCol);
    }
  });

  it('enables and forces RLS on action_intents with breeze_has_org_access policies', () => {
    expect(sql).toMatch(/ALTER TABLE action_intents ENABLE ROW LEVEL SECURITY/);
    expect(sql).toMatch(/ALTER TABLE action_intents FORCE ROW LEVEL SECURITY/);
    const selectPolicyMatches = sql.match(
      /CREATE POLICY breeze_org_isolation_select ON action_intents[\s\S]*?breeze_has_org_access\(org_id\)/,
    );
    expect(selectPolicyMatches).not.toBeNull();
    for (const cmd of ['insert', 'update', 'delete']) {
      expect(sql.toLowerCase()).toMatch(
        new RegExp(`create policy breeze_org_isolation_${cmd} on action_intents`),
      );
    }
  });

  it('leaves intent_outbox truly unscoped, with no RLS and no policies (matches device_commands)', () => {
    // FORCE ROW LEVEL SECURITY with zero policies is default-DENY for every
    // access path — breeze_app is NOSUPERUSER NOBYPASSRLS and
    // withSystemDbAccessContext only sets the breeze.scope GUC, it does not
    // bypass RLS. So intent_outbox must carry NO ENABLE/FORCE ROW LEVEL
    // SECURITY at all, same as device_commands, or every INSERT 42501s.
    expect(sql).not.toMatch(/ALTER TABLE intent_outbox ENABLE ROW LEVEL SECURITY/);
    expect(sql).not.toMatch(/ALTER TABLE intent_outbox FORCE ROW LEVEL SECURITY/);
    expect(sql).not.toMatch(/CREATE POLICY[^\n]*ON intent_outbox/i);
  });

  it('cascades intent_outbox and approval_requests.intent_id from action_intents', () => {
    expect(sql).toMatch(
      /intent_id UUID NOT NULL REFERENCES action_intents\(id\) ON DELETE CASCADE/,
    );
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS intent_id UUID\s+REFERENCES action_intents\(id\) ON DELETE CASCADE/,
    );
  });

  it('indexes intent_outbox.intent_id (matches the Drizzle intentIdIdx declaration)', () => {
    expect(sql).toMatch(
      /CREATE INDEX IF NOT EXISTS intent_outbox_intent_id_idx\s+ON intent_outbox \(intent_id\)/,
    );
  });

  it('enforces at most one source link on approval_requests, permitting all-NULL', () => {
    expect(sql).toMatch(/CONSTRAINT approval_requests_one_source_chk/);
    expect(sql).toMatch(/<=\s*1/);
  });

  it('preflights the approval_requests_one_source_chk constraint with a warn-only row count', () => {
    // Finding 3: a diagnosable, non-destructive COUNT before the constraint
    // add — must appear before the DROP CONSTRAINT/ADD CONSTRAINT pair and
    // must not DELETE or UPDATE any rows.
    const constraintIdx = sql.indexOf('ALTER TABLE approval_requests DROP CONSTRAINT');
    const preflightIdx = sql.indexOf('SELECT COUNT(*) INTO n');
    expect(preflightIdx).toBeGreaterThan(-1);
    expect(preflightIdx).toBeLessThan(constraintIdx);
    const preflightBlock = sql.slice(sql.lastIndexOf('DO $$', constraintIdx), constraintIdx);
    expect(preflightBlock).toMatch(/GET DIAGNOSTICS|SELECT COUNT\(\*\) INTO n/);
    expect(preflightBlock).toMatch(/RAISE WARNING/);
    expect(preflightBlock).not.toMatch(/\bDELETE\b|\bUPDATE\b/i);
  });

  it('enforces exactly one actor on action_intents', () => {
    expect(sql).toMatch(/CONSTRAINT action_intents_one_actor_chk/);
    expect(sql).toMatch(
      /CHECK \(\(requested_by_user_id IS NULL\) <> \(requesting_api_key_id IS NULL\)\)/,
    );
  });

  it('declares the source/status/event_type CHECK-constrained value lists exactly as spec\'d', () => {
    expect(sql).toMatch(/source TEXT NOT NULL CHECK \(source IN \('chat','mcp_api'\)\)/);
    expect(sql).toMatch(
      /status TEXT NOT NULL DEFAULT 'pending_approval'\s+CHECK \(status IN \('pending_approval','approved','executing','completed','failed','rejected','expired','cancelled'\)\)/,
    );
    expect(sql).toMatch(
      /event_type TEXT NOT NULL CHECK \(event_type IN \('intent_created','intent_approved'\)\)/,
    );
  });
});

// ---------------------------------------------------------------------------
// #12956 W02: the Wisp lifecycle on action_intents (wave map C7, C10) — static
// half. The behavioural half (each refusal and each allowed write on a live
// database, as breeze_app) is
// src/__tests__/integration/wispLifecycleColumns.integration.test.ts.
// ---------------------------------------------------------------------------
describe('Wisp lifecycle migrations (W02)', () => {
  const read = (file: string) => readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
  const LIFECYCLE = '2027-02-02-130000-action-intents-wisp-lifecycle.sql';
  const VALIDATE = '2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql';
  const INDEXES = '2027-02-02-130200-action-intents-wisp-idx.sql';
  const W01 = '2027-02-02-120000-wisp-assessment-trigger-kind.sql';
  const lifecycle = read(LIFECYCLE);
  const validate = read(VALIDATE);
  const indexes = read(INDEXES);
  /** SQL statements only: comment lines dropped, so prose never satisfies a match. */
  const code = (source: string) =>
    source.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

  const CHECKS = [
    'action_intents_wisp_columns_origin_chk',
    'action_intents_wisp_op_key_chk',
    'action_intents_wisp_effect_key_chk',
    'action_intents_wisp_dispatch_chk',
    'action_intents_wisp_verification_chk',
    'action_intents_wisp_ack_shape_chk',
    'action_intents_wisp_ack_adverse_chk',
  ] as const;
  const COLUMNS = [
    'wisp_op_key text',
    'wisp_effect_key text',
    'wisp_dispatch text',
    'wisp_verification text',
    'wisp_verified_at timestamptz',
    'wisp_ack_at timestamptz',
    'wisp_ack_by_user_id uuid',
    'wisp_ack_reason text',
  ] as const;

  it('the lifecycle file elects system scope first, then bounds its lock waits; no inner transaction', () => {
    const statements = code(lifecycle).split('\n').filter((line) => line.trim().length > 0);
    expect(statements[0]).toBe("SELECT set_config('breeze.scope', 'system', true);");
    expect(statements[1]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(code(lifecycle)).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });

  it('adds the eight columns nullable with no default (catalog-only, no rewrite) and no FK', () => {
    for (const column of COLUMNS) {
      expect(lifecycle).toContain(`ADD COLUMN IF NOT EXISTS ${column},`);
    }
    const addLines = code(lifecycle).split('\n').filter((line) => /ADD COLUMN/i.test(line));
    expect(addLines).toHaveLength(COLUMNS.length);
    for (const line of addLines) {
      expect(line).not.toMatch(/DEFAULT|NOT NULL|REFERENCES/i);
    }
  });

  it('drops then adds each of the seven CHECKs NOT VALID; the validate file validates exactly those', () => {
    const body = code(lifecycle);
    for (const name of CHECKS) {
      const drop = body.indexOf(`DROP CONSTRAINT IF EXISTS ${name},`);
      const add = body.indexOf(`ADD CONSTRAINT ${name}\n`);
      expect(drop, `${name} dropped first`).toBeGreaterThan(-1);
      expect(add, `${name} added after its drop`).toBeGreaterThan(drop);
      const nextAdd = body.indexOf('ADD CONSTRAINT', add + 1);
      const clause = body.slice(add, nextAdd === -1 ? body.indexOf(';', add) + 1 : nextAdd);
      expect(clause, `${name} is NOT VALID`).toMatch(/\)\s+NOT VALID[,;]/);
    }
    expect(body.match(/ADD CONSTRAINT/g)).toHaveLength(CHECKS.length);

    // One ALTER TABLE with seven VALIDATE subcommands: Postgres checks every
    // queued CHECK in one pass over the table (seven statements read it seven times).
    const alters = code(validate).match(/ALTER TABLE[\s\S]*?;/g) ?? [];
    expect(alters).toHaveLength(1);
    const validated = [...alters[0]!.matchAll(/VALIDATE CONSTRAINT (\w+)[,;]/g)].map((m) => m[1]);
    expect(validated).toEqual([...CHECKS]);
    expect(alters[0]).toMatch(/^ALTER TABLE action_intents\n/);
    expect(code(validate).split('\n').find((line) => line.trim().length > 0))
      .toBe("SELECT set_config('breeze.scope', 'system', true);");
    expect(code(validate)).not.toMatch(/lock_timeout/);
  });

  it('the origin and adverse CHECKs use IS NOT DISTINCT FROM, so a NULL cannot pass them', () => {
    expect(lifecycle).toMatch(/trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'\n\s+OR \(wisp_op_key IS NULL/);
    expect(lifecycle).toMatch(/OR wisp_verification IS NOT DISTINCT FROM 'did_not_hold'\n\s+\) NOT VALID;/);
  });

  it('the disposition and verdict CHECKs mirror the shared vocabulary', () => {
    const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');
    expect(lifecycle).toContain(`wisp_dispatch IN (${list(WISP_DISPATCH_DISPOSITIONS)})`);
    expect(lifecycle).toContain(`wisp_verification IN (${list(WISP_VERIFICATION_VERDICTS)})`);
  });

  it('redefines the content deny-list as the newest definition verbatim plus the two key columns', () => {
    expect(EFFECTIVE_TRIGGER_MIGRATION).toBe(LIFECYCLE);
    expect(TRIGGER_MIGRATION_FILES[TRIGGER_MIGRATION_FILES.length - 2]).toBe(W01);
    const added = [
      '     OR NEW.wisp_op_key IS DISTINCT FROM OLD.wisp_op_key\n',
      '     OR NEW.wisp_effect_key IS DISTINCT FROM OLD.wisp_effect_key\n',
    ];
    let guard = extractTriggerGuard(lifecycle);
    for (const line of added) {
      expect(guard).toContain(line);
      guard = guard.replace(line, '');
    }
    expect(guard).toBe(extractTriggerGuard(read(W01)));
  });

  it('installs both lifecycle triggers idempotently, skipping non-Wisp rows before PL/pgSQL', () => {
    const body = code(lifecycle);
    for (const [trigger, timing] of [
      ['action_intents_wisp_lifecycle_guard', 'BEFORE INSERT OR UPDATE ON action_intents'],
      ['action_intents_wisp_attempt_no_delete', 'BEFORE DELETE ON action_intents'],
    ] as const) {
      expect(body).toContain(`CREATE OR REPLACE FUNCTION ${trigger}()`);
      const drop = body.indexOf(`DROP TRIGGER IF EXISTS ${trigger} ON action_intents;`);
      const create = body.indexOf(`CREATE TRIGGER ${trigger}\n  ${timing}`);
      expect(drop).toBeGreaterThan(-1);
      expect(create).toBeGreaterThan(drop);
      expect(body.slice(create, body.indexOf(';', create))).toMatch(
        /FOR EACH ROW\n\s+WHEN \((NEW|OLD)\.trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'\)\n\s+EXECUTE FUNCTION/,
      );
    }
  });

  it('builds both indexes CONCURRENTLY outside a transaction, each with the invalid-index check, no scope line', () => {
    expect(indexes.split('\n')[0]).toBe('-- @no-transaction');
    expect(code(indexes)).not.toMatch(/set_config/);
    for (const name of ['action_intents_wisp_effect_idx', 'action_intents_wisp_adverse_idx']) {
      const create = indexes.indexOf(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name}\n`);
      expect(create, name).toBeGreaterThan(-1);
      const check = indexes.indexOf(`AND c.relname = '${name}'\n       AND NOT i.indisvalid`, create);
      expect(check, `${name} invalid-index check`).toBeGreaterThan(create);
    }
    expect(indexes).toContain(
      'ON public.action_intents (org_id, scope_device_id, wisp_effect_key)\n  WHERE wisp_effect_key IS NOT NULL;',
    );
    expect(indexes).toContain(
      "ON public.action_intents (org_id, wisp_op_key)\n  WHERE trigger_kind = 'wisp_assessment'\n    AND wisp_ack_at IS NULL\n    AND (status = 'failed' OR wisp_verification = 'did_not_hold');",
    );
  });
});
