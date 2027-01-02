-- @no-transaction
-- Four GIN search indexes that the API cannot use. Both tables have forced row
-- level security, and the operators these indexes serve (ILIKE, @@) are not
-- leakproof, so for breeze_app Postgres applies them only after the policy, as
-- a filter on rows it has already read. Every insert still paid to maintain
-- the indexes.
--
-- device_event_logs.search_vector stays: full-text search still reads it.
--
-- DROP INDEX CONCURRENTLY waits for transactions that already use the table (a
-- running pg_dump, for example) but does not block reads or writes while it
-- waits. An interrupted drop leaves an INVALID index, which the next run drops.
--
-- Rollback: recreate them with the definitions in
-- 0066-fix-search-vector-fresh-install.sql and
-- 2026-06-17-software-inventory-name-trgm.sql (use CONCURRENTLY).

DROP INDEX CONCURRENTLY IF EXISTS public.device_event_logs_search_vector_idx;

DROP INDEX CONCURRENTLY IF EXISTS public.device_event_logs_message_trgm_idx;

DROP INDEX CONCURRENTLY IF EXISTS public.device_event_logs_source_trgm_idx;

DROP INDEX CONCURRENTLY IF EXISTS public.software_inventory_name_trgm_idx;
