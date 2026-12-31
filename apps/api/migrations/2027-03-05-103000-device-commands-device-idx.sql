-- @no-transaction
-- Per-device reads of device_commands: the device page's command list
-- (routes/devices/commands.ts) and patch history (routes/devices/patches.ts).
-- Index only: no data change, no tenancy change.
--
-- Every other index on device_id is partial, on a type or an open status.
-- A read of all of a device's commands, or of several types, implies none of
-- those predicates, so it read the whole table: every command of the fleet.
-- The foreign key to devices had the same problem on each device delete.
--
-- device_id alone, not (device_id, created_at): both pages also count the
-- device's rows, so they read all of them anyway and the sort is over those.
-- One key per device deduplicates to about a fifth of the size. device_id does
-- not change on an update, and no status update was heap-only before, as
-- `status` is in the predicate of other indexes.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): device_commands is written
-- on the agent hot path, and a plain CREATE INDEX blocks every insert and
-- update for the whole build. CONCURRENTLY takes SHARE UPDATE EXCLUSIVE, so
-- writes go on; it reads the table twice and waits for transactions already
-- open on it. An interrupted build leaves an INVALID index that IF NOT EXISTS
-- would accept, so the DO block fails loudly in that state.
-- Recovery: DROP INDEX CONCURRENTLY public.idx_device_commands_device, then
-- let autoMigrate re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_commands_device
  ON public.device_commands (device_id);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relname = 'idx_device_commands_device'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'idx_device_commands_device build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
