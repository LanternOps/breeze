-- @no-transaction
-- #9900 A1a: the terminal-run index the automation run retention job scans
-- (jobs/historyRetention/runHistory.ts) must name the new terminal status
-- `skipped`, or the planner can no longer prove the job's WHERE implies the
-- index predicate and the age scan falls back to a sequential scan.
-- Index only: no data change, no tenancy change.
--
-- A partial index predicate cannot be altered in place, so the replacement is
-- built under a new name and the old one (2027-01-23-130000) dropped after.
-- Its predicate is the retention job's status list verbatim.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): automation_runs is written
-- on every run, and a plain CREATE/DROP INDEX blocks those writes for the
-- whole statement. IF NOT EXISTS / IF EXISTS keep re-application a no-op. An
-- interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS
-- would silently accept, so the DO block fails loudly in that state, before
-- the old index is dropped.
-- Recovery: DROP INDEX CONCURRENTLY public.automation_runs_terminal_completed_at_idx,
-- then let autoMigrate re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_terminal_completed_at_idx
  ON public.automation_runs (completed_at)
  WHERE status IN ('completed', 'failed', 'partial', 'cancelled', 'skipped');

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(c.relname, ', ')
    INTO bad
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relnamespace = 'public'::regnamespace
     AND c.relname = 'automation_runs_terminal_completed_at_idx'
     AND NOT i.indisvalid;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'automation run retention index build left INVALID index(es): % — DROP INDEX CONCURRENTLY each and re-apply this migration', bad;
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.automation_runs_terminal_completed_idx;
