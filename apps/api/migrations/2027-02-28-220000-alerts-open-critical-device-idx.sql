-- @no-transaction
-- The Critical filter of the device list finds the devices whose Attention
-- column shows a critical alert: one that is active or acknowledged.
-- idx_alerts_active_critical holds the active ones only, so the filter read
-- every alert a device ever had and ran into the list's statement budget on
-- large fleets. Index only: no data change, no tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): alerts is large and
-- written all the time, and a plain CREATE INDEX blocks every write for the
-- whole build. An interrupted build leaves an INVALID index that IF NOT EXISTS
-- would accept, so the DO block drops only such a leftover before the build.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.alerts'::regclass
      AND indexrelid = to_regclass('public.idx_alerts_open_critical')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.idx_alerts_open_critical;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_alerts_open_critical
  ON public.alerts (device_id)
  WHERE status IN ('active', 'acknowledged') AND severity = 'critical';
