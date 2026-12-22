-- The devices an automation run was created for, recorded on the run row.
--
-- A run is created (and its targets resolved) by the trigger path, the manual
-- run route, the compliance remediation path or the subject-response
-- admission; the execute-run job that follows carries a device list too. The
-- executor now dispatches to the list recorded here, not the one in the job.
-- NULL on rows created before this column existed: the executor bounds those
-- by the automation's currently configured targets instead.
--
-- trigger_context: what an event-triggered run was bound to (alert id, event
-- id, severity, rule id), written by the trigger path that created the run.
-- The executor reads it from here, not from the job. NULL for runs with no
-- triggering event and for rows created before this column existed.
--
-- automation_runs has no org_id column and is not an org-cascade table, so no
-- export-policy classification applies. Idempotent; writes no rows.

ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS target_device_ids uuid[];
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS trigger_context jsonb;
