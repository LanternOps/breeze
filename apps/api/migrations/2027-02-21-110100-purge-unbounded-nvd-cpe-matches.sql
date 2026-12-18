-- #14475: NVD matches that name one version, or "-", with no range bounds were
-- stored with all four bounds NULL, which the correlation pass reads as "every
-- version". The importer now stores an exact version as start = end = that
-- version and skips "-" (nvdClient.ts parseNvd), but rows written before that
-- change stay behind, because the daily sync only re-reads recently modified CVEs.
--
-- A row with all four bounds NULL cannot be told apart afterwards from a CPE
-- whose version field was "*" (a genuine all-versions match, rare in NVD).
-- Every other writer sets versionEndExcluding (MSRC fixed builds), so these rows
-- are NVD-only. They are deleted; a genuine "*" match is stored again the next
-- time NVD modifies that CVE.
--
-- device_vulnerabilities has no foreign key to this table. Findings that came
-- from the deleted rows are resolved by the normal correlation pass, which
-- closes an open software finding that is no longer matched (see correlateOrg).
SELECT set_config('breeze.scope', 'system', true);

DELETE FROM software_vulnerabilities
WHERE version_start_including IS NULL
  AND version_start_excluding IS NULL
  AND version_end_including IS NULL
  AND version_end_excluding IS NULL;
