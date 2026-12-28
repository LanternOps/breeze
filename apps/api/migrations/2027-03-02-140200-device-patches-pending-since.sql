-- device_patches.pending_since: since when this device has had the update
-- outstanding. Patch compliance against the ring's deadline counts from it when
-- the update has no release date, or was installed before and came back (#15191).
--
-- created_at cannot serve: one row per (device, patch) lives through installs, so
-- an update that returns after a year would be a year old at once.
--
-- Written by the scan ingest (routes/agents/patches.ts). The next file fills the
-- rows that are pending now; it is separate so that the ACCESS EXCLUSIVE lock of
-- the ADD COLUMN is not held while they are updated.
--
-- Nullable, no default, no constraint: a metadata-only ADD COLUMN. lock_timeout
-- bounds the wait; on timeout the file rolls back and re-runs on the next start.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.device_patches ADD COLUMN IF NOT EXISTS pending_since timestamp;
