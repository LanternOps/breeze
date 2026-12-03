-- #12956 / Wisp autonomy ladder W03b: the unattended decision, claim and
-- report of a Wisp attempt on its action_intents row (wave map C7, C11, C13;
-- plan D4, D5, D7, D12, D14).
--
-- No new table. Four nullable columns, no default, set only on a
-- `wisp_assessment` row and only by system scope:
--
--   * wisp_unattended_reason: the decision on a candidate, written once while
--     the row is `pending_approval`. 'authorized' (Breeze's policy accepted
--     the fix unattended), 'person:<reason>' (handed to a person) or
--     'sample:<reason>' (an Ask row's read-only sample). At most 200
--     characters (WISP_UNATTENDED_REASON_MAX in @breeze/shared).
--   * wisp_decision_promotion_id: the Wisp promotion the authorization relied
--     on, written once, in the authorizing statement. No FK: a historical copy;
--     the promotion row may later be revoked or erased with its tenant.
--   * wisp_command_id: the device command bound when the authorized attempt
--     is claimed (approved -> executing), written once. No FK: device commands
--     are deleted by retention, and the late-failure revocation that reads
--     this binding must still be recordable after that.
--   * wisp_reported: which report phase of the attempt has been posted:
--     NULL -> 'attempt' -> 'final', or NULL -> 'final'. Never backwards, never
--     cleared; written at any status (a final report follows the terminal
--     transition).
--
-- action_intents_wisp_lifecycle_guard() is redefined: its newest definition
-- (2027-02-02-130000-action-intents-wisp-lifecycle.sql) verbatim, plus:
--   * an insert carries none of the four;
--   * wisp_unattended_reason: once, system scope, only while OLD.status is
--     'pending_approval'. 'authorized' requires, in the same statement,
--     status 'approved', decided_via 'policy', policy_decision_state
--     'authorized', no deciding user and a promotion id. A 'person:'
--     or 'sample:' write leaves the status as it is;
--   * wisp_decision_promotion_id: once, only together with 'authorized';
--   * wisp_command_id: once, system scope, only in the transition
--     approved -> executing of a row authorized by policy;
--   * wisp_reported: system scope, forward only;
--   * the acknowledgement also admits a policy-authorized attempt whose
--     disposition is 'indeterminate' ("could not confirm"), which blocks
--     unattended work for its operation until a person acknowledges it. The
--     acknowledgement CHECKs are unchanged: such an attempt ends 'failed',
--     which action_intents_wisp_ack_adverse_chk already admits.
-- The trigger binding is unchanged (BEFORE INSERT OR UPDATE, WHEN
-- trigger_kind = 'wisp_assessment'), so only the function is replaced.
--
-- Writing wisp_reported on a terminal row is allowed by every trigger on the
-- table: action_intents_terminal_status_final freezes only status and
-- error_code, the content deny-list does not name the column, and this guard
-- freezes only the execution times of a terminal row.
--
-- Hot table. CHECKs are added NOT VALID, and only when absent, so a re-run
-- never turns a validated constraint back into an unvalidated one (precedent:
-- 2026-11-14-100400-ai-model-registry-session-agent-columns.sql). The scan
-- that proves existing rows runs in
-- 2027-02-02-160100-validate-action-intents-wisp-unattended-checks.sql under
-- VALIDATE's SHARE UPDATE EXCLUSIVE lock. The columns are nullable with no
-- default (catalog only). lock_timeout bounds each lock wait: if a long
-- transaction holds action_intents, this file fails after 5 s, rolls back and
-- re-runs on the next start.
--
-- Existing rows: none can violate the CHECKs (the columns are new, NULL on
-- every row, and every CHECK accepts all-NULL).
--
-- Tenancy: columns on an already-registered table (shape 1). No policy,
-- cascade or merge change; the four columns are `included` in
-- CORE_TENANT_EXPORT_POLICY. Writes no rows; elects system scope first anyway,
-- per the migrations README.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

-- 1. Columns -----------------------------------------------------------------
ALTER TABLE action_intents
  ADD COLUMN IF NOT EXISTS wisp_unattended_reason text,
  ADD COLUMN IF NOT EXISTS wisp_decision_promotion_id uuid,
  ADD COLUMN IF NOT EXISTS wisp_command_id uuid,
  ADD COLUMN IF NOT EXISTS wisp_reported text;

-- 2. CHECKs, NOT VALID, only when absent -------------------------------------
--   * _origin_chk: only a wisp_assessment row carries any of the four. IS NOT
--     DISTINCT FROM, so a NULL trigger_kind is "not Wisp".
--   * _reason_chk: 'authorized', or 'person:' / 'sample:' with a reason; at
--     most 200 characters.
--   * _promotion_chk / _command_chk: only an authorized row names a promotion
--     or a bound command.
--   * _reported_chk: the two report phases.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'action_intents_wisp_unattended_origin_chk'
                    AND conrelid = 'public.action_intents'::regclass) THEN
    ALTER TABLE action_intents ADD CONSTRAINT action_intents_wisp_unattended_origin_chk
      CHECK (
        trigger_kind IS NOT DISTINCT FROM 'wisp_assessment'
        OR (wisp_unattended_reason IS NULL
            AND wisp_decision_promotion_id IS NULL
            AND wisp_command_id IS NULL
            AND wisp_reported IS NULL)
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'action_intents_wisp_unattended_reason_chk'
                    AND conrelid = 'public.action_intents'::regclass) THEN
    ALTER TABLE action_intents ADD CONSTRAINT action_intents_wisp_unattended_reason_chk
      CHECK (
        wisp_unattended_reason IS NULL
        OR (char_length(wisp_unattended_reason) <= 200
            AND (wisp_unattended_reason = 'authorized'
                 OR wisp_unattended_reason LIKE 'person:_%'
                 OR wisp_unattended_reason LIKE 'sample:_%'))
      ) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'action_intents_wisp_unattended_promotion_chk'
                    AND conrelid = 'public.action_intents'::regclass) THEN
    ALTER TABLE action_intents ADD CONSTRAINT action_intents_wisp_unattended_promotion_chk
      CHECK (wisp_decision_promotion_id IS NULL OR wisp_unattended_reason = 'authorized') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'action_intents_wisp_unattended_command_chk'
                    AND conrelid = 'public.action_intents'::regclass) THEN
    ALTER TABLE action_intents ADD CONSTRAINT action_intents_wisp_unattended_command_chk
      CHECK (wisp_command_id IS NULL OR wisp_unattended_reason = 'authorized') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'action_intents_wisp_unattended_reported_chk'
                    AND conrelid = 'public.action_intents'::regclass) THEN
    ALTER TABLE action_intents ADD CONSTRAINT action_intents_wisp_unattended_reported_chk
      CHECK (wisp_reported IS NULL OR wisp_reported IN ('attempt', 'final')) NOT VALID;
  END IF;
