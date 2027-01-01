-- @no-transaction
-- The open rows of deployments that install in each device's own maintenance
-- window, by id: what the sweep of the stale command reaper reads every two
-- minutes, in the order it reads them. Without it, and with many devices
-- waiting, that read goes through the whole table. Index only: no data change,
-- no tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): a plain CREATE INDEX
-- blocks every write to deployment_results for the whole build. An interrupted
-- build leaves an INVALID index that IF NOT EXISTS would accept, so the DO
-- block drops only such a leftover before the build.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.deployment_results'::regclass
      AND indexrelid = to_regclass('public.deployment_results_open_window_rows_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.deployment_results_open_window_rows_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS deployment_results_open_window_rows_idx
  ON public.deployment_results (id)
  WHERE status = 'pending' AND window_wait_until IS NOT NULL;
