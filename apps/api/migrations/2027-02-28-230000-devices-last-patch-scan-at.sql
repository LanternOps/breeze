-- devices.last_patch_scan_at: when the device last reported a full patch scan
-- that looked at the updates of its operating system, also one that found nothing.
--
-- An up to date Linux device leaves no device_patches row, because its
-- installed packages are not stored. The agent now reports such a scan
-- (PUT /agents/:id/patches/pending, full, with its covered sources), and that
-- route sets this column. NULL means that no such report has arrived; the
-- readers then use the older proofs (services/patchScanEvidence.ts).
--
-- No backfill: the next scan sets it, and the older proofs hold until then.
-- No index: it is only read for device rows that a query already has.
--
-- Nullable, no default, no constraint: a metadata-only ADD COLUMN. `devices`
-- is read by every agent request; lock_timeout bounds the ACCESS EXCLUSIVE
-- wait, and on timeout the file rolls back and re-runs on the next start.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS last_patch_scan_at timestamptz;
