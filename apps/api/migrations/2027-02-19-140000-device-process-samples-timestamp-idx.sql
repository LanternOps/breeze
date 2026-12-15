-- @no-transaction
-- device_process_samples: an index that leads with "timestamp", for the nightly
-- retention prune (apps/api/src/jobs/processSampleRetention.ts, #14166).
--
-- The prune selects `WHERE "timestamp" < cutoff LIMIT 10000` per batch. The
-- table only had (device_id, timestamp) and (org_id, timestamp) indexes, so the
-- batch planned a Seq Scan, and the last batches of a run, with few expired rows
-- left to find, read most of the table or walked all of another index.
--
-- WHY A BTREE, NOT BRIN (device_metrics has a BRIN index, 2026-07-29)
-- BRIN fits a table whose rows stay in time order. This one does not stay so:
-- the prune frees pages and new samples refill them, while a BRIN range summary
-- only widens. Measured on 7.4 M rows, one day expired, after one such cycle:
--
--                        rows/s   longest batch   index size
--   no timestamp index    27,963        20.2 s            -
--   BRIN, after refill    39,866        14.0 s   not recorded
--   btree                342,673        0.04 s       158 MB
--
-- The refilled BRIN matched 878,931 heap pages to find the last 1,278 rows. A
-- btree batch seeks straight to the expired rows. The sample interval is 3 minutes, so
-- the extra index entry is one insert per device per 3 minutes.
--
-- CREATE INDEX CONCURRENTLY: agents insert into this table continuously.
-- IF NOT EXISTS keeps re-application a no-op. An interrupted CONCURRENTLY build
-- leaves an INVALID index that IF NOT EXISTS would silently accept, so the DO
-- block fails loudly in that state. Recovery: DROP INDEX CONCURRENTLY
-- device_process_samples_timestamp_idx, then let autoMigrate re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS device_process_samples_timestamp_idx
  ON public.device_process_samples ("timestamp");

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(c.relname, ', ')
    INTO bad
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = 'public.device_process_samples'::regclass
     AND c.relname = 'device_process_samples_timestamp_idx'
     AND NOT i.indisvalid;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'device_process_samples timestamp index build left INVALID index: % — DROP INDEX CONCURRENTLY it and re-apply this migration', bad;
  END IF;
END $$;
