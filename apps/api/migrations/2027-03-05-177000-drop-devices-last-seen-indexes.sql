-- @no-transaction
-- Every heartbeat writes devices.last_seen_at. While any index contains that
-- column, no heartbeat can be a HOT update, so Postgres writes a new entry into
-- every index on devices, for every beat of every device (#5020). These two
-- are the only indexes that contain it.
--
-- Cost: lists ordered by last_seen_at across organizations, and the offline
-- sweep, read the devices table instead. Reads of one organization use
-- devices_org_id_status_idx.
--
-- fillfactor 75 leaves room on each page for the new row version, which HOT
-- also needs. It applies to rows written from now on; existing pages are not
-- rewritten.
--
-- DROP INDEX CONCURRENTLY waits for transactions that already use devices (a
-- running pg_dump, for example) but does not block heartbeats while it waits.
-- An interrupted drop leaves an INVALID index, which the next run drops.
-- SET (fillfactor) takes SHARE UPDATE EXCLUSIVE, which blocks neither reads
-- nor writes.
--
-- Rollback: recreate both indexes with the definitions in
-- 2026-05-17-a-devices-scale-indexes.sql and
-- 2026-05-19-devices-cursor-keyset-indexes.sql (use CONCURRENTLY for both), then
-- ALTER TABLE public.devices RESET (fillfactor).

DROP INDEX CONCURRENTLY IF EXISTS public.devices_org_id_last_seen_at_idx;

DROP INDEX CONCURRENTLY IF EXISTS public.devices_last_seen_at_id_idx;

ALTER TABLE public.devices SET (fillfactor = 75);
