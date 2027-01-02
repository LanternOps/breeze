-- @no-transaction
-- The sweep that offers a stored backup result again reads only the rows that
-- hold one (2027-03-03-100900-backup-jobs-dispatch-claim-and-result.sql). They
-- are few and backup_jobs can be large, so the index is partial.
-- Index only: no data change, no tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): reads and writes go on
-- during the build. An interrupted build leaves an INVALID index that IF NOT
-- EXISTS would accept, so the DO block drops only such a leftover first.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.backup_jobs'::regclass
      AND indexrelid = to_regclass('public.backup_jobs_received_result_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.backup_jobs_received_result_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS backup_jobs_received_result_idx
  ON public.backup_jobs (result_next_try_at)
  WHERE received_result IS NOT NULL;
