-- @no-transaction
-- The regular pass reads only deliveries that are still owed
-- (2027-03-03-100200-event-delivery-retries.sql). The table can be large while
-- the shadow mode mirrors every event, and rows with a delivery owed are few,
-- so the index is partial. Each subscriber has its own lane, so it comes first.
-- Index only: no data change, no tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): reads and writes go on
-- during the build. An interrupted build leaves an INVALID index that IF NOT
-- EXISTS would accept, so the DO block drops only such a leftover first.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.event_delivery_receipts'::regclass
      AND indexrelid = to_regclass('public.event_delivery_receipts_due_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.event_delivery_receipts_due_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS event_delivery_receipts_due_idx
  ON public.event_delivery_receipts (subscriber_id, next_attempt_at)
  WHERE next_attempt_at IS NOT NULL;
