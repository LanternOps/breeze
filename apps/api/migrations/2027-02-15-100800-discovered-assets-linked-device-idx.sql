-- @no-transaction
-- discovered_assets_linked_device_idx: the assets that link one device.
--
-- A device org move and a device deletion lock the device row, then lock the
-- discovered assets that link it, in ascending id, in one statement
-- (apps/api/src/services/deviceAssetLockOrder.ts). The table had no index on
-- linked_device_id, so that lookup read every row of discovered_assets while
-- the device row was held. Partial: most assets link no device.
--
-- CONCURRENTLY: scan results, approvals and agent reports write this table
-- continuously, and a plain CREATE INDEX would block those writes for the
-- whole build. IF NOT EXISTS keeps re-application a no-op. No lock_timeout on
-- the build: a concurrent build waits for older transactions without blocking
-- writers, and cutting that wait short would leave an INVALID index. Each
-- statement is sent on its own (no-transaction file).
--
-- An earlier interrupted build leaves an INVALID index that IF NOT EXISTS would
-- accept, so the first statement drops it. DROP INDEX CONCURRENTLY cannot run
-- inside the DO block that decides whether the index is invalid, so the drop is
-- a plain DROP INDEX: it holds ACCESS EXCLUSIVE on discovered_assets only for
-- the catalog change, and a 5 s lock_timeout bounds the wait (on timeout the
-- migration fails and autoMigrate re-runs it). A valid index is never dropped.
-- The last statement fails the migration loudly if the index still ends
-- INVALID; the next run drops and rebuilds it. Only if that drop keeps timing
-- out behind long transactions on discovered_assets: DROP INDEX CONCURRENTLY
-- public.discovered_assets_linked_device_idx by hand, then let autoMigrate
-- re-run this file.
--
-- Tenancy: index only. No row is written, so no system-scope election
-- (precedent 2027-02-11-100710-ticket-email-inbound-ticket-idx.sql).

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.discovered_assets'::regclass
       AND c.relname = 'discovered_assets_linked_device_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.discovered_assets_linked_device_idx;
    RAISE WARNING 'dropped INVALID discovered_assets_linked_device_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS discovered_assets_linked_device_idx
  ON public.discovered_assets (linked_device_id)
  WHERE linked_device_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.discovered_assets'::regclass
       AND c.relname = 'discovered_assets_linked_device_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'discovered_assets_linked_device_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
