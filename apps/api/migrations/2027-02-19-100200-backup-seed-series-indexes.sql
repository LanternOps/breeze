-- @no-transaction
-- #13550: recover each interrupted build independently, preserving valid indexes.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.backup_jobs'::regclass
      AND indexrelid = to_regclass('public.backup_jobs_seed_series_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.backup_jobs_seed_series_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS backup_jobs_seed_series_idx
  ON public.backup_jobs (seed_series_id) WHERE seed_series_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.backup_snapshots'::regclass
      AND indexrelid = to_regclass('public.backup_snapshots_seed_series_idx')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.backup_snapshots_seed_series_idx;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS backup_snapshots_seed_series_idx
  ON public.backup_snapshots (seed_series_id) WHERE seed_series_id IS NOT NULL;
