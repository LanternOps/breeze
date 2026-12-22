-- @no-transaction
-- #14633: backup health, coverage, the portal pages and the job list leave out
-- parts of a later backup. They look up two small sets for that, whichever
-- organization is read: final parts that wait for their check, and the first
-- part of each later series. Without an index of exactly that set, the
-- planner reads every stored part of every organization. Index only: no data
-- change, no tenancy change.
--
-- Partial, so ordinary backups add no entry. A job enters the second index
-- once, when the first part of a later series is saved.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): backup_jobs is large and
-- written all the time, and a plain CREATE INDEX blocks every write for the
-- whole build. An interrupted build leaves an INVALID index that IF NOT EXISTS
-- would accept, so each DO block drops only such a leftover before the build.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.backup_snapshots'::regclass
      AND indexrelid = to_regclass('public.backup_snapshots_waiting_part_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.backup_snapshots_waiting_part_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS backup_snapshots_waiting_part_idx
  ON public.backup_snapshots (seed_series_id)
  WHERE coverage_kind = 'selection_complete' AND seed_promoted_at IS NULL AND seed_series_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.backup_jobs'::regclass
      AND indexrelid = to_regclass('public.backup_jobs_later_series_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.backup_jobs_later_series_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS backup_jobs_later_series_idx
  ON public.backup_jobs (seed_series_id)
  WHERE status = 'checkpointed' AND seed_ordinal = 1 AND base_snapshot_id IS NOT NULL AND seed_series_id IS NOT NULL;
