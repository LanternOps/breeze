-- Reset values that device reports left on shared `patches` rows before each
-- device's own values moved to `device_patches`
-- (2027-02-14-130000, 2027-02-14-140000). `patches` is one row per
-- (source, external_id) for every tenant, and these columns still decide
-- other tenants' deferral windows and approval rules.
--
-- 1. release_date on rows whose source never sends one. Only the Windows
--    Update scan carries a release date (agent/internal/patching/windows.go
--    and the Windows collector, both source 'microsoft'); winget, Homebrew,
--    Chocolatey, Apple software update and Linux package managers send none,
--    and no curated source supplies one. A date on any other row came from a
--    report no shipped agent makes. Readers already ignore it
--    (services/patchReportedAttributes.ts); clearing it keeps sorting and
--    any raw read consistent. Touches only non-Windows rows that carry a date.
--
-- 2. Classification on third-party rows the curated catalog does not
--    describe. Ingest never classifies such a row (routes/agents/patches.ts):
--    an honest third-party report keys the row by its own package id, so a
--    catalog match marks it curated. A severity other than 'unknown', a
--    category or CVE ids on an unmarked row came from a catalog entry chosen
--    by a device's package id, from that device's version through the earlier
--    severity job, or (category) from a report before classification left
--    the shared row. Each device's own severity and category stay on its
--    device_patches row and are read in their place
--    (services/patchSeverityOverlay.ts).
--
-- 3. Classification on curated rows: back to the row's own catalog entry's
--    default severity and category, with CVE ids cleared.
--    jobs/cveEnrichmentWorker.ts adds ids (and any severity raise) back only
--    for entries with an OSV ecosystem and a tested version; other entries
--    keep the catalog default. Touches at most the marked rows, two per
--    catalog entry.
--
-- Each statement only writes rows whose value differs from the target, so a
-- re-run touches nothing. Plain set-based UPDATEs: batching inside the
-- per-file transaction would not release locks earlier. Each takes ROW
-- EXCLUSIVE on `patches` (reads and inserts continue) and holds row locks on
-- the rows it changes until the file commits. The instance running this file
-- migrates before it serves requests, so only an instance still on the
-- previous release can wait on those locks, and only for a write that changes
-- a locked row (ingest writes a catalog row only when one of its columns
-- changes, patchCatalogWrites.ts `catalogRowChanged`). `patches` is global:
-- no RLS, no partner-export trigger.
SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE patches
     SET release_date = NULL,
         updated_at = now()
   WHERE source <> 'microsoft'
     AND release_date IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'cleared release_date on % patches rows whose source sends none', n;
  END IF;
END $$;

DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE patches
     SET severity = 'unknown',
         category = NULL,
         cve_ids = NULL,
         updated_at = now()
   WHERE source = 'third_party'
     AND curated_catalog_id IS NULL
     AND (severity IS DISTINCT FROM 'unknown'
          OR category IS NOT NULL
          OR cve_ids IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'reset classification on % uncurated third-party patches rows', n;
  END IF;
END $$;

DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE patches p
     SET severity = c.default_severity,
         category = c.category,
         cve_ids = NULL,
         updated_at = now()
    FROM third_party_package_catalog c
   WHERE p.curated_catalog_id = c.id
     AND (p.severity IS DISTINCT FROM c.default_severity
          OR p.category IS DISTINCT FROM c.category
          OR p.cve_ids IS NOT NULL);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'reset classification on % curated patches rows to their catalog entry', n;
  END IF;
END $$;
