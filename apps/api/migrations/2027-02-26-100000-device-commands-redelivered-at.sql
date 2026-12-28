-- Command reconcile on agent reconnect (#14621, wave #14815): when a command
-- row was delivered a second time, after the agent proved it never accepted the
-- first delivery. The reconcile re-send's compare-and-set
-- (status = 'sent' AND redelivered_at IS NULL) sets it, so one process wins and
-- a row is re-sent at most once. NULL on every row until that exchange ships;
-- nothing reads it before then.
--
-- device_commands is intentionally system-scoped (no org_id, no RLS), so no
-- policy, cascade or export-policy change applies.
--
-- A nullable column with no default: metadata-only, no table rewrite.
-- Idempotent: ADD COLUMN IF NOT EXISTS. DDL only: no scope line.

ALTER TABLE device_commands ADD COLUMN IF NOT EXISTS redelivered_at timestamptz;
