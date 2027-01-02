-- @no-transaction
-- The rows of deployment_results that wait for a maintenance window, by the
-- time of their next check (columns: 2027-03-02-135000). The index holds the
-- waiting rows only. Index only: no data change, no tenancy change.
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
      AND indexrelid = to_regclass('public.deployment_results_window_next_check_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.deployment_results_window_next_check_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS deployment_results_window_next_check_idx
  ON public.deployment_results (window_next_check_at)
  WHERE status = 'pending' AND window_next_check_at IS NOT NULL;
