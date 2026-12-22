-- #12956 / Wisp autonomy ladder W02: the lifecycle of a Wisp attempt on its
-- action_intents row (wave map C7, C10; plan D1, D4, D8, R8).
--
-- No new table. Eight nullable columns, set only on a `wisp_assessment` row:
--
--   * wisp_op_key, wisp_effect_key: the identity of the proposal (the policy
--     key of the call and 'sha256:' + hex digest of [op key, effect object]),
--     written at insert by both Wisp writers. Immutable: added to the content
--     deny-list below. NULL on Wisp rows written before this wave (readers key
--     those from the stored arguments).
--   * wisp_dispatch: whether the attempt's command was sent
--     ('not_dispatched' / 'dispatched' / 'indeterminate'), written once, by
--     system scope, in the statement that moves the row out of `executing`.
--   * wisp_verification, wisp_verified_at: the fix-watch verdict
--     ('held' / 'did_not_hold' / 'unknown'), written once, by system scope, on
--     a completed row whose watch already holds the matching state. The time
--     is the database's (clock_timestamp()); a caller-supplied value is
--     replaced.
--   * wisp_ack_at, wisp_ack_by_user_id, wisp_ack_reason: a person's
--     acknowledgement of an adverse attempt, written once, outside system
--     scope, by the session's own user (breeze_current_user_id()). The time is
--     the database's. No FK on wisp_ack_by_user_id: it is a historical copy,
--     and the audit row names the person.
--
-- action_intents_wisp_lifecycle_guard() (BEFORE INSERT OR UPDATE, Wisp rows):
--   * an insert carries none of the six write-once columns;
--   * each of the three groups is written once, only by its writer, only at
--     the transition that defines it; any other change raises
--     'action_intents: wisp lifecycle is write-once';
--   * on a terminal Wisp row, executed_at and execution_started_at are frozen
--     (they are the evidence that an attempt ran).
--   It deliberately does NOT freeze terminal rows wholesale: result retention
--   nulls `result`, secret sealing rewrites it, and ON DELETE SET NULL clears
--   decided_by_user_id / scope_device_id / scope_ticket_id on terminal rows.
--   W01's action_intents_terminal_status_final already freezes status and
--   error_code, and the deny-list freezes content.
--
-- action_intents_wisp_attempt_no_delete() (BEFORE DELETE, Wisp rows): a row
-- that may have run (execution_started_at set, or wisp_dispatch 'dispatched'
-- or 'indeterminate', acknowledged or not) or an unacknowledged adverse
-- attempt is deleted only in system scope, which is how tenant erasure runs
-- (services/tenantCascade.ts). An org member's delete policy still removes a
-- Wisp row that never ran. Without this, an org user could delete the
-- failures that suspend an operation, or the attempt a fix watch hangs off
-- (the watch's FK cascades from the intent).
--
-- Adverse (plan D8): status 'failed' with wisp_dispatch 'dispatched' (a row
-- with no disposition: executed_at set and error_code not 'execution_lost'),
-- or wisp_verification 'did_not_hold'.
--
-- BEFORE row triggers on action_intents fire in name order:
--   UPDATE: action_intents_caller_target_immutable, action_intents_immutable_trg
--   (content deny-list), action_intents_stamp_status_changed_at,
--   action_intents_terminal_status_final, then action_intents_wisp_lifecycle_guard
--   last, so the timestamps it assigns are what is stored.
--
-- Hot table. Both triggers carry a WHEN clause on trigger_kind, so a non-Wisp
-- row never enters PL/pgSQL. trigger_kind is immutable content, so NEW and OLD
-- agree on it for every UPDATE the deny-list lets through.
--
-- Existing rows: none can violate the CHECKs. The columns are new (NULL on
-- every row), and the origin CHECK accepts all-NULL on any trigger_kind.
--
-- Lock and scan cost. No table is rewritten or scanned under ACCESS EXCLUSIVE.
--   * The columns are nullable with no default: a catalog change only.
--   * Every CHECK is added NOT VALID: enforced on new and updated rows at
--     once; the scan that proves existing rows runs in
--     2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql under
--     VALIDATE's SHARE UPDATE EXCLUSIVE lock, which lets reads and writes go on.
--   * The two indexes are built CONCURRENTLY by
--     2027-02-02-130200-action-intents-wisp-idx.sql.
--   * lock_timeout bounds each lock wait: if a long transaction holds
--     action_intents, this file fails after 5 s instead of queueing every
--     intent write behind it, rolls back, and re-runs on the next start.
--
-- Tenancy: columns on an already-registered table (shape 1). No policy,
-- cascade or merge change; the eight columns are `included` in
-- CORE_TENANT_EXPORT_POLICY. Writes no rows; elects system scope first anyway,
-- per the migrations README.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

-- 1. Columns and CHECKs ------------------------------------------------------
--   * _origin_chk: only a wisp_assessment row carries any of the eight. IS
--     NOT DISTINCT FROM, so a NULL trigger_kind is "not Wisp" (a plain
--     equality would make the CHECK NULL, which passes).
--   * _op_key_chk: 1..200 characters (the guard refuses an op key over 200
--     with wisp_effect_unkeyable before any insert).
--   * _effect_key_chk: 'sha256:' + 64 lower-case hex digits.
--   * _dispatch_chk / _verification_chk mirror WISP_DISPATCH_DISPOSITIONS and
--     WISP_VERIFICATION_VERDICTS in @breeze/shared; a verdict always comes
--     with its time.
--   * _ack_shape_chk: the acknowledgement's three columns are set together;
--     the reason is 1..500 characters after trimming (the API validator
--     mirrors 500).
--   * _ack_adverse_chk: only a failed or did_not_hold row is acknowledged
--     (the trigger applies the full adverse rule; this is the backstop).
ALTER TABLE action_intents
  ADD COLUMN IF NOT EXISTS wisp_op_key text,
  ADD COLUMN IF NOT EXISTS wisp_effect_key text,
  ADD COLUMN IF NOT EXISTS wisp_dispatch text,
  ADD COLUMN IF NOT EXISTS wisp_verification text,
  ADD COLUMN IF NOT EXISTS wisp_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS wisp_ack_at timestamptz,
  ADD COLUMN IF NOT EXISTS wisp_ack_by_user_id uuid,
  ADD COLUMN IF NOT EXISTS wisp_ack_reason text,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_columns_origin_chk,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_op_key_chk,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_effect_key_chk,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_dispatch_chk,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_verification_chk,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_ack_shape_chk,
  DROP CONSTRAINT IF EXISTS action_intents_wisp_ack_adverse_chk,
  ADD CONSTRAINT action_intents_wisp_columns_origin_chk
    CHECK (
      trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'
      OR (wisp_op_key IS NULL
          AND wisp_effect_key IS NULL
          AND wisp_dispatch IS NULL
          AND wisp_verification IS NULL
          AND wisp_verified_at IS NULL
          AND wisp_ack_at IS NULL
          AND wisp_ack_by_user_id IS NULL
          AND wisp_ack_reason IS NULL)
    ) NOT VALID,
  ADD CONSTRAINT action_intents_wisp_op_key_chk
    CHECK (wisp_op_key IS NULL OR char_length(wisp_op_key) BETWEEN 1 AND 200) NOT VALID,
  ADD CONSTRAINT action_intents_wisp_effect_key_chk
    CHECK (wisp_effect_key IS NULL OR wisp_effect_key ~ '^sha256:[0-9a-f]{64}$') NOT VALID,
  ADD CONSTRAINT action_intents_wisp_dispatch_chk
    CHECK (wisp_dispatch IS NULL
           OR wisp_dispatch IN ('not_dispatched', 'dispatched', 'indeterminate')) NOT VALID,
  ADD CONSTRAINT action_intents_wisp_verification_chk
    CHECK (
      (wisp_verification IS NULL OR wisp_verification IN ('held', 'did_not_hold', 'unknown'))
      AND (wisp_verification IS NULL) = (wisp_verified_at IS NULL)
    ) NOT VALID,
  ADD CONSTRAINT action_intents_wisp_ack_shape_chk
    CHECK (
      (wisp_ack_at IS NULL) = (wisp_ack_by_user_id IS NULL)
      AND (wisp_ack_at IS NULL) = (wisp_ack_reason IS NULL)
      AND (wisp_ack_reason IS NULL OR char_length(btrim(wisp_ack_reason)) BETWEEN 1 AND 500)
    ) NOT VALID,
  ADD CONSTRAINT action_intents_wisp_ack_adverse_chk
    CHECK (
      wisp_ack_at IS NULL
      OR status = 'failed'
      OR wisp_verification IS NOT DISTINCT FROM 'did_not_hold'
    ) NOT VALID;

-- 2. Immutable content ---------------------------------------------------------
-- The identity a guard, a suspension and the trust report key on cannot be
-- rewritten after the fact. Redefinition of the deny-list from
-- 2027-02-02-120000-wisp-assessment-trigger-kind.sql (the newest definition),
-- verbatim, plus wisp_op_key and wisp_effect_key.
CREATE OR REPLACE FUNCTION action_intents_block_content_update()
RETURNS TRIGGER AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     OR NEW.requesting_api_key_id IS DISTINCT FROM OLD.requesting_api_key_id
     OR NEW.requesting_agent_run_id IS DISTINCT FROM OLD.requesting_agent_run_id
     OR NEW.requesting_flow_run_id IS DISTINCT FROM OLD.requesting_flow_run_id
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.origin_principal_kind IS DISTINCT FROM OLD.origin_principal_kind
     OR NEW.origin_principal_id IS DISTINCT FROM OLD.origin_principal_id
     OR NEW.origin_auth_epoch IS DISTINCT FROM OLD.origin_auth_epoch
     OR NEW.action_name IS DISTINCT FROM OLD.action_name
     OR NEW.action_version IS DISTINCT FROM OLD.action_version
     OR NEW.arguments IS DISTINCT FROM OLD.arguments
     OR NEW.argument_digest IS DISTINCT FROM OLD.argument_digest
     OR NEW.target_summary IS DISTINCT FROM OLD.target_summary
     OR NEW.impact_summary IS DISTINCT FROM OLD.impact_summary
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.risk_tier IS DISTINCT FROM OLD.risk_tier
     OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.approval_scope IS DISTINCT FROM OLD.approval_scope
     OR NEW.classification_version IS DISTINCT FROM OLD.classification_version
     OR NEW.effect_digest IS DISTINCT FROM OLD.effect_digest
     OR NEW.scope_kind IS DISTINCT FROM OLD.scope_kind
     OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.task_step_key IS DISTINCT FROM OLD.task_step_key
     OR NEW.operation_key IS DISTINCT FROM OLD.operation_key
     OR NEW.script_reviewer_evidence IS DISTINCT FROM OLD.script_reviewer_evidence
     OR NEW.trigger_kind IS DISTINCT FROM OLD.trigger_kind
     OR NEW.trigger_ref_id IS DISTINCT FROM OLD.trigger_ref_id
     OR NEW.trigger_key IS DISTINCT FROM OLD.trigger_key
     OR NEW.tool_source_tool_id IS DISTINCT FROM OLD.tool_source_tool_id
     OR NEW.tool_revision IS DISTINCT FROM OLD.tool_revision
     OR NEW.invoked_flow_id IS DISTINCT FROM OLD.invoked_flow_id
     OR NEW.assessment_autonomy IS DISTINCT FROM OLD.assessment_autonomy
     OR NEW.assessment_autonomy_reason IS DISTINCT FROM OLD.assessment_autonomy_reason
     OR NEW.wisp_op_key IS DISTINCT FROM OLD.wisp_op_key
     OR NEW.wisp_effect_key IS DISTINCT FROM OLD.wisp_effect_key
     OR (NEW.scope_device_id IS DISTINCT FROM OLD.scope_device_id AND NEW.scope_device_id IS NOT NULL)
     OR (NEW.scope_ticket_id IS DISTINCT FROM OLD.scope_ticket_id AND NEW.scope_ticket_id IS NOT NULL) THEN
    RAISE EXCEPTION 'action_intents content is immutable';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- 3. The Wisp lifecycle: write-once, by its own writer, at its own transition -
-- Every refusal is SQLSTATE 23000 (integrity_constraint_violation), like
-- action_intents_terminal_status_final.
CREATE OR REPLACE FUNCTION action_intents_wisp_lifecycle_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_system boolean;
  v_adverse boolean;
BEGIN
  -- Non-Wisp rows: the WHEN clause on the trigger already skips them; this is
  -- the same test, in case the function is ever attached without it.
  IF NEW.trigger_kind IS DISTINCT FROM 'wisp_assessment' THEN
    RETURN NEW;
  END IF;

  -- A new row starts with no lifecycle: dispatch, verdict and acknowledgement
  -- are written later, each by its own writer.
  IF TG_OP = 'INSERT' THEN
    IF NEW.wisp_dispatch IS NOT NULL
       OR NEW.wisp_verification IS NOT NULL
       OR NEW.wisp_verified_at IS NOT NULL
       OR NEW.wisp_ack_at IS NOT NULL
       OR NEW.wisp_ack_by_user_id IS NOT NULL
       OR NEW.wisp_ack_reason IS NOT NULL THEN
      RAISE EXCEPTION 'action_intents: a new wisp row has no lifecycle yet'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- Outside system scope a Wisp row is born unrun: an org-scope session
    -- cannot insert an attempt that is already running or finished, which
    -- would read as adverse (suspending the operation) or hold the effect.
    IF public.breeze_current_scope() IS DISTINCT FROM 'system'
       AND (NEW.status IN ('executing', 'completed', 'failed')
            OR NEW.executed_at IS NOT NULL
            OR NEW.execution_started_at IS NOT NULL) THEN
      RAISE EXCEPTION 'action_intents: only system scope runs, ends or re-times a wisp attempt'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;

  v_system := public.breeze_current_scope() = 'system';

  -- Only the release worker and the reaper (both system scope) run, end or
  -- re-time an attempt. Otherwise an org-scope session could clear a live
  -- attempt's claim time, end it with no disposition, and delete it as if it
  -- had never run.
  IF NOT v_system
     AND ((OLD.status = 'executing' AND NEW.status IS DISTINCT FROM 'executing')
          OR (NEW.status = 'executing' AND OLD.status IS DISTINCT FROM 'executing')
          OR (NEW.status IN ('completed', 'failed') AND OLD.status IS DISTINCT FROM NEW.status)
          OR NEW.executed_at IS DISTINCT FROM OLD.executed_at
          OR NEW.execution_started_at IS DISTINCT FROM OLD.execution_started_at) THEN
    RAISE EXCEPTION 'action_intents: only system scope runs, ends or re-times a wisp attempt'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- A terminal Wisp row keeps the evidence that it ran.
  IF OLD.status IN ('completed', 'failed', 'rejected', 'expired', 'cancelled')
     AND (NEW.executed_at IS DISTINCT FROM OLD.executed_at
          OR NEW.execution_started_at IS DISTINCT FROM OLD.execution_started_at) THEN
    RAISE EXCEPTION 'action_intents: a terminal wisp attempt keeps its execution times'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;

  -- Disposition: once, by system scope, in the statement that moves the row
  -- out of executing.
  IF NEW.wisp_dispatch IS DISTINCT FROM OLD.wisp_dispatch THEN
    IF OLD.wisp_dispatch IS NOT NULL THEN
      RAISE EXCEPTION 'action_intents: wisp lifecycle is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT v_system
       OR OLD.status IS DISTINCT FROM 'executing'
       OR NEW.status NOT IN ('completed', 'failed') THEN
      RAISE EXCEPTION 'action_intents: a wisp disposition is written by system scope as the attempt leaves executing'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- Verdict: once, by system scope, on a completed row whose fix watch holds
  -- the matching state. The time is the database's.
  IF NEW.wisp_verification IS DISTINCT FROM OLD.wisp_verification
     OR NEW.wisp_verified_at IS DISTINCT FROM OLD.wisp_verified_at THEN
    IF OLD.wisp_verification IS NOT NULL
       OR OLD.wisp_verified_at IS NOT NULL
       OR NEW.wisp_verification IS NULL THEN
      RAISE EXCEPTION 'action_intents: wisp lifecycle is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT v_system THEN
      RAISE EXCEPTION 'action_intents: a wisp verdict is written by system scope'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.status IS DISTINCT FROM 'completed'
       OR NOT EXISTS (
         SELECT 1
           FROM ai_agent_fix_watches w
          WHERE w.intent_id = NEW.id
            AND w.org_id = NEW.org_id
            AND ((NEW.wisp_verification = 'held' AND w.state = 'held_qualified')
                 OR (NEW.wisp_verification = 'did_not_hold' AND w.state = 'recurred')
                 OR (NEW.wisp_verification = 'unknown' AND w.state IN ('inconclusive', 'cancelled')))
       ) THEN
      RAISE EXCEPTION 'action_intents: a wisp verdict must match the attempt''s fix watch'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.wisp_verified_at := clock_timestamp();
  END IF;

  -- Acknowledgement: once, by the session's own user (never system scope), on
  -- an adverse attempt. The time is the database's.
  IF NEW.wisp_ack_at IS DISTINCT FROM OLD.wisp_ack_at
     OR NEW.wisp_ack_by_user_id IS DISTINCT FROM OLD.wisp_ack_by_user_id
     OR NEW.wisp_ack_reason IS DISTINCT FROM OLD.wisp_ack_reason THEN
    IF OLD.wisp_ack_at IS NOT NULL
       OR OLD.wisp_ack_by_user_id IS NOT NULL
       OR OLD.wisp_ack_reason IS NOT NULL THEN
      RAISE EXCEPTION 'action_intents: wisp lifecycle is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF v_system
       OR NEW.wisp_ack_by_user_id IS NULL
       OR NEW.wisp_ack_by_user_id IS DISTINCT FROM public.breeze_current_user_id() THEN
      RAISE EXCEPTION 'action_intents: a wisp acknowledgement is written by the signed-in person'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    v_adverse := (OLD.status = 'failed'
                  AND (OLD.wisp_dispatch IS NOT DISTINCT FROM 'dispatched'
                       OR (OLD.wisp_dispatch IS NULL
                           AND OLD.executed_at IS NOT NULL
                           AND OLD.error_code IS DISTINCT FROM 'execution_lost')))
                 OR OLD.wisp_verification IS NOT DISTINCT FROM 'did_not_hold';
    IF NOT v_adverse THEN
      RAISE EXCEPTION 'action_intents: only an adverse wisp attempt is acknowledged'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.wisp_ack_at := clock_timestamp();
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS action_intents_wisp_lifecycle_guard ON action_intents;
CREATE TRIGGER action_intents_wisp_lifecycle_guard
  BEFORE INSERT OR UPDATE ON action_intents
  FOR EACH ROW
  WHEN (NEW.trigger_kind IS NOT DISTINCT FROM 'wisp_assessment')
  EXECUTE FUNCTION action_intents_wisp_lifecycle_guard();

-- 4. A Wisp attempt that may have run is erased only with its tenant ---------
CREATE OR REPLACE FUNCTION action_intents_wisp_attempt_no_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.trigger_kind IS DISTINCT FROM 'wisp_assessment'
     OR public.breeze_current_scope() = 'system' THEN
    RETURN OLD;
  END IF;
  IF OLD.execution_started_at IS NOT NULL
     OR OLD.wisp_dispatch IN ('dispatched', 'indeterminate')
     OR (OLD.wisp_ack_at IS NULL
         AND ((OLD.status = 'failed'
               AND (OLD.wisp_dispatch IS NOT DISTINCT FROM 'dispatched'
                    OR (OLD.wisp_dispatch IS NULL
                        AND OLD.executed_at IS NOT NULL
                        AND OLD.error_code IS DISTINCT FROM 'execution_lost')))
              OR OLD.wisp_verification IS NOT DISTINCT FROM 'did_not_hold')) THEN
    RAISE EXCEPTION 'action_intents: a wisp attempt that may have run is deleted only with its tenant'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS action_intents_wisp_attempt_no_delete ON action_intents;
CREATE TRIGGER action_intents_wisp_attempt_no_delete
  BEFORE DELETE ON action_intents
  FOR EACH ROW
  WHEN (OLD.trigger_kind IS NOT DISTINCT FROM 'wisp_assessment')
  EXECUTE FUNCTION action_intents_wisp_attempt_no_delete();
