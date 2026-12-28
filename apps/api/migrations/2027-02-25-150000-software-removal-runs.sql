-- Removal runs (#8959 W3a): a technician removes one discovered application
-- from the devices of one organization that have it.
--
--   software_removal_runs         - one run per (organization, title, request)
--   software_removal_run_targets  - one row per device the run considered,
--                                   queued or skipped with its reason
--
-- Tenancy shape 1 (direct org_id) for both, RLS enabled and forced with the
-- four breeze_org_isolation_* policies of the fleet remediation tables
-- (2026-08-16-fleet-hygiene-findings.sql).
--
-- org_id NOT NULL, not org XOR partner: these are operational records of
-- commands sent to one organization's devices, like the fleet remediation
-- runs, not configuration. A removal across organizations writes one run per
-- organization, so erasure and export carry only that customer's history.
--
-- target_device_uuid is a snapshot with no FK and is deliberately not named
-- device_id, so the device org-move trigger never rewrites it: a moved
-- device's history stays with the organization that ran the removal.
--
-- The composite FK (run_id, org_id) -> software_removal_runs(id, org_id) pins
-- a target to its run's organization. It is DEFERRABLE INITIALLY IMMEDIATE
-- because org merge defers constraints and re-points parent and child org_id
-- in separate statements.
--
-- Writes no rows, so it does not elect system scope.

CREATE TABLE IF NOT EXISTS software_removal_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  software_name varchar(500) NOT NULL,
  vendor varchar(200),
  keep_removing boolean NOT NULL DEFAULT false,
  policy_id uuid REFERENCES software_policies(id) ON DELETE SET NULL,
  requested_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  stopped_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  devices_targeted integer NOT NULL DEFAULT 0,
  devices_skipped integer NOT NULL DEFAULT 0,
  devices_removed integer NOT NULL DEFAULT 0,
  devices_failed integer NOT NULL DEFAULT 0,
  devices_cancelled integer NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'running',
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  stopped_at timestamptz
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'software_removal_runs_status_chk') THEN
    ALTER TABLE software_removal_runs
      ADD CONSTRAINT software_removal_runs_status_chk
      CHECK (status IN ('running', 'completed', 'stopped'));
  END IF;
END $$;

-- Backs the composite FK from software_removal_run_targets(run_id, org_id).
CREATE UNIQUE INDEX IF NOT EXISTS software_removal_runs_id_org_uq
  ON software_removal_runs(id, org_id);

-- The row's latest runs for one title (GET /software-inventory/removals).
CREATE INDEX IF NOT EXISTS software_removal_runs_org_title_idx
  ON software_removal_runs(org_id, lower(software_name), lower(coalesce(vendor, '')), created_at DESC);

ALTER TABLE software_removal_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE software_removal_runs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON software_removal_runs;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON software_removal_runs;
DROP POLICY IF EXISTS breeze_org_isolation_update ON software_removal_runs;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON software_removal_runs;

CREATE POLICY breeze_org_isolation_select ON software_removal_runs FOR SELECT USING (
  public.breeze_has_org_access(org_id)
);
CREATE POLICY breeze_org_isolation_insert ON software_removal_runs FOR INSERT WITH CHECK (
  public.breeze_has_org_access(org_id)
);
CREATE POLICY breeze_org_isolation_update ON software_removal_runs FOR UPDATE USING (
  public.breeze_has_org_access(org_id)
) WITH CHECK (
  public.breeze_has_org_access(org_id)
);
CREATE POLICY breeze_org_isolation_delete ON software_removal_runs FOR DELETE USING (
  public.breeze_has_org_access(org_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON software_removal_runs TO breeze_app;

CREATE TABLE IF NOT EXISTS software_removal_run_targets (
  run_id uuid NOT NULL,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_device_uuid uuid NOT NULL,
  hostname_snapshot varchar(255),
  site_id_snapshot uuid,
  versions text[] NOT NULL DEFAULT '{}',
  status varchar(20) NOT NULL,
  skip_reason varchar(80),
  device_command_id uuid,
  result_summary text,
  queued_at timestamptz,
  completed_at timestamptz,
  PRIMARY KEY (run_id, target_device_uuid)
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'software_removal_run_targets_run_org_fk') THEN
    ALTER TABLE software_removal_run_targets
      ADD CONSTRAINT software_removal_run_targets_run_org_fk
      FOREIGN KEY (run_id, org_id) REFERENCES software_removal_runs(id, org_id)
      ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'software_removal_run_targets_status_chk') THEN
    ALTER TABLE software_removal_run_targets
      ADD CONSTRAINT software_removal_run_targets_status_chk
      CHECK (status IN ('skipped', 'queued', 'running', 'uninstalled', 'removed',
                        'still_present', 'failed', 'expired', 'cancelled'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'software_removal_run_targets_skip_reason_chk') THEN
    ALTER TABLE software_removal_run_targets
      ADD CONSTRAINT software_removal_run_targets_skip_reason_chk
      CHECK (skip_reason IS NULL OR skip_reason IN ('outside_sites', 'protected', 'managed', 'approved',
                                                    'installed_by_policy', 'ambiguous', 'already_queued',
                                                    'decommissioned'));
  END IF;

  -- A skip reason exactly when the target was skipped.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'software_removal_run_targets_skip_coherence_chk') THEN
    ALTER TABLE software_removal_run_targets
      ADD CONSTRAINT software_removal_run_targets_skip_coherence_chk
      CHECK ((status = 'skipped') = (skip_reason IS NOT NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS software_removal_run_targets_org_idx
  ON software_removal_run_targets(org_id);
CREATE INDEX IF NOT EXISTS software_removal_run_targets_device_status_idx
  ON software_removal_run_targets(target_device_uuid, status);

ALTER TABLE software_removal_run_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE software_removal_run_targets FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON software_removal_run_targets;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON software_removal_run_targets;
DROP POLICY IF EXISTS breeze_org_isolation_update ON software_removal_run_targets;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON software_removal_run_targets;

CREATE POLICY breeze_org_isolation_select ON software_removal_run_targets FOR SELECT USING (
  public.breeze_has_org_access(org_id)
);
CREATE POLICY breeze_org_isolation_insert ON software_removal_run_targets FOR INSERT WITH CHECK (
  public.breeze_has_org_access(org_id)
);
CREATE POLICY breeze_org_isolation_update ON software_removal_run_targets FOR UPDATE USING (
  public.breeze_has_org_access(org_id)
) WITH CHECK (
  public.breeze_has_org_access(org_id)
);
CREATE POLICY breeze_org_isolation_delete ON software_removal_run_targets FOR DELETE USING (
  public.breeze_has_org_access(org_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON software_removal_run_targets TO breeze_app;
