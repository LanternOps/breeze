-- @no-transaction
-- Every five minutes the API looks for agent runs that no job will finish
-- (jobs/aiAgentRunRecovery.ts). Nearly every row of the table has ended, so
-- the index holds only the open ones. Index only: no data change, no tenancy
-- change.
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
    WHERE i.indrelid = 'public.ai_agent_runs'::regclass
      AND i.indexrelid IN (
        to_regclass('public.ai_agent_runs_open_queued_idx')
      )
      AND NOT i.indisvalid
  LOOP
    SET LOCAL lock_timeout = '5s';
    EXECUTE format('DROP INDEX %s', leftover);
  END LOOP;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_agent_runs_open_queued_idx
  ON public.ai_agent_runs (queued_at, id)
  WHERE status IN ('queued', 'running');
