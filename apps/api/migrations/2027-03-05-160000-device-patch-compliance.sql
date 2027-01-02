-- device_patch_compliance (#15191): one row per device with the result of judging
-- its pending patches against its update ring's rules and deadline.
--
-- Written by jobs/patchComplianceWorker.ts. The scan ingest
-- (routes/agents/patches.ts) sets the scan dates and marks the row for a new
-- evaluation. Nothing reads it yet.
--
-- It stores dates and counts, not a state: "overdue" and "no recent data" follow
-- from os_due_at / os_scanned_at (and the third-party pair) and now(), so a
-- deadline that passes shows without a job.
--
-- Derived per-device state, not config, so `org_id NOT NULL` is the DEVICE's org
-- and the partner-wide-first shape does not apply. RLS shape 1.
--
-- `ring_id` is a bare uuid: a derived pointer, recomputed on every evaluation. A
-- foreign key would make each result written take a lock on the ring's row.
--
-- No rows are written here (the worker creates them), so no system-scope election
-- is needed.

CREATE TABLE IF NOT EXISTS device_patch_compliance (
  device_id uuid PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The ring the device was judged against. NULL when it has no usable one.
  ring_id uuid,
  -- Last successful scan of each group. NULL when the group was never scanned.
  os_scanned_at timestamptz,
  third_party_scanned_at timestamptz,
  -- Whether the device's patch policy covers the group.
  os_covered boolean NOT NULL DEFAULT false,
  third_party_covered boolean NOT NULL DEFAULT false,
  -- Pending patches that the ring's rules allow to be installed, and the earliest
  -- date by which one of them is due.
  os_expected integer NOT NULL DEFAULT 0,
  third_party_expected integer NOT NULL DEFAULT 0,
  os_due_at timestamptz,
  third_party_due_at timestamptz,
  -- Pending patches that wait for somebody to approve or decline them.
  os_awaiting integer NOT NULL DEFAULT 0,
  third_party_awaiting integer NOT NULL DEFAULT 0,
  -- {"os": {"held_by_deferral": 2}, "third_party": {}}: the other pending patches,
  -- by the evaluator's reason.
  exceptions jsonb NOT NULL DEFAULT '{"os": {}, "third_party": {}}'::jsonb,
  -- NULL until the device is judged for the first time.
  evaluated_at timestamptz,
  next_evaluation_at timestamptz,
  -- A change waits to be judged since dirty_at. In the future while a worker has
  -- the row, and after a failure. dirty_seq goes up with every change, so a change
  -- that arrives while the device is being judged is not lost.
  dirty_at timestamptz,
  dirty_seq bigint NOT NULL DEFAULT 0,
  CONSTRAINT device_patch_compliance_due_chk CHECK (
    (os_due_at IS NULL) = (os_expected = 0)
    AND (third_party_due_at IS NULL) = (third_party_expected = 0)
  )
);

-- Composite (device_id, org_id) FK: a row can only name a device of the org it
-- claims. ON UPDATE CASCADE restamps org_id when the device moves orgs
-- (DEVICE_ORG_FK_CASCADE_TABLES in routes/devices/core.ts); ON DELETE CASCADE
-- removes the row with the device. DEFERRABLE INITIALLY IMMEDIATE is mandatory
-- for composite FKs on org_id (org merge runs SET CONSTRAINTS ALL DEFERRED).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'device_patch_compliance_device_org_fk'
  ) THEN
    ALTER TABLE device_patch_compliance
      ADD CONSTRAINT device_patch_compliance_device_org_fk
      FOREIGN KEY (device_id, org_id) REFERENCES devices(id, org_id)
      ON UPDATE CASCADE ON DELETE CASCADE
      DEFERRABLE INITIALLY IMMEDIATE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS device_patch_compliance_org_idx
  ON device_patch_compliance (org_id);
CREATE INDEX IF NOT EXISTS device_patch_compliance_ring_idx
  ON device_patch_compliance (ring_id)
  WHERE ring_id IS NOT NULL;
-- The worker's two reasons to judge a row: a change, or its time has come.
CREATE INDEX IF NOT EXISTS device_patch_compliance_dirty_idx
  ON device_patch_compliance (dirty_at)
  WHERE dirty_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS device_patch_compliance_next_idx
  ON device_patch_compliance (next_evaluation_at)
  WHERE dirty_at IS NULL;

-- A device in another organization can have another ring, other approvals and other
-- holds. Every path that changes org_id (the FK above, a merge) ends here.
CREATE OR REPLACE FUNCTION public.breeze_patch_compliance_org_changed()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.dirty_at := now();
  NEW.dirty_seq := OLD.dirty_seq + 1;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS breeze_patch_compliance_org_changed ON device_patch_compliance;
CREATE TRIGGER breeze_patch_compliance_org_changed
  BEFORE UPDATE OF org_id ON device_patch_compliance
  FOR EACH ROW
  WHEN (NEW.org_id IS DISTINCT FROM OLD.org_id)
  EXECUTE FUNCTION public.breeze_patch_compliance_org_changed();

-- RLS shape 1 (direct NOT NULL org_id). breeze_has_org_access already grants
-- system scope, so there is no separate system branch.
ALTER TABLE device_patch_compliance ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_patch_compliance FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_org_isolation_select ON device_patch_compliance;
DROP POLICY IF EXISTS breeze_org_isolation_insert ON device_patch_compliance;
DROP POLICY IF EXISTS breeze_org_isolation_update ON device_patch_compliance;
DROP POLICY IF EXISTS breeze_org_isolation_delete ON device_patch_compliance;

CREATE POLICY breeze_org_isolation_select ON device_patch_compliance
  FOR SELECT USING (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_insert ON device_patch_compliance
  FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_update ON device_patch_compliance
  FOR UPDATE USING (public.breeze_has_org_access(org_id))
  WITH CHECK (public.breeze_has_org_access(org_id));
CREATE POLICY breeze_org_isolation_delete ON device_patch_compliance
  FOR DELETE USING (public.breeze_has_org_access(org_id));

GRANT SELECT, INSERT, UPDATE, DELETE ON device_patch_compliance TO breeze_app;