END $$;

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
       OR NEW.wisp_ack_reason IS NOT NULL
       -- W03b: the unattended decision, the bound command and the report
       -- phase are written later too.
       OR NEW.wisp_unattended_reason IS NOT NULL
       OR NEW.wisp_decision_promotion_id IS NOT NULL
       OR NEW.wisp_command_id IS NOT NULL
       OR NEW.wisp_reported IS NOT NULL THEN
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

  -- W03b. The unattended decision: once, by system scope, while the attempt
  -- awaits a decision. 'authorized' is the policy's approval and lands in the
  -- same statement as status 'approved', decided_via 'policy' and the
  -- promotion it relied on; 'person:' and 'sample:' leave the row with the
  -- person.
  IF NEW.wisp_unattended_reason IS DISTINCT FROM OLD.wisp_unattended_reason THEN
    IF OLD.wisp_unattended_reason IS NOT NULL THEN
      RAISE EXCEPTION 'action_intents: wisp lifecycle is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT v_system THEN
      RAISE EXCEPTION 'action_intents: wisp unattended columns are written by system scope'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status IS DISTINCT FROM 'pending_approval' THEN
      RAISE EXCEPTION 'action_intents: a wisp unattended reason is written while the attempt awaits a decision'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NEW.wisp_unattended_reason = 'authorized' THEN
      -- A policy decision is never attributed to a person.
      IF NEW.status IS DISTINCT FROM 'approved'
         OR NEW.decided_via IS DISTINCT FROM 'policy'
         OR NEW.policy_decision_state IS DISTINCT FROM 'authorized'
         OR NEW.decided_by_user_id IS NOT NULL
         OR NEW.wisp_decision_promotion_id IS NULL THEN
        RAISE EXCEPTION 'action_intents: an authorized wisp attempt is approved by policy, by no person, with its promotion in the same statement'
          USING ERRCODE = 'integrity_constraint_violation';
      END IF;
    ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'action_intents: a wisp refusal or sample leaves the attempt awaiting a person'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- The promotion an authorization relied on: once, only in the authorizing
  -- statement (which the rule above confines to system scope).
  IF NEW.wisp_decision_promotion_id IS DISTINCT FROM OLD.wisp_decision_promotion_id THEN
    IF OLD.wisp_decision_promotion_id IS NOT NULL THEN
      RAISE EXCEPTION 'action_intents: wisp lifecycle is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.wisp_unattended_reason IS NOT NULL
       OR NEW.wisp_unattended_reason IS DISTINCT FROM 'authorized' THEN
      RAISE EXCEPTION 'action_intents: a wisp decision promotion is written only with its authorization'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- The bound command: once, by system scope, in the claim of an attempt the
  -- policy authorized (approved -> executing).
  IF NEW.wisp_command_id IS DISTINCT FROM OLD.wisp_command_id THEN
    IF OLD.wisp_command_id IS NOT NULL THEN
      RAISE EXCEPTION 'action_intents: wisp lifecycle is write-once'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF NOT v_system THEN
      RAISE EXCEPTION 'action_intents: wisp unattended columns are written by system scope'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF OLD.status IS DISTINCT FROM 'approved'
       OR NEW.status IS DISTINCT FROM 'executing'
       OR OLD.wisp_unattended_reason IS DISTINCT FROM 'authorized'
       OR OLD.decided_via IS DISTINCT FROM 'policy'
       OR NEW.decided_via IS DISTINCT FROM 'policy' THEN
      RAISE EXCEPTION 'action_intents: a wisp command is bound only as a policy-authorized attempt is claimed'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- The report phase: by system scope, forward only (NULL -> attempt -> final,
  -- or NULL -> final), at any status.
  IF NEW.wisp_reported IS DISTINCT FROM OLD.wisp_reported THEN
    IF NOT v_system THEN
      RAISE EXCEPTION 'action_intents: wisp unattended columns are written by system scope'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    -- IS NOT DISTINCT FROM throughout: a NULL NEW value must refuse, not
    -- make the whole test NULL (which IF reads as false).
    IF NOT ((OLD.wisp_reported IS NULL
             AND (NEW.wisp_reported IS NOT DISTINCT FROM 'attempt'
                  OR NEW.wisp_reported IS NOT DISTINCT FROM 'final'))
            OR (OLD.wisp_reported IS NOT DISTINCT FROM 'attempt'
                AND NEW.wisp_reported IS NOT DISTINCT FROM 'final')) THEN
      RAISE EXCEPTION 'action_intents: a wisp report phase only moves forward'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;

  -- Acknowledgement: once, by the session's own user (never system scope), on
  -- an adverse attempt, or (W03b) on a policy-authorized attempt that could
  -- not be confirmed. The time is the database's.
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
                 OR OLD.wisp_verification IS NOT DISTINCT FROM 'did_not_hold'
                 -- W03b: an unconfirmed policy-authorized attempt.
                 OR (OLD.decided_via IS NOT DISTINCT FROM 'policy'
                     AND OLD.wisp_unattended_reason IS NOT DISTINCT FROM 'authorized'
                     AND OLD.wisp_dispatch IS NOT DISTINCT FROM 'indeterminate');
    IF NOT v_adverse THEN
      RAISE EXCEPTION 'action_intents: only an adverse wisp attempt is acknowledged'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.wisp_ack_at := clock_timestamp();
  END IF;

  RETURN NEW;
END $$;
