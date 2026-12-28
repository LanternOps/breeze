-- #14475: NVD matches that name one version, or "-", with no range bounds were
-- stored with all four bounds NULL, which the correlation pass reads as "every
-- version". The importer now stores an exact version as start = end = that
-- version and skips "-" (nvdClient.ts parseNvd), but rows written before that
-- change stay behind, because the daily sync only re-reads recently modified CVEs.
--
-- A stored row with all four bounds NULL cannot be told apart from a genuine
-- all-versions match (CPE version "*"), so this migration deletes nothing. It
-- marks every CVE that has such a row for re-import. The `nvd-reimport` job
-- (vulnerabilityJobs.ts reimportQueuedNvdCves) fetches each marked CVE from NVD
-- by id, stores its matches with the corrected parser, deletes only the unbounded
-- rows NVD no longer states as "*", and clears the mark. A genuine row is never
-- deleted, so a finding that came from it stays open throughout.
--
-- nvd_reimport_due_at: NULL = not queued; otherwise the earliest time the job
-- may (re)try the CVE. The job uses it as a lease while working and as a
-- back-off after a failed fetch.
--
-- vulnerabilities is global catalog data (no org_id): forced RLS with no tenant
-- policies, readable and writable only in system scope. The new column inherits
-- that; it is not tenant data and needs no policy or export classification.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE vulnerabilities ADD COLUMN IF NOT EXISTS nvd_reimport_due_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS vulnerabilities_nvd_reimport_due_idx
  ON vulnerabilities (nvd_reimport_due_at)
  WHERE nvd_reimport_due_at IS NOT NULL;

DO $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);
  UPDATE vulnerabilities v
     SET nvd_reimport_due_at = now()
   WHERE v.nvd_reimport_due_at IS NULL
     AND EXISTS (
       SELECT 1
         FROM software_vulnerabilities sv
        WHERE sv.vulnerability_id = v.id
          AND sv.version_start_including IS NULL
          AND sv.version_start_excluding IS NULL
          AND sv.version_end_including IS NULL
          AND sv.version_end_excluding IS NULL
     );
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'queued % CVE(s) with unbounded NVD matches for re-import (#14475)', n;
  END IF;
END $$;
