-- The assistant's generate_report stored a run as 'pending' and never generated
-- it (#15334), so the history shows it as still running. Mark those rows failed.
--
-- They are the only 'pending' rows without started_at: every other writer sets
-- it when it creates the run. Runs from before requested_by_kind existed have
-- none; the others the tool wrote say 'user'. One hour leaves alone a row that
-- an API of the version before may still be writing during the rollout, by the
-- time the execution scope was captured, right before the insert.
SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  marked integer;
BEGIN
  UPDATE public.report_runs
     SET status = 'failed',
         completed_at = now() AT TIME ZONE 'UTC',
         error_message = 'This report was never generated. Generate it again.'
   WHERE status = 'pending'
     AND started_at IS NULL
     AND (requested_by_kind = 'user' OR requested_by_kind IS NULL)
     AND COALESCE(execution_scope_captured_at, created_at AT TIME ZONE 'UTC') < now() - interval '1 hour';
  GET DIAGNOSTICS marked = ROW_COUNT;
  RAISE NOTICE 'report_runs marked failed because they were never generated: %', marked;
END $$;
