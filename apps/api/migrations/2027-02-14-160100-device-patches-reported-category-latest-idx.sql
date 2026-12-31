-- @no-transaction
-- device_patches: the latest category reported for a patch.
--
-- GET /patches reads a patch's category from the newest device report in the
-- caller's scope that carries one (catalogEffectivePatchCategorySql in
-- services/patchSeverityOverlay.ts: WHERE patch_id = … AND reported_category
-- IS NOT NULL ORDER BY last_checked_at DESC NULLS LAST, id DESC LIMIT 1).
-- Without this index each listed patch scans every device row of that patch
-- and sorts it; with it the subquery reads the newest matching rows in index
-- order.
--
-- CONCURRENTLY: device_patches is written by every agent patch report, and a
-- plain CREATE INDEX would block those writes for the whole build (SHARE
-- UPDATE EXCLUSIVE instead: reads and writes continue). No lock_timeout: a concurrent build
-- waits for older transactions without blocking writers, and cutting that
-- wait short would leave an INVALID index. Each statement is sent on its own
-- (no-transaction file).
--
-- Re-runnable after a failure. autoMigrate records this file only once every
-- statement has succeeded, so after any failure the whole file runs again on
-- the next start. An interrupted CREATE INDEX CONCURRENTLY leaves an INVALID
-- index, which IF NOT EXISTS would then skip, so the index is dropped first,
-- unconditionally: nothing names it before this file, so dropping and
-- rebuilding it loses nothing. A re-run therefore drops and rebuilds it; the
-- end state is the same (precedent
-- 2027-01-31-120100-backup-index-concurrent-indexes.sql). The final DO block
-- is a backstop: it raises if the index is still INVALID, so the file is never
-- recorded as applied over a broken index.
--
-- Tenancy: an index only, no row written, so no system-scope election
-- (precedent 2027-02-05-100100-ticket-comments-source-draft-uq.sql).

DROP INDEX CONCURRENTLY IF EXISTS public.idx_device_patches_reported_category_latest;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_device_patches_reported_category_latest
  ON public.device_patches (patch_id, last_checked_at DESC NULLS LAST, id DESC)
  WHERE reported_category IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.device_patches'::regclass
       AND c.relname = 'idx_device_patches_reported_category_latest'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'idx_device_patches_reported_category_latest is INVALID after its build; the next start re-runs this file, which drops and rebuilds it';
  END IF;
END $$;
