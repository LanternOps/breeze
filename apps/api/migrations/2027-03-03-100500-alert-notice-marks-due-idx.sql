-- @no-transaction
-- The pass over alert notices runs every minute and reads only what is due
-- (2027-03-03-100400-alert-notice-marks.sql). Almost every row has no time set,
-- so both indexes are partial and stay small. Index only: no data change, no
-- tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): alerts is large and written
-- all the time. An interrupted build leaves an INVALID index that IF NOT EXISTS
-- would accept, so the DO blocks drop only such a leftover first.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.alerts'::regclass
      AND indexrelid = to_regclass('public.alerts_notices_due_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.alerts_notices_due_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS alerts_notices_due_idx
  ON public.alerts (notices_due_at)
  WHERE notices_due_at IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.alert_notifications'::regclass
      AND indexrelid = to_regclass('public.alert_notifications_due_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.alert_notifications_due_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS alert_notifications_due_idx
  ON public.alert_notifications (due_at)
  WHERE due_at IS NOT NULL;
