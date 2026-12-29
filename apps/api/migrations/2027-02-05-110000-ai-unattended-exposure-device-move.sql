-- #13040: a device move never fails on, and never re-stamps, a row of the
-- unattended-action ledger (ai_unattended_exposure).
--
-- What failed. breeze_cascade_device_org_id() re-stamps org_id on every table
-- breeze_device_child_orgid_tables() returns, and ai_unattended_exposure was
-- one of them (it has device_id and org_id). The row's (org_id, partner_id)
-- pair is held by ai_unattended_exposure_org_partner_fk, which is NOT
-- DEFERRABLE, and the loop sets org_id alone. So:
--   * a move of a device with a ledger row to an org under ANOTHER partner
--     failed at its UPDATE devices SET org_id statement with 23503 on
--     ai_unattended_exposure_org_partner_fk (no SET CONSTRAINTS can defer it);
--   * a move within one partner committed, but carried the source org's
--     unattended actions into the destination org's ledger, where the
--     blast-cap reads (exposureBudget.ts, actRevalidation.ts,
--     wisp/unattendedEligibility.ts) count them against the new org.
--
-- The rule. A ledger row records what an agent did for the org that owned the
-- device at the time. It stays with that org (and its partner), like the run it
-- names (ai_agent_runs, also excluded below). routes/devices/core.ts and
-- moveOrg.coverage.test.ts (INTENTIONALLY_NO_ORG_ID) already said so; only the
-- database disagreed.
--
-- The change. breeze_device_child_orgid_tables() excludes
-- ai_unattended_exposure. Body copied VERBATIM from the newest prior
-- definition, 2027-02-02-135000-fix-watch-device-move.sql, with only that name
-- (and its comment) added to the NOT IN list
-- (deviceOwnershipEpochs.integration.test.ts pins the full exclusion set). Its
-- runtime caller, breeze_cascade_device_org_id(), is not changed.
--
-- No repair. Rows an earlier same-partner move re-stamped are not returned to
-- their source org: every org-keyed read of the ledger looks back 24 hours,
-- and the daily retention job deletes rows older than 48 hours
-- (jobs/aiUnattendedExposureRetention.ts), so any such row has left every
-- org-keyed read within a day of this file and is deleted by the first daily
-- prune after it turns 48 hours old. (The run-slot check in
-- wisp/unattendedEligibility.ts reads by run_id with no window until then.)
-- A cross-partner move never committed, so it left nothing to repair.
--
-- Org merge is not changed: orgMergeRegistry already marks this table
-- 'leave-for-erasure' (the loser's rows die with the loser org). A merge stays
-- within one partner, so the old re-stamp never failed there; it now leaves
-- the moved device's rows with the loser org too, as the registry describes.
--
-- Locks. CREATE OR REPLACE FUNCTION takes no table lock; this file writes no
-- rows.
--
-- Roll. An API instance built before this file has no code that depends on
-- the old list: the app move never wrote this table itself (the database did).
--
-- Tenancy: no table, column, constraint or policy change.
-- CORE_ORG_CASCADE_DELETE_ORDER, orgMergeRegistry ('leave-for-erasure'),
-- CORE_TENANT_EXPORT_POLICY and the device-move coverage list
-- (INTENTIONALLY_NO_ORG_ID) already describe this table as staying with its
-- org.
SELECT set_config('breeze.scope', 'system', true);

CREATE OR REPLACE FUNCTION public.breeze_device_child_orgid_tables()
  RETURNS SETOF text
  LANGUAGE sql
  STABLE
  AS $$
  SELECT t.relname::text
  FROM pg_class t
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'public'
    AND t.relkind = 'r'
    AND t.relname <> 'devices'
    -- ai_agent_runs: agent-run history stays with the SOURCE org on a device
    -- move (owner decision 2026-08-23); its org_id is trigger-immutable.
    -- PAM lifecycle and result evidence is likewise source-frozen, but unlike
    -- agent runs its existence blocks the device move entirely.
    -- invoice_line_devices: billing evidence stays in its INVOICE's org on a
    -- device move. The invoice and its lines do not move, so restamping the
    -- evidence row's org_id here trips invoice_line_devices_line_org_fk /
    -- invoice_line_devices_invoice_org_fk (DEFERRABLE INITIALLY IMMEDIATE) at
    -- the end of the trigger's own statement. moveOrg.ts detaches device_id
    -- instead, and that statement is LOAD-BEARING, not a mirror of this loop
    -- (#3205 W07).
    -- ai_operator_tasks: AI Operator task history stays with the SOURCE org
    -- (#5205 W03, #5208). org_id is immutable and anchors composite
    -- (x, org_id) FKs, so a re-stamp aborts the move as soon as the task has
    -- an operation, an outbox wake, a target, a step, an event, a linked run
    -- or a linked intent. moveOrg.ts and this trigger both detach device_id
    -- and fence the task instead.
    -- ai_operator_task_targets (recipe library E2): same rule one level down.
    -- The target's org_id is its TASK's org_id and anchors
    -- ai_operator_task_targets_task_org_fk, so re-stamping it to the
    -- destination org while the task stays behind aborts the move with 23503.
    -- Section 9 detaches device_id and stamps the reason instead.
    -- fix_outcomes (AI Suggested Fixes W1): attempt history stays with the org
    -- the attempt ran in; (org_id, partner_id) composite FK would 23503 on a
    -- cross-partner move. The outcome sweeper cancels in-flight rows whose
    -- device left the org.
    -- device_ownership_epochs / device_ownership_epoch_closures: ownership
    -- lineage is append-only; an org change appends a new epoch through
    -- breeze_device_ownership_epoch_advance() instead (PAM ownership epochs
    -- #8203, spec §4). pam_ledger_retirements has no org_id; listed for clarity.
    -- elevation_requests (PAM ownership epochs W6-pre, #8746): an ACTUATED
    -- request is PAM-chain evidence frozen at its (org_id, device_epoch);
    -- breeze_pam_chain_epoch_guard() refuses (42501) any restamp of it, so a
    -- move of a device whose earlier epoch holds one aborted here. Un-actuated
    -- requests still follow the device: breeze_restamp_unactuated_elevation_
    -- requests() (its own AFTER UPDATE OF org_id trigger on devices) restamps
    -- exactly those, and the guard re-anchors them into the new epoch.
    -- backup_tree_checkpoints (#11736): (config_id, org_id) names a SOURCE-org
    -- backup config, so a restamp here would 23503 at the end of this
    -- statement. Instead the AFTER UPDATE OF org_id trigger
    -- breeze_device_moved_backup_tree_checkpoints (2027-01-31-120000) deletes the
    -- device's headers once this loop has restamped its snapshots (the snapshot
    -- tenancy reset clears every pointer to them); the app move's delete list
    -- (CORE_DEVICE_ORG_MOVE_DELETE_TABLES) is the fallback. A BEFORE UPDATE
    -- delete (the learned-networks shape) cannot work: the snapshots still point
    -- at the header until their own restamp, and ON DELETE RESTRICT refuses it.
    -- ai_agent_fix_watches (#13033): a watch stays with the org that owns its
    -- intent, its run and its evidence. (intent_id, org_id) names a SOURCE-org
    -- action intent, so a restamp here aborted the move with 23503
    -- (ai_agent_fix_watches_intent_org_fk), and an act-run watch was moved away
    -- from its run. The AFTER UPDATE OF org_id trigger
    -- breeze_device_moved_fix_watches (2027-02-02-135000) ends a live watch
    -- instead.
    -- ai_unattended_exposure (#13040): the unattended-action ledger stays with
    -- the org the action ran in, like its run. Its (org_id, partner_id) key
    -- (ai_unattended_exposure_org_partner_fk, NOT DEFERRABLE) aborted a
    -- cross-partner move with 23503 when this loop set org_id alone, and a
    -- same-partner restamp counted the old org's actions against the new org's
    -- blast cap.
    AND t.relname NOT IN (
      'ai_agent_runs',
      'ai_operator_tasks',
      'ai_operator_task_targets',
      'pam_actuations',
      'pam_actuation_results',
      'invoice_line_devices',
      'offline_transition_effects',
      'fix_outcomes',
      'device_ownership_epochs',
      'device_ownership_epoch_closures',
      'pam_ledger_retirements',
      'elevation_requests',
      'backup_tree_checkpoints',
      'ai_agent_fix_watches',
      'ai_unattended_exposure'
    )
    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = t.oid AND a.attname = 'device_id'
        AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype
    )
    AND EXISTS (
      SELECT 1 FROM pg_attribute a
      WHERE a.attrelid = t.oid AND a.attname = 'org_id'
        AND NOT a.attisdropped AND a.atttypid = 'uuid'::regtype
    );
$$;
