-- #12956 / Wisp autonomy ladder W01: validates the six CHECKs that
-- 2027-02-02-120000-wisp-assessment-trigger-kind.sql added NOT VALID. A
-- separate file, so the scans run in this file's own transaction under
-- VALIDATE's SHARE UPDATE EXCLUSIVE lock, which lets reads and writes (every
-- agent script result into script_executions, every new action intent)
-- continue while the existing rows are checked.
-- No existing row can fail: the trigger-kind lists only gained a value, and
-- the assessment columns are NULL on every row that predates them.
--
-- No lock_timeout: SHARE UPDATE EXCLUSIVE does not conflict with the ROW
-- EXCLUSIVE lock writers take, so a queued VALIDATE never stalls agent
-- writes (same as 2027-01-30-130001-validate-script-executions-approval-method.sql).
--
-- Idempotent: validating an already valid constraint is a no-op.
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_trigger_kind_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_assessment_autonomy_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_assessment_autonomy_reason_chk;
ALTER TABLE action_intents VALIDATE CONSTRAINT action_intents_assessment_autonomy_origin_chk;
ALTER TABLE script_executions VALIDATE CONSTRAINT script_executions_trigger_kind_chk;
ALTER TABLE automation_action_results VALIDATE CONSTRAINT automation_action_results_trigger_kind_chk;
