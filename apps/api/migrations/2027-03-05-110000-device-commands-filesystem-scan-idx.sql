-- @no-transaction
-- #15467: a heartbeat of a nearly full device asks which disk scans the device
-- had, and which were of its system volume
-- (services/filesystemAutomaticScan.ts loadAutomaticScanFacts). Index only: no
-- data change, no tenancy change.
--
-- The folder is part of the key, so the runs of one volume are found without
-- opening the payloads of the others; the payload of a continued scan holds a
-- long list of folders. It is cut to 200 characters because an index entry has
-- a maximum size and a scan path does not have to be a volume. The reader
-- compares the whole path as well. A command without a path scanned the system
-- volume; its key is empty.
--
-- Partial, so a command of any other type adds no entry. A filesystem_analysis
-- command adds one when it is queued, claimed and finished; none of those
-- updates was heap-only before either, as `status` is in the predicate of
-- other indexes.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): device_commands is written
-- on the agent hot path, and a plain CREATE INDEX blocks every insert and
-- update for the whole build. CONCURRENTLY takes SHARE UPDATE EXCLUSIVE, so
-- writes go on; it reads the table twice and waits for transactions already
-- open on it. An interrupted build leaves an INVALID index that IF NOT EXISTS
-- would accept, so the DO block fails loudly in that state.
-- Recovery: DROP INDEX CONCURRENTLY public.idx_device_commands_filesystem_scan,
-- then let autoMigrate re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_commands_filesystem_scan
  ON public.device_commands (device_id, (left(coalesce(payload ->> 'path', ''), 200)), created_at DESC)
  WHERE type = 'filesystem_analysis';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relname = 'idx_device_commands_filesystem_scan'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'idx_device_commands_filesystem_scan build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
