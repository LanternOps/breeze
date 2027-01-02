-- @no-transaction
-- Every minute the API looks for automation runs that no job will finish
-- (jobs/automationRunSweep.ts) and for remediation runs of a policy that no job
-- executes (jobs/policyRemediationRunSweep.ts). Nearly every row of the table has
-- ended, so the index holds only the running ones. Index only: no data change, no
-- tenancy change.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): a plain CREATE INDEX
-- blocks every write to the table for the whole build. An interrupted build
-- leaves an INVALID index that IF NOT EXISTS would accept, so the DO block
-- drops only such a leftover before the build.

DO $$
DECLARE
  leftover text;
BEGIN
  FOR leftover IN
    SELECT i.indexrelid::regclass::text FROM pg_index i
    WHERE i.indrelid = 'public.automation_runs'::regclass
      AND i.indexrelid IN (
        to_regclass('public.automation_runs_running_created_idx')
      )
      AND NOT i.indisvalid
  LOOP
    SET LOCAL lock_timeout = '5s';
    EXECUTE format('DROP INDEX %s', leftover);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_running_created_idx
  ON public.automation_runs (created_at, id)
  WHERE status = 'running';
