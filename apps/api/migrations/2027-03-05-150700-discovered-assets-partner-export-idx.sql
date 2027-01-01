-- @no-transaction
-- The approved network equipment of one site, in id order: read by
-- GET /device-relationships for every end of every topology link
-- (routes/partnerApi/relationships.ts) and by GET /device-inventory for every
-- site (routes/partnerApi/inventory.ts).
-- Index only: no data change, no tenancy change.
--
-- discovered_assets_partner_export_site_idx was built for these reads, but its
-- predicate has no 'printer', which both ask for, and no 'website' or
-- 'service', which the inventory also asks for. A partial index serves a query
-- only if the query's filter implies the index predicate, so neither route
-- could use it. The new index has the same key and every type the two routes
-- ask for, so it also serves any query the old one could.
-- Its predicate must keep every type those routes list.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): discovery scans write
-- discovered_assets, and a plain CREATE INDEX blocks every write for the whole
-- build. The old index is dropped last, after the new one is known to be
-- valid.
--
-- An interrupted build leaves an INVALID index that IF NOT EXISTS would accept,
-- so the next run's first statement drops it and the build starts again. DROP INDEX
-- CONCURRENTLY cannot run inside a DO block, so that drop is a plain one: it
-- holds ACCESS EXCLUSIVE only for the catalog change, and a 5 s lock_timeout
-- bounds the wait. If it keeps timing out behind long transactions: DROP INDEX
-- CONCURRENTLY public.discovered_assets_partner_export_idx by hand, then let
-- autoMigrate re-run this file.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.discovered_assets'::regclass
       AND c.relname = 'discovered_assets_partner_export_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.discovered_assets_partner_export_idx;
    RAISE WARNING 'dropped INVALID discovered_assets_partner_export_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS discovered_assets_partner_export_idx
  ON public.discovered_assets (org_id, site_id, id)
  WHERE approval_status = 'approved'
    AND asset_type IN ('printer', 'router', 'switch', 'firewall', 'access_point', 'nas', 'website', 'service');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.discovered_assets'::regclass
       AND c.relname = 'discovered_assets_partner_export_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'discovered_assets_partner_export_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.discovered_assets_partner_export_site_idx;
