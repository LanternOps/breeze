-- #15624: MSRC gives a fixed build and no lower limit, so every older version of
-- a product counted as affected. NVD often states the limit for the same CVE, and
-- the NVD importer now copies it to the MSRC fact with the same fixed build.
--
-- This migration changes no match. It queues the CVEs with MSRC facts for the
-- existing `nvd-reimport` job (#14475), which works in small paced batches. A CVE
-- younger than three days waits until then, because NVD needs time to analyse it.
--
-- The NVD importer writes to products with a `cpe:2.3:part:vendor:product` CPE
-- only; every other product is MSRC's.
DO $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  UPDATE vulnerabilities v
     SET nvd_reimport_due_at = greatest(now(), v.created_at + interval '3 days')
   WHERE v.nvd_reimport_due_at IS NULL
     AND EXISTS (
       SELECT 1
         FROM software_vulnerabilities sv
         JOIN software_products sp ON sp.id = sv.product_id
        WHERE sv.vulnerability_id = v.id
          AND sv.version_end_excluding IS NOT NULL
          AND sv.version_start_including IS NULL
          AND sv.version_start_excluding IS NULL
          AND coalesce(array_length(string_to_array(sp.cpe, ':'), 1), 0) <> 5
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'queued % CVE(s) for NVD re-import to read their lower version limits (#15624)', n;
  END IF;
END $$;
