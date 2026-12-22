-- @no-transaction
-- #13202 (#14163 review): age-scan index for the BitLocker restart event
-- receipts target of the observation retention job
-- (jobs/observationRetention.ts). Index only: no data change, no tenancy
-- change.
--
-- The job selects rows by `received_at < cutoff` alone. The existing indexes
-- lead with device_id or org_id, so without this the batch SELECT walks the
-- heap on every hourly run.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane), like
-- 2027-01-25-110000-observation-retention-indexes.sql: the table is written on
-- the heartbeat, and a plain CREATE INDEX takes a SHARE lock that blocks every
-- insert for the whole build. IF NOT EXISTS keeps re-application a no-op. An
-- interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS
-- would silently accept, so the DO block fails loudly in that state.
-- Recovery: DROP INDEX CONCURRENTLY public.<name>, then let autoMigrate re-run
-- this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS restart_bitlocker_event_receipts_received_at_idx
  ON public.restart_bitlocker_event_receipts (received_at);

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(c.relname, ', ')
    INTO bad
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relnamespace = 'public'::regnamespace
     AND c.relname = 'restart_bitlocker_event_receipts_received_at_idx'
     AND NOT i.indisvalid;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'restart BitLocker receipt retention index build left an INVALID index: % — DROP INDEX CONCURRENTLY it and re-apply this migration', bad;
  END IF;
END $$;
