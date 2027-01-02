-- @no-transaction
-- Every minute the API looks for elevation changes that a device has not
-- confirmed yet (jobs/pamActuationSweep.ts). Confirmed ones are nearly the
-- whole table, so each index holds only the open rows of one kind. Index only:
-- no data change, no tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): a plain CREATE INDEX
-- blocks every elevation decision for the whole build. An interrupted build
-- leaves an INVALID index that IF NOT EXISTS would accept, so the DO block
-- drops only such a leftover before the build.

DO $$
DECLARE
  leftover text;
BEGIN
  FOR leftover IN
    SELECT i.indexrelid::regclass::text FROM pg_index i
    WHERE i.indrelid = 'public.pam_actuations'::regclass
      AND i.indexrelid IN (
        to_regclass('public.pam_actuations_open_cleanup_idx'),
        to_regclass('public.pam_actuations_pending_dispatch_idx')
      )
      AND NOT i.indisvalid
  LOOP
    SET LOCAL lock_timeout = '5s';
    EXECUTE format('DROP INDEX %s', leftover);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS pam_actuations_open_cleanup_idx
  ON public.pam_actuations (updated_at)
  WHERE desired_state = 'cleanup' AND observed_state <> 'cleaned';

CREATE INDEX CONCURRENTLY IF NOT EXISTS pam_actuations_pending_dispatch_idx
  ON public.pam_actuations (created_at)
  WHERE desired_state = 'active' AND observed_state = 'pending_dispatch';
