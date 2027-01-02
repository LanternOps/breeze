-- @no-transaction
-- #14948: command reconcile, before it re-sends a setting or a policy sync,
-- asks whether the device got a newer command of the type
-- (services/commandReconcile.ts `notSuperseded`). Index only: no data change,
-- no tenancy change. set_log_level, the fifth such type, has the same key in
-- idx_device_commands_keep_newest.
--
-- Partial, so a command of any other type adds no entry. A command of these
-- types adds one when it is queued, claimed and finished; none of those
-- updates was heap-only before either, as `status` is in the predicate of
-- other indexes.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): device_commands is written
-- on the agent hot path, and a plain CREATE INDEX blocks every insert and
-- update for the whole build. CONCURRENTLY takes SHARE UPDATE EXCLUSIVE, so
-- writes go on; it reads the table twice and waits for transactions already
-- open on it. An interrupted build leaves an INVALID index that IF NOT EXISTS
-- would accept, so the DO block fails loudly in that state.
-- Recovery: DROP INDEX CONCURRENTLY public.idx_device_commands_latest_wins,
-- then let autoMigrate re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_commands_latest_wins
  ON public.device_commands (device_id, type, created_at DESC)
  WHERE type IN ('set_auto_update', 'apply_browser_policy', 'peripheral_policy_sync', 'peripheral_policy_sync_v2');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relname = 'idx_device_commands_latest_wins'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'idx_device_commands_latest_wins build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
