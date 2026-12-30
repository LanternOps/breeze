-- @no-transaction
-- Log forwarding reads the events of an organization in the order they were
-- stored (2027-03-03-100600-log-forwarding-cursors.sql). The existing index on
-- (org_id, timestamp) follows the device's clock: an agent that was away sends
-- older events, so that order has no safe position to continue from.
--
-- All events of one upload share org_id and created_at, so the index stores each
-- pair once and stays small beside the text indexes on this table. Index only: no
-- data change, no tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): device_event_logs is large
-- and written all the time. An interrupted build leaves an INVALID index that IF
-- NOT EXISTS would accept, so the DO block drops only such a leftover first.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.device_event_logs'::regclass
      AND indexrelid = to_regclass('public.device_event_logs_org_created_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.device_event_logs_org_created_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS device_event_logs_org_created_idx
  ON public.device_event_logs (org_id, created_at);
