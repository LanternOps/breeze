-- Saved filters are device groups (#13184); W6b (#13195) drops their table.
--
-- v0.133.0 converts every saved filter it can into a dynamic device group with
-- the same id and marks the row (`converted_at`). This release removes the
-- conversion job, the /filters saved filter routes and the table.
--
-- ONE-WAY: an unconverted row (one the conversion refused, or every row of an
-- installation that skipped v0.133.0 or ran it with the conversion off) is
-- destroyed here. Their count is reported first so it lands in the Postgres
-- log. The message carries a count only, no filter name.
--
-- System scope is elected first: FORCE RLS binds the migration role too, so
-- without it the count would read 0 under the default 'none' scope.
--
-- Nothing references this table (no inbound FK), so DROP TABLE needs no
-- CASCADE; its own FKs and RLS policies go with it. The table is de-registered
-- from CORE_ORG_CASCADE_DELETE_ORDER, orgMergeRegistry and
-- CORE_TENANT_EXPORT_POLICY in the same PR. Idempotent: a re-apply finds no
-- table and does nothing. autoMigrate wraps this file in a transaction.
SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE n bigint;
BEGIN
  IF to_regclass('public.saved_filters') IS NULL THEN
    RETURN;
  END IF;
  -- The lock DROP TABLE takes anyway, taken first: a filter saved through an
  -- API that still runs cannot slip in between the count and the drop.
  LOCK TABLE public.saved_filters IN ACCESS EXCLUSIVE MODE;
  EXECUTE 'SELECT count(*) FROM public.saved_filters WHERE converted_at IS NULL' INTO n;
  IF n > 0 THEN
    RAISE WARNING 'dropping % unconverted saved filters (#13195): they were never converted to device groups; see the upgrade notes, "saved filters removed"', n;
  END IF;
END $$;

DROP TABLE IF EXISTS public.saved_filters;
