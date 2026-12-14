-- #13550: operational state for one device in one org. No backfill.
-- LOCKS: add columns and validate checks and FKs on jobs and snapshots
-- under ACCESS EXCLUSIVE first. Build sparse pointer indexes while those
-- locks are held. Only after the scans do we lock the small SLA tables,
-- FK parents and finally devices (ACCESS EXCLUSIVE for a nullable column).
-- Timeout bounds each wait, not the duration of a scan.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.backup_jobs
  ADD COLUMN IF NOT EXISTS seed_series_id uuid,
  ADD COLUMN IF NOT EXISTS seed_ordinal integer,
  ADD COLUMN IF NOT EXISTS seed_slice_kind text
    CONSTRAINT backup_jobs_seed_slice_kind_chk CHECK (seed_slice_kind IN ('seed', 'reconcile')),
  ADD COLUMN IF NOT EXISTS seed_base_epoch integer,
  ADD COLUMN IF NOT EXISTS seed_result jsonb;

ALTER TABLE public.backup_snapshots
  ADD COLUMN IF NOT EXISTS seed_series_id uuid,
  ADD COLUMN IF NOT EXISTS seed_ordinal integer,
  ADD COLUMN IF NOT EXISTS coverage_kind text
    CONSTRAINT backup_snapshots_coverage_kind_chk CHECK (coverage_kind IN ('seed_checkpoint', 'selection_complete')),
  ADD COLUMN IF NOT EXISTS capture_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS capture_ended_at timestamptz,
  ADD COLUMN IF NOT EXISTS cutoff_at timestamptz,
  ADD COLUMN IF NOT EXISTS seed_promoted_at timestamptz,
  ADD COLUMN IF NOT EXISTS seed_dropped_at timestamptz;

CREATE TABLE IF NOT EXISTS public.backup_seed_series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  device_id uuid NOT NULL,
  config_id uuid NOT NULL,
  feature_link_id uuid,
  backup_mode public.backup_mode_enum,
  storage_identity text NOT NULL,
  layout_fingerprint text NOT NULL,
  filter_fingerprint text NOT NULL,
  phase text NOT NULL CONSTRAINT backup_seed_series_phase_chk
    CHECK (phase IN ('inventorying', 'seeding', 'reconciling', 'protected', 'superseded')),
  hold text CONSTRAINT backup_seed_series_hold_chk
    CHECK (hold IN ('paused', 'waiting_for_window', 'stalled', 'helper_downgraded', 'unsupported_destination')),
  hold_reason text,
  epoch integer NOT NULL DEFAULT 0,
  base_snapshot_db_id uuid,
  pending_snapshot_db_id uuid,
  next_ordinal integer NOT NULL DEFAULT 1,
  consecutive_failures integer NOT NULL DEFAULT 0,
  reconcile_attempts integer NOT NULL DEFAULT 0,
  reconcile_remaining_bytes bigint,
  window_seconds_since_advance integer NOT NULL DEFAULT 0,
  files_inventoried bigint,
  bytes_inventoried bigint,
  files_covered bigint,
  bytes_covered bigint,
  outstanding_files bigint,
  unknown_subtrees bigint,
  live_roots bigint,
  inventory_complete boolean NOT NULL DEFAULT false,
  restarted_from_bytes bigint,
  close_reason text,
  last_advance_at timestamptz,
  next_eligible_at timestamptz,
  pending_since timestamptz,
  stalled_since timestamptz,
  opened_at timestamptz NOT NULL DEFAULT now(),
  protected_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT backup_seed_series_id_org_uq UNIQUE (id, org_id),
  CONSTRAINT backup_seed_series_base_snapshot_org_fk
    FOREIGN KEY (base_snapshot_db_id, org_id) REFERENCES public.backup_snapshots (id, org_id)
    ON DELETE SET NULL (base_snapshot_db_id) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT backup_seed_series_pending_snapshot_org_fk
    FOREIGN KEY (pending_snapshot_db_id, org_id) REFERENCES public.backup_snapshots (id, org_id)
    ON DELETE SET NULL (pending_snapshot_db_id) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE UNIQUE INDEX IF NOT EXISTS backup_seed_series_open_uq
  ON public.backup_seed_series (org_id, device_id, config_id, feature_link_id, backup_mode)
  NULLS NOT DISTINCT WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS backup_seed_series_device_idx ON public.backup_seed_series (device_id);
