-- @no-transaction
-- #13550: an interrupted concurrent build can leave an unusable FK target.
-- Only recovery takes ACCESS EXCLUSIVE. Bound that wait and leave valid
-- indexes (including one already referenced by a seed series) alone.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'public.backup_snapshots'::regclass
      AND indexrelid = to_regclass('public.backup_snapshots_id_org_uq')
      AND NOT indisvalid
  ) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX public.backup_snapshots_id_org_uq;
  END IF;
END $$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS backup_snapshots_id_org_uq
  ON public.backup_snapshots (id, org_id);
