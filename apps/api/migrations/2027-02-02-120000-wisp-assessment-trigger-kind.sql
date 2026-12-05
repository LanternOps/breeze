-- #12956 / Wisp autonomy ladder W01: the trigger kind, the level and the
-- identity of a Wisp assessment proposal (wave map C1, C2, C4). Each
-- assessment proposal within the run's row ceiling is at most one
-- action_intents row, and that row says which level it was decided at.
--
--   * trigger_kind 'wisp_assessment' (C4) marks a row filed by the assessment
--     finalizer. The three trigger-kind CHECKs from
--     2026-10-16-182900-remediation-trigger-provenance.sql (never redefined
--     since) gain the kind; script_executions and automation_action_results
--     take it when a released proposal's trigger is carried onto them.
--   * assessment_autonomy / assessment_autonomy_reason (C2, C4) record the
--     level the proposal was decided at ('record_only' < 'ask' <
--     'act_within_policy' < 'full_auto') and the resolver's machine-readable
--     reason (ASSESSMENT_AUTONOMY_REASON_MAX = 200). The origin CHECK pairs
--     them with the kind: a wisp_assessment row carries both, no other row
--     carries either. Both are immutable content (deny-list below).
--   * action_intents_wisp_proposal_uq (C1) makes at most one row per proposal
--     (run, ordinal) in every status, keyed 'wisp-proposal:<run>:<ordinal>'.
--     Unlike action_intents_org_idem_uniq it is not limited to live statuses,
--     so a proposal stored closed (Record only, or refused) still holds its
--     identity. Writers name it as their ON CONFLICT arbiter.
--
-- Existing rows: none can violate the new CHECKs. assessment_autonomy and
-- assessment_autonomy_reason are added here, so every existing row has both
-- NULL, and no existing row has trigger_kind 'wisp_assessment' (the previous
-- action_intents_trigger_kind_chk refused it).
--
-- Lock and scan cost. No table is scanned under ACCESS EXCLUSIVE.
--   * Every CHECK this file adds is NOT VALID: it is enforced on every new
--     and updated row from the moment it is added, and the drop of the old
--     CHECK and the add of the new one are one ALTER TABLE per table, so
--     there is never a moment without one. The scan that proves existing
--     rows runs in 2027-02-02-120300-validate-wisp-assessment-trigger-kind-checks.sql,
--     in its own transaction, under VALIDATE's SHARE UPDATE EXCLUSIVE lock,
--     which lets reads and writes continue.
--   * The added columns are nullable with no default: no rewrite.
--   * The identity index is built first and without CONCURRENTLY. Its
--     predicate matches no existing row, but the build still scans
--     action_intents under a SHARE lock: reads continue, writes to
--     action_intents wait for the scan. The ACCESS EXCLUSIVE locks taken
--     afterwards (action_intents, script_executions,
--     automation_action_results) cover catalog changes only and are held
--     until this file's transaction commits.
--   * lock_timeout bounds each lock wait. If a long transaction holds one of
--     these tables, the file fails after 5 s instead of queueing every agent
--     write behind it, rolls back, and re-runs on the next start.
--
-- Writes no rows; elects system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

-- 1. At most one row per proposal (run, ordinal), in every status (C1) ------
CREATE UNIQUE INDEX IF NOT EXISTS action_intents_wisp_proposal_uq
  ON action_intents (org_id, requesting_agent_run_id, idempotency_key)
  WHERE trigger_kind = 'wisp_assessment';

