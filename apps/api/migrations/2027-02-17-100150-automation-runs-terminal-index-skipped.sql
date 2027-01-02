-- @no-transaction
-- #9900 A1a: the terminal-run index the automation run retention job scans
-- (jobs/historyRetention/runHistory.ts) must name the new terminal status
-- `skipped`, or the planner can no longer prove the job's WHERE implies the
-- index predicate and the age scan falls back to a sequential scan.
-- Indexes only: no data change, no tenancy change.
--
-- The same file builds the two indexes the configuration-policy run list
-- (GET /configuration-policies/:id/automation-runs, newest first, keyset on
-- (started_at, id)) reads through: one per automation item key, one per
-- policy for runs that have no standalone automation.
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
-- Recovery: DROP INDEX CONCURRENTLY the INVALID index named in the error, then
-- let autoMigrate re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_terminal_completed_at_idx
  ON public.automation_runs (completed_at)
  WHERE status IN ('completed', 'failed', 'partial', 'cancelled', 'skipped');

CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_config_item_key_started_idx
  ON public.automation_runs (config_item_key, started_at DESC, id DESC)
  WHERE config_item_key IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS automation_runs_config_policy_started_idx
  ON public.automation_runs (config_policy_id, started_at DESC, id DESC)
  WHERE automation_id IS NULL;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(c.relname, ', ')
    INTO bad
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE c.relnamespace = 'public'::regnamespace
     AND c.relname IN (
           'automation_runs_terminal_completed_at_idx',
           'automation_runs_config_item_key_started_idx',
           'automation_runs_config_policy_started_idx'
         )
     AND NOT i.indisvalid;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'automation_runs index build left INVALID index(es): % — DROP INDEX CONCURRENTLY each and re-apply this migration', bad;
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.automation_runs_terminal_completed_idx;
