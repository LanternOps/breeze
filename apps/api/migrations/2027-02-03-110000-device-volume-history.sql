-- Per-volume disk history (disk space over time W01, feature #13090).
-- Spec: docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md
-- (sections 6.1, 6.2 and 6.4).
--
--   device_volumes             one row per device and volume: a durable identity
--                              that outlives the volume's device_disks row.
--   device_volume_usage_daily  one row per volume per UTC day, insert-only.
--
-- Device state, not config, so `org_id NOT NULL` is the DEVICE's org and the
-- partner-wide-first shape does not apply. RLS shape 1 (direct org_id) on both.
-- No json/jsonb/bytea column: every column classifies `included` in
-- CORE_TENANT_EXPORT_POLICY.
--
-- Not partitioned (spec 6.4): one table whose oldest day is deleted and whose
-- newest day is inserted reuses its own freed space. Monthly partitions would need
-- DDL that breeze_app cannot run (definer functions, pre-creation, monitoring) to
-- save a small daily delete. Revisit if rows ever become sub-daily.
--
-- This file writes no rows, so no system-scope election is needed.

CREATE TABLE IF NOT EXISTS device_volumes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id uuid NOT NULL,
  -- normalizeScanPath(osType, mountPoint), the key filesystem analysis uses.
  volume_key varchar(255) NOT NULL,
  -- As last reported, for display.
  mount_point varchar(255) NOT NULL,
  fs_type varchar(50),
  backing_device varchar(255),
  is_os_volume boolean,
  -- UTC days.
  first_recorded_on date NOT NULL,
  last_recorded_on date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS device_volume_usage_daily (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id uuid NOT NULL,
  volume_id uuid NOT NULL,
  -- UTC day the API received the report.
  sample_day date NOT NULL,
  observed_at timestamptz NOT NULL,
  total_bytes bigint NOT NULL,
  used_bytes bigint NOT NULL,
  free_bytes bigint NOT NULL,
  -- One row per volume per day: what makes the recording insert safe to retry.
  CONSTRAINT device_volume_usage_daily_pkey PRIMARY KEY (volume_id, sample_day)
);

-- Composite (device_id, org_id) FKs: a row can only name a device of the org it
-- claims. ON UPDATE CASCADE restamps org_id when the device moves orgs
-- (DEVICE_ORG_FK_CASCADE_TABLES in routes/devices/core.ts); ON DELETE CASCADE
-- removes the rows with the device. DEFERRABLE INITIALLY IMMEDIATE is mandatory
-- for composite FKs on org_id (org merge runs SET CONSTRAINTS ALL DEFERRED).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'device_volumes_device_org_fk'
  ) THEN
    ALTER TABLE device_volumes
      ADD CONSTRAINT device_volumes_device_org_fk
      FOREIGN KEY (device_id, org_id) REFERENCES devices(id, org_id)
      ON UPDATE CASCADE ON DELETE CASCADE
      DEFERRABLE INITIALLY IMMEDIATE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'device_volume_usage_daily_device_org_fk'
  ) THEN
    ALTER TABLE device_volume_usage_daily
      ADD CONSTRAINT device_volume_usage_daily_device_org_fk
      FOREIGN KEY (device_id, org_id) REFERENCES devices(id, org_id)
      ON UPDATE CASCADE ON DELETE CASCADE
      DEFERRABLE INITIALLY IMMEDIATE;
  END IF;
END $$;

-- The target of the history row's volume key below.
CREATE UNIQUE INDEX IF NOT EXISTS device_volumes_id_device_uq
  ON device_volumes (id, device_id);

-- A history row names its volume through (volume_id, device_id): the volume must
-- belong to the row's own device. Foreign-key checks ignore RLS, so a key on
-- volume_id alone would let a row point at another device's (or org's) volume.
-- With the device key above on both tables, and devices.id globally unique, the
-- row and its volume also agree on the org. org_id is deliberately not part of
-- this key, so a device org move involves no second key on history: the device
-- key's ON UPDATE CASCADE is the only key that restamps it, and a move changes
-- neither id nor device_id, so this key's ON UPDATE NO ACTION has nothing to
-- check. A volume's history goes with its catalog row.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'device_volume_usage_daily_volume_device_fk'
  ) THEN
    ALTER TABLE device_volume_usage_daily
      ADD CONSTRAINT device_volume_usage_daily_volume_device_fk
      FOREIGN KEY (volume_id, device_id) REFERENCES device_volumes (id, device_id)
      ON UPDATE NO ACTION ON DELETE CASCADE
      DEFERRABLE INITIALLY IMMEDIATE;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS device_volumes_device_key_uq
  ON device_volumes (device_id, volume_key);
CREATE INDEX IF NOT EXISTS device_volumes_org_idx
  ON device_volumes (org_id);
-- For the retention job (spec 6.4), which deletes by day.
CREATE INDEX IF NOT EXISTS device_volume_usage_daily_sample_day_idx
  ON device_volume_usage_daily (sample_day);
-- The device key's cascades (device delete, device org move restamp) and the
-- explicit per-device deletes look rows up by device_id.
CREATE INDEX IF NOT EXISTS device_volume_usage_daily_device_idx
  ON device_volume_usage_daily (device_id);
-- Org erasure, org merge and the organizations cascade look rows up by org_id.
CREATE INDEX IF NOT EXISTS device_volume_usage_daily_org_idx
  ON device_volume_usage_daily (org_id);

-- RLS shape 1 (direct NOT NULL org_id). breeze_has_org_access already grants
-- system scope, so there is no separate system branch.
ALTER TABLE device_volumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_volumes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON device_volumes;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON device_volumes;
DROP POLICY IF EXISTS breeze_org_isolation_update ON device_volumes;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON device_volumes;

CREATE POLICY breeze_org_isolation_select ON device_volumes
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON device_volumes
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON device_volumes
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON device_volumes
  FOR DELETE USING (public.breeze_has_org_access(org_id));

ALTER TABLE device_volume_usage_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_volume_usage_daily FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON device_volume_usage_daily;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON device_volume_usage_daily;
DROP POLICY IF EXISTS breeze_org_isolation_update ON device_volume_usage_daily;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON device_volume_usage_daily;

CREATE POLICY breeze_org_isolation_select ON device_volume_usage_daily
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON device_volume_usage_daily
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON device_volume_usage_daily
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON device_volume_usage_daily
  FOR DELETE USING (public.breeze_has_org_access(org_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON device_volumes TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON device_volume_usage_daily TO breeze_app;