-- 2. action_intents: the wisp_assessment trigger kind (C4), the level a
--    proposal was decided at and why (C2, C4) -------------------------------
--   * action_intents_trigger_kind_chk gains 'wisp_assessment'.
--   * action_intents_assessment_autonomy_chk mirrors ASSESSMENT_AUTONOMY_LEVELS
--     in @breeze/shared. Every level is storable; the API limits what a
--     person may select.
--   * action_intents_assessment_autonomy_reason_chk mirrors
--     ASSESSMENT_AUTONOMY_REASON_MAX in @breeze/shared.
--   * action_intents_assessment_autonomy_origin_chk: a wisp_assessment row
--     carries a level; no other row does. A level always comes with its
--     reason, and a reason never comes without a level.
ALTER TABLE action_intents
  ADD COLUMN IF NOT EXISTS assessment_autonomy text,
  ADD COLUMN IF NOT EXISTS assessment_autonomy_reason text,
  DROP CONSTRAINT IF EXISTS action_intents_trigger_kind_chk,
  DROP CONSTRAINT IF EXISTS action_intents_assessment_autonomy_chk,
  DROP CONSTRAINT IF EXISTS action_intents_assessment_autonomy_reason_chk,
  DROP CONSTRAINT IF EXISTS action_intents_assessment_autonomy_origin_chk,
  ADD CONSTRAINT action_intents_trigger_kind_chk
    CHECK (trigger_kind IS NULL OR trigger_kind IN (
      'manual','schedule','sweep_finding','alert','monitor',
      'fleet_finding','policy','automation','ticket','anomaly','api',
      'wisp_assessment')) NOT VALID,
  ADD CONSTRAINT action_intents_assessment_autonomy_chk
    CHECK (assessment_autonomy IS NULL OR assessment_autonomy IN (
      'record_only','ask','act_within_policy','full_auto')) NOT VALID,
  ADD CONSTRAINT action_intents_assessment_autonomy_reason_chk
    CHECK (char_length(assessment_autonomy_reason) <= 200) NOT VALID,
  ADD CONSTRAINT action_intents_assessment_autonomy_origin_chk
    CHECK (
      (trigger_kind IS NOT DISTINCT FROM 'wisp_assessment') = (assessment_autonomy IS NOT NULL)
      AND (assessment_autonomy IS NULL) = (assessment_autonomy_reason IS NULL)
    ) NOT VALID;

-- 3. Immutable content ---------------------------------------------------------
-- A level that could be rewritten after the fact would let a closed Record
-- only proposal be re-labelled as one a person was asked about, or the
-- reverse. Redefinition of the deny-list from
-- 2027-01-19-110200-action-intents-origin-auth-epoch.sql (the newest
-- definition), verbatim, plus assessment_autonomy and
-- assessment_autonomy_reason.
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
     OR (NEW.scope_device_id IS DISTINCT FROM OLD.scope_device_id AND NEW.scope_device_id IS NOT NULL)
     OR (NEW.scope_ticket_id IS DISTINCT FROM OLD.scope_ticket_id AND NEW.scope_ticket_id IS NOT NULL) THEN
    RAISE EXCEPTION 'action_intents content is immutable';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

-- 4. The wisp_assessment trigger kind on the tables a released proposal's
--    trigger is carried onto (C4). script_executions takes every agent script
--    result, so neither swap scans: NOT VALID, validated by the 120300 file.
ALTER TABLE script_executions
  DROP CONSTRAINT IF EXISTS script_executions_trigger_kind_chk,
  ADD CONSTRAINT script_executions_trigger_kind_chk
    CHECK (trigger_kind IS NULL OR trigger_kind IN (
      'manual','schedule','sweep_finding','alert','monitor',
      'fleet_finding','policy','automation','ticket','anomaly','api',
      'wisp_assessment')) NOT VALID;

ALTER TABLE automation_action_results
  DROP CONSTRAINT IF EXISTS automation_action_results_trigger_kind_chk,
  ADD CONSTRAINT automation_action_results_trigger_kind_chk
    CHECK (trigger_kind IS NULL OR trigger_kind IN (
      'manual','schedule','sweep_finding','alert','monitor',
      'fleet_finding','policy','automation','ticket','anomaly','api',
      'wisp_assessment')) NOT VALID;
