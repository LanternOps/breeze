-- One row per one-time maintenance step (for example sealing cached values
-- written by an earlier release). started_at is when the release that needs
-- the step first started; completed_at is set once the step has finished. The
-- API reads both to learn that a step is complete, or that its time limit has
-- passed, and must not run again; the row lives in the database, not in the
-- cache the step works on, so clearing the cache cannot reopen a finished step.
--
-- No tenant column. Forced RLS with a single system-only policy: only the
-- system DB context can read or write it.

CREATE TABLE IF NOT EXISTS system_one_time_tasks (
  task_key     varchar(128) PRIMARY KEY,
  started_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

ALTER TABLE system_one_time_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_one_time_tasks FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'system_one_time_tasks'
      AND policyname = 'system_one_time_tasks_system_only'
  ) THEN
    EXECUTE $POLICY$
      CREATE POLICY system_one_time_tasks_system_only
        ON system_one_time_tasks
        USING (current_setting('breeze.scope', true) = 'system')
        WITH CHECK (current_setting('breeze.scope', true) = 'system')
    $POLICY$;
  END IF;
END$$;
