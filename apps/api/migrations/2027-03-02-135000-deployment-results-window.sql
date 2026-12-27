-- Software deployments whose devices each wait for the maintenance window of
-- their own Configuration Policy (schedule_type 'policy_window'): what the row
-- of a device stores while it waits.
--
-- Nullable and without a default, so no row is rewritten; every existing row
-- keeps NULL. With a time zone, because the times are compared with
-- clock_timestamp().
--
-- No tenancy change: deployment_results keeps its policies, which follow the
-- device. Idempotent; no inner BEGIN/COMMIT (autoMigrate wraps each file).

ALTER TABLE deployment_results
  -- When to look at the row next. A row waits when it is 'pending' and this is set.
  ADD COLUMN IF NOT EXISTS window_next_check_at timestamptz,
  -- The window found at the last check.
  ADD COLUMN IF NOT EXISTS window_opens_at timestamptz,
  ADD COLUMN IF NOT EXISTS window_closes_at timestamptz,
  -- When the device stops waiting; set when the row is made, never emptied.
  ADD COLUMN IF NOT EXISTS window_wait_until timestamptz,
  -- When an install was last queued for this device.
  ADD COLUMN IF NOT EXISTS dispatched_at timestamptz,
  -- When a person cancelled an install that was already handed over.
  ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;
