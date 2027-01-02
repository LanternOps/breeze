-- Third-party patch outcomes (#14129, wave W2a #14131). Plan contract C5; spec §7.1 and §7.4.
--
--   patch_install_outcomes  append-only: one row per device x package x attempt (kind install,
--                           restore, repair or verify), recording what the machine showed after.
--   device_broken_installs  current state: at most one OPEN record per device and package, opened
--                           by a `missing` install outcome.
--
-- Device state, not config, so `org_id NOT NULL` is the DEVICE's org and the partner-wide-first
-- shape does not apply. RLS shape 1 (direct org_id) on both. No json/jsonb/bytea column and no
-- free text from the device: package ids, versions and winget codes are pattern-checked here as
-- well as by the shared validators (packages/shared/src/validators/patchOutcome.ts); agent_version,
-- os_build and arch are copied from the devices row and only length-bounded. The
-- vocabulary CHECKs match packages/shared/src/types/patchOutcome.ts (pinned by
-- src/db/schema/patchOutcomes.registry.test.ts). `source` is the provider (`winget`), never
-- `patches.source` (`third_party`).
--
-- Device org move:
--   * patch_install_outcomes is history and stays with the source org, like fix_outcomes. It has
--     no FK to devices (a composite (device_id, org_id) key would refuse the move); the device
--     cascade list removes it when the device is deleted. It is added to the exclusion list of
--     breeze_device_child_orgid_tables() below so the devices-UPDATE trigger never restamps it.
--   * device_broken_installs is deleted: its (opened_outcome_id, org_id) key names a source-org
--     outcome, so a restamp is unrepresentable. The BEFORE UPDATE OF org_id trigger
--     breeze_patch_broken_installs_device_moved deletes the rows before the restamp loop runs
--     (the learned-networks shape), and CORE_DEVICE_ORG_MOVE_DELETE_TABLES is the app-level
--     fallback. During an org merge the trigger stands down and the merge repoints both tables.
--
-- The same file recreates alert_rules_builtin_anchor_uidx with the new built-in alert source
-- 'patch-outcome' (BUILT_IN_ALERT_RULE_SOURCES in services/builtInAlertRules.ts must agree;
-- builtInAlertRuleUniqueness.integration.test.ts checks it). No rule with that source exists yet,
-- so there are no duplicates to collapse, and alert_rules is small enough for a plain CREATE INDEX.
--
-- This file writes no rows; the scope election keeps it safe to replay raw.

SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. patch_install_outcomes
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS patch_install_outcomes (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                  uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- No FK: history outlives a device move (see the header).
  device_id               uuid NOT NULL,
  kind                    text NOT NULL,
  -- The install this row describes.
  command_id              uuid NOT NULL,
  -- The command whose result carried the row. Differs from command_id only for an install
  -- settled by verify_packages after an agent restart (plan P5).
  reported_by_command_id  uuid NOT NULL,
  -- No FKs on the job or the patch: both can be pruned while the history must stay.
  patch_job_id            uuid,
  patch_id                uuid,
  source                  text NOT NULL,
  package_id              text NOT NULL,
  from_version            text,
  expected_version        text,
  acted_version           text,
  to_version              text,
  outcome                 text NOT NULL,
  -- The result named a package the server's command named. Only bound rows are counted.
  bound                   boolean NOT NULL,
  failure_class           text,
  winget_code             text,
  installer_exit_code     integer,
  timed_out               boolean NOT NULL DEFAULT false,
  interrupted             boolean NOT NULL DEFAULT false,
  -- The entry's rebootRequired.
  reboot_pending          boolean NOT NULL DEFAULT false,
  agent_version           text,
  os_build                text,
  arch                    text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- Target of device_broken_installs_outcome_org_fk.
  CONSTRAINT patch_install_outcomes_id_org_uq UNIQUE (id, org_id),
  -- One row per package and kind in one result: what makes ingestion safe to retry.
  CONSTRAINT patch_install_outcomes_report_uq UNIQUE (reported_by_command_id, source, package_id, kind),
  CONSTRAINT patch_install_outcomes_kind_chk CHECK (kind IN ('install', 'restore', 'repair', 'verify')),
  CONSTRAINT patch_install_outcomes_outcome_chk
    CHECK (outcome IN ('updated', 'unchanged', 'missing', 'other', 'unverified')),
  CONSTRAINT patch_install_outcomes_source_chk CHECK (source IN ('winget')),
  CONSTRAINT patch_install_outcomes_failure_class_chk CHECK (failure_class IS NULL OR failure_class IN (
    'installer_failed', 'hash_mismatch', 'download_failed', 'no_applicable_installer', 'disk_full',
    'network', 'app_in_use', 'pending_reboot', 'blocked_by_policy', 'timed_out', 'unknown')),
  CONSTRAINT patch_install_outcomes_package_id_chk
    CHECK (package_id ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$'),
  CONSTRAINT patch_install_outcomes_versions_chk CHECK (
    (from_version IS NULL OR from_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$')
    AND (expected_version IS NULL OR expected_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$')
    AND (acted_version IS NULL OR acted_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$')
    AND (to_version IS NULL OR to_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$')),
  CONSTRAINT patch_install_outcomes_winget_code_chk CHECK (winget_code IS NULL OR winget_code ~ '^0x[0-9A-F]{8}$'),
  -- Copied from the device row, not from the result; bounded all the same.
  CONSTRAINT patch_install_outcomes_device_facts_chk CHECK (
    (agent_version IS NULL OR char_length(agent_version) <= 64)
    AND (os_build IS NULL OR char_length(os_build) <= 64)
    AND (arch IS NULL OR char_length(arch) <= 32))
);

-- Counting by package and version (holds, advisories); also serves org erasure and merge.
CREATE INDEX IF NOT EXISTS patch_install_outcomes_org_package_idx
  ON patch_install_outcomes (org_id, source, package_id, acted_version, created_at);
-- A device's history of one package; also serves the device cascade delete.
CREATE INDEX IF NOT EXISTS patch_install_outcomes_device_package_idx
  ON patch_install_outcomes (device_id, source, package_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. device_broken_installs
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS device_broken_installs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id             uuid NOT NULL,
  source                text NOT NULL,
  package_id            text NOT NULL,
  status                text NOT NULL DEFAULT 'open',
  from_version          text,
  failed_version        text,
  opened_outcome_id     uuid NOT NULL,
  restore_result        text,
  alert_id              uuid REFERENCES alerts(id) ON DELETE SET NULL,
  -- A maintenance window suppressing alerts defers the alert to this time (never drops it).
  alert_deferred_until  timestamptz,
  last_verified_at      timestamptz,
  next_verify_at        timestamptz,
  opened_at             timestamptz NOT NULL DEFAULT now(),
  closed_at             timestamptz,
  closed_by             uuid REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT device_broken_installs_status_chk
    CHECK (status IN ('open', 'restored', 'recovered', 'dismissed')),
  CONSTRAINT device_broken_installs_restore_result_chk
    CHECK (restore_result IS NULL OR restore_result IN ('restored', 'failed', 'not_attempted')),
  CONSTRAINT device_broken_installs_source_chk CHECK (source IN ('winget')),
  CONSTRAINT device_broken_installs_package_id_chk
    CHECK (package_id ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$'),
  CONSTRAINT device_broken_installs_versions_chk CHECK (
    (from_version IS NULL OR from_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$')
    AND (failed_version IS NULL OR failed_version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$')),
  -- Open exactly when not closed.
  CONSTRAINT device_broken_installs_closed_shape_chk CHECK ((status = 'open') = (closed_at IS NULL)),
  -- The record and its opening outcome are in one org. NO ACTION on delete: an outcome that
  -- opened a record is not deleted while the record exists (retention must skip it).
  -- DEFERRABLE INITIALLY IMMEDIATE: org merge repoints both tables under SET CONSTRAINTS ALL DEFERRED.
  CONSTRAINT device_broken_installs_outcome_org_fk
    FOREIGN KEY (opened_outcome_id, org_id) REFERENCES patch_install_outcomes (id, org_id)
    DEFERRABLE INITIALLY IMMEDIATE,
  -- A record names a device of its own org; deleted with the device. INITIALLY IMMEDIATE is safe
  -- on a device move because the BEFORE trigger below deletes the rows before the devices row
  -- changes (the learned_network_devices shape); no AFTER trigger moves or deletes them.
  CONSTRAINT device_broken_installs_device_org_fk
    FOREIGN KEY (device_id, org_id) REFERENCES devices (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);

-- At most one open record per device and package (spec §7.4). winget package ids are
-- case-insensitive, so the key is too (providerKeyString lower-cases the same way). Leads with
-- device_id, so it also serves the device key's cascade and the device-move delete.
CREATE UNIQUE INDEX IF NOT EXISTS device_broken_installs_open_uq
  ON device_broken_installs (device_id, source, lower(package_id)) WHERE status = 'open';
-- Org erasure, org merge and the per-org lists.
CREATE INDEX IF NOT EXISTS device_broken_installs_org_status_idx
  ON device_broken_installs (org_id, status);
-- The device FK's cascade and a device's closed records.
CREATE INDEX IF NOT EXISTS device_broken_installs_device_idx
  ON device_broken_installs (device_id);
-- The outcome key's NO ACTION check when an outcome is deleted.
CREATE INDEX IF NOT EXISTS device_broken_installs_opened_outcome_idx
  ON device_broken_installs (opened_outcome_id);
-- ON DELETE SET NULL scans.
CREATE INDEX IF NOT EXISTS device_broken_installs_alert_idx
  ON device_broken_installs (alert_id) WHERE alert_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_broken_installs_closed_by_idx
  ON device_broken_installs (closed_by) WHERE closed_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. RLS shape 1 (direct NOT NULL org_id). breeze_has_org_access already grants system scope.
-- ---------------------------------------------------------------------------
ALTER TABLE patch_install_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE patch_install_outcomes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON patch_install_outcomes;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON patch_install_outcomes;
DROP POLICY IF EXISTS breeze_org_isolation_update ON patch_install_outcomes;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON patch_install_outcomes;

CREATE POLICY breeze_org_isolation_select ON patch_install_outcomes
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON patch_install_outcomes
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON patch_install_outcomes
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON patch_install_outcomes
  FOR DELETE USING (public.breeze_has_org_access(org_id));

ALTER TABLE device_broken_installs ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_broken_installs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON device_broken_installs;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON device_broken_installs;
DROP POLICY IF EXISTS breeze_org_isolation_update ON device_broken_installs;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON device_broken_installs;

CREATE POLICY breeze_org_isolation_select ON device_broken_installs
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON device_broken_installs
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON device_broken_installs
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON device_broken_installs
  FOR DELETE USING (public.breeze_has_org_access(org_id));

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON patch_install_outcomes TO breeze_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON device_broken_installs TO breeze_app;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Device org move
-- ---------------------------------------------------------------------------
-- Deletes the moving device's broken-install records before the devices row changes, so neither
-- the restamp loop nor the device key ever sees a record that names a source-org outcome. Stands
-- down while the source org is 'merging': the merge repoints both tables under deferred constraints.
CREATE OR REPLACE FUNCTION public.breeze_patch_broken_installs_device_moved()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  _prev_scope text := current_setting('breeze.scope', true);
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o WHERE o.id = OLD.org_id AND o.status::text = 'merging'
  ) THEN
    DELETE FROM public.device_broken_installs WHERE device_id = OLD.id;
  END IF;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS breeze_patch_broken_installs_device_moved ON public.devices;
CREATE TRIGGER breeze_patch_broken_installs_device_moved
  BEFORE UPDATE OF org_id ON public.devices FOR EACH ROW
  WHEN (NEW.org_id IS DISTINCT FROM OLD.org_id)
  EXECUTE FUNCTION public.breeze_patch_broken_installs_device_moved();

-- Trigger-only body; nobody calls it directly.
REVOKE ALL ON FUNCTION public.breeze_patch_broken_installs_device_moved() FROM PUBLIC;

-- Preserve the discovery function from 2027-02-19-100000-backup-seed-series.sql, excluding one
-- more table: patch_install_outcomes stays with the source org on a device move.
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
    -- patch_install_outcomes (#14129): install-outcome history stays with the
    -- org the install ran in, like fix_outcomes. It has no device key; the
    -- device's broken-install records (which name these rows through
    -- (opened_outcome_id, org_id)) are deleted by the BEFORE UPDATE OF org_id
    -- trigger breeze_patch_broken_installs_device_moved instead.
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
      'backup_seed_series',
      'backup_tree_checkpoints',
      'ai_agent_fix_watches',
      'ai_unattended_exposure',
      'patch_install_outcomes'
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

-- ---------------------------------------------------------------------------
-- 5. Built-in alert rule identity: add 'patch-outcome' ("App missing after update").
-- Same predicate as 2027-01-22-210100-builtin-alert-rule-management-posture.sql.
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS alert_rules_builtin_anchor_uidx;

CREATE UNIQUE INDEX IF NOT EXISTS alert_rules_builtin_anchor_uidx
  ON alert_rules (org_id, name)
  WHERE org_id IS NOT NULL
    AND retired_at IS NULL
    AND managed_by_monitor_id IS NULL
    AND (override_settings->>'source') IN (
      'patch-job-finalizer',
      'maintenance-reboot-sweep',
      'policy-evaluation',
      'config-policy-compliance',
      'oem-updates',
      'management-posture',
      'patch-outcome'
    );