CREATE INDEX IF NOT EXISTS backup_seed_series_config_idx ON public.backup_seed_series (config_id);
CREATE INDEX IF NOT EXISTS backup_seed_series_feature_link_idx ON public.backup_seed_series (feature_link_id);
CREATE INDEX IF NOT EXISTS backup_seed_series_base_idx ON public.backup_seed_series (base_snapshot_db_id);
CREATE INDEX IF NOT EXISTS backup_seed_series_pending_idx ON public.backup_seed_series (pending_snapshot_db_id);
CREATE INDEX IF NOT EXISTS backup_jobs_seed_series_idx ON public.backup_jobs (seed_series_id)
  WHERE seed_series_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS backup_snapshots_seed_series_idx ON public.backup_snapshots (seed_series_id)
  WHERE seed_series_id IS NOT NULL;

DO $$ BEGIN
  ALTER TABLE public.backup_jobs ADD CONSTRAINT backup_jobs_seed_series_org_fk
    FOREIGN KEY (seed_series_id, org_id) REFERENCES public.backup_seed_series (id, org_id)
    ON DELETE SET NULL (seed_series_id) DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.backup_snapshots ADD CONSTRAINT backup_snapshots_seed_series_org_fk
    FOREIGN KEY (seed_series_id, org_id) REFERENCES public.backup_seed_series (id, org_id)
    ON DELETE SET NULL (seed_series_id) DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.backup_seed_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.backup_seed_series FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS breeze_org_isolation_select ON public.backup_seed_series;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON public.backup_seed_series;
DROP POLICY IF EXISTS breeze_org_isolation_update ON public.backup_seed_series;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON public.backup_seed_series;
CREATE POLICY breeze_org_isolation_select ON public.backup_seed_series
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON public.backup_seed_series
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON public.backup_seed_series
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON public.backup_seed_series
  FOR DELETE USING (public.breeze_has_org_access(org_id));

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.backup_seed_series TO breeze_app;
  END IF;
END $$;

-- Preserve the discovery function from 2027-02-05-110000, excluding only
-- one more table. Its config stays in the source org during a device move.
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
      'backup_seed_series',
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

-- Delete before breeze_cascade_device_org_id restamps jobs and snapshots.
-- Both directions of the pointer cycle must be gone by then. Org merge
-- instead repoints the entire graph under SET CONSTRAINTS ALL DEFERRED.
CREATE OR REPLACE FUNCTION public.breeze_backup_seed_series_device_moved()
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
    SELECT 1 FROM public.organizations WHERE id = OLD.org_id AND status::text = 'merging'
  ) THEN
    DELETE FROM public.backup_seed_series WHERE device_id = OLD.id AND org_id = OLD.org_id;
  END IF;
  PERFORM set_config('breeze.scope', COALESCE(_prev_scope, ''), true);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.breeze_backup_seed_series_device_moved() FROM PUBLIC;

ALTER TABLE public.backup_sla_configs
  ADD COLUMN IF NOT EXISTS seed_overdue_grace_days integer NOT NULL DEFAULT 30
    CONSTRAINT backup_sla_configs_seed_grace_chk CHECK (seed_overdue_grace_days BETWEEN 1 AND 365);
ALTER TABLE public.backup_sla_events
  ADD COLUMN IF NOT EXISTS notification_held boolean NOT NULL DEFAULT false;

DO $$ BEGIN
  ALTER TABLE public.backup_seed_series ADD CONSTRAINT backup_seed_series_feature_link_fk
    FOREIGN KEY (feature_link_id) REFERENCES public.config_policy_feature_links (id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.backup_seed_series ADD CONSTRAINT backup_seed_series_config_org_fk
    FOREIGN KEY (config_id, org_id) REFERENCES public.backup_configs (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE public.backup_seed_series ADD CONSTRAINT backup_seed_series_org_id_fkey
    FOREIGN KEY (org_id) REFERENCES public.organizations (id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS backup_seed_protocol_version integer;

-- The FK's RI trigger runs before our AFTER trigger can delete the series.
DO $$ BEGIN
  ALTER TABLE public.backup_seed_series ADD CONSTRAINT backup_seed_series_device_org_fk
    FOREIGN KEY (device_id, org_id) REFERENCES public.devices (id, org_id)
    ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.devices'::regclass
      AND tgname = 'breeze_backup_seed_series_device_moved' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER breeze_backup_seed_series_device_moved
      AFTER UPDATE OF org_id ON public.devices FOR EACH ROW
      WHEN (NEW.org_id IS DISTINCT FROM OLD.org_id)
      EXECUTE FUNCTION public.breeze_backup_seed_series_device_moved();
  END IF;
END $$;
