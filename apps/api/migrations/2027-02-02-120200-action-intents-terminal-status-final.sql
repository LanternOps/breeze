-- #12956 / Wisp autonomy ladder W01: a terminal action intent's status and
-- error_code are final.
--
-- Once an intent is completed, failed, rejected, expired or cancelled, no
-- UPDATE may change its status or its error_code. Every other column a
-- terminal row legitimately loses or gains keeps working: result retention
-- nulls `result`, device/ticket deletion and moves tombstone the scope
-- columns, `dispatch_started_at` is stamped, and `decided_by_user_id` falls to
-- NULL when the deciding user is deleted. A live row may still enter a
-- terminal status with an error_code, and a terminal row rewritten with its
-- own status and error_code is a no-op on those columns and is allowed.
--
-- Why a trigger: wave map C1 (docs/superpowers/plans/ai-mcp/
-- 2026-11-30-wisp-autonomy-ladder-w00-wave-map-and-contracts.md, "The proof:
-- every path that changes an intent's status") enumerates every status writer
-- (17 rows; row 17, kill-and-clear, writes no intent). Every one carries a
-- live from-status predicate except rows 5-6: the deferred human fan-out's
-- CAS (runDeferredHumanFanout) predicated only on policy_decision_state, and
-- the no-approver cancel inside runHumanFanout, reached through it, rewrote
-- status, error_code and decided_at by id alone. Together they could cancel
-- an expired intent and give approvers cards for a dead one. This wave closes
-- them in code: the deferred fan-out CAS now requires pending_approval. This
-- trigger makes the rule structural for every intent origin and every writer
-- added later, mirroring flow_runs_immutable_guard
-- (2027-01-07-140000-flow-webhooks-tools-budgets.sql).
--
-- BEFORE UPDATE row triggers on action_intents fire in name order:
--   1. action_intents_caller_target_immutable  (raises on caller/target change)
--   2. action_intents_immutable_trg            (content deny-list, raises)
--   3. action_intents_stamp_status_changed_at  (writes only status_changed_at)
--   4. action_intents_terminal_status_final    (this one)
-- None of 1-3 assigns NEW.status or NEW.error_code, so this guard sees exactly
-- what the writer asked for. A content violation raises first, which is fine.
--
-- Rolling-deploy caveat. While old API or worker instances run beside new
-- ones, an old instance still has the status-free deferred fan-out CAS. On a
-- terminal row still marked policy_decision_state = 'unattempted' it can
-- create approval cards until it is replaced. Where it then rewrites the
-- intent (the no-approver cancel), this trigger refuses the status and
-- error_code change, so that transaction fails and rolls back whole: the
-- policy_decision_state flip, the intent_cancelled outbox event and anything
-- else it wrote. But an old instance whose fan-out finds approvers writes no
-- status or error_code, so its cards stand. Those cards cannot be decided
-- (deciding needs the intent in pending_approval) and the approval reaper
-- expires them.
--
-- Tenancy: a trigger on an already-registered table; no column, policy,
-- cascade or export-policy change. Writes no rows; elects system scope first
-- anyway, per the migrations README.
--
-- DROP/CREATE TRIGGER lock action_intents against writes (ACCESS EXCLUSIVE
-- for the drop, SHARE ROW EXCLUSIVE for the create), briefly once granted.
-- lock_timeout bounds the wait: if a long transaction holds action_intents,
-- the file fails after 5 s instead of queueing every intent write behind it,
-- rolls back, and re-runs on the next start.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION action_intents_terminal_status_final()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status IN ('completed', 'failed', 'rejected', 'expired', 'cancelled')
     AND (NEW.status IS DISTINCT FROM OLD.status
          OR NEW.error_code IS DISTINCT FROM OLD.error_code) THEN
    RAISE EXCEPTION 'action_intents: a terminal status is final' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS action_intents_terminal_status_final ON action_intents;
CREATE TRIGGER action_intents_terminal_status_final
  BEFORE UPDATE ON action_intents
  FOR EACH ROW EXECUTE FUNCTION action_intents_terminal_status_final();
