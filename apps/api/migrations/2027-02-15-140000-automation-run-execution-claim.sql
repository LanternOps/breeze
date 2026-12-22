-- A configuration-policy run is executed under one claim.
--
-- The trigger stage writes a configuration-policy run row first and then
-- queues a job that names it. The execute stage now claims the row for its
-- queue job in one UPDATE before it runs anything: an unclaimed row, or a row
-- this same job id claimed less than the claim window ago (a stalled job's
-- re-run resumes its own run). Any other job naming the row is refused, so two
-- workers cannot both run the same recorded run.
--
--   execution_claimed_by  the queue job id that holds the claim
--   execution_claimed_at  when that job first claimed it
--
-- automation_runs has no org_id column and is not an org-cascade table, so no
-- export-policy classification applies. Idempotent; writes no rows.

ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS execution_claimed_by text;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS execution_claimed_at timestamptz;

ALTER TABLE automation_runs DROP CONSTRAINT IF EXISTS automation_runs_execution_claim_chk;
ALTER TABLE automation_runs ADD CONSTRAINT automation_runs_execution_claim_chk
  CHECK ((execution_claimed_by IS NULL) = (execution_claimed_at IS NULL));
