-- #14618 item 3: a broken-install record keeps the app's name from when it opened, so the device's
-- banner names the app ("Zoom") and not only its winget id ("Zoom.Zoom"). The name is read when the
-- record opens (services/patchOutcomes/brokenInstallName.ts) because its sources do not last as long
-- as the record: the device's patch row with its reported title is pruned about 7 days after the app
-- goes missing, while a record can stay open for weeks.
--
-- Adding a nullable column with no default is metadata-only. Export policy: `included`
-- (services/tenantExportPolicyRegistry.ts).

ALTER TABLE public.device_broken_installs ADD COLUMN IF NOT EXISTS display_name text;

-- The backfill below writes rows: elect system scope first (FORCE RLS binds the owner too).
SELECT set_config('breeze.scope', 'system', true);

-- Name the records opened before this column, by the same rules as brokenInstallDisplayNameSql, in
-- order: the curated catalog for the install's patch, the curated catalog for the package id, the
-- device's own reported title for the patch, the device's own reported title for the package id.
-- Device rows are pinned to the record's device and organization. Never the shared patches.title,
-- which may be another tenant's report. Only records still unnamed, and only when a name is found,
-- so a re-run changes nothing.
DO $$
DECLARE
  n integer;
BEGIN
  UPDATE public.device_broken_installs b
     SET display_name = found.name
    FROM (
      SELECT r.id,
             COALESCE(
               (SELECT NULLIF(btrim(tpc.friendly_name), '')
                  FROM public.patches p
                  JOIN public.third_party_package_catalog tpc ON tpc.id = p.curated_catalog_id
                 WHERE p.id = pio.patch_id),
               (SELECT NULLIF(btrim(tpc.friendly_name), '')
                  FROM public.third_party_package_catalog tpc
                 WHERE tpc.source = 'third_party'
                   AND lower(tpc.package_id) = lower(r.package_id)
                 ORDER BY tpc.package_id
                 LIMIT 1),
               (SELECT NULLIF(btrim(dp.reported_title), '')
                  FROM public.device_patches dp
                 WHERE dp.device_id = r.device_id
                   AND dp.org_id = r.org_id
                   AND dp.patch_id = pio.patch_id
                 LIMIT 1),
               (SELECT NULLIF(btrim(dp.reported_title), '')
                  FROM public.device_patches dp
                 WHERE dp.device_id = r.device_id
                   AND dp.org_id = r.org_id
                   -- The agent reports the id provider-prefixed (winget:Zoom.Zoom); the record holds the bare id.
                   AND lower(dp.reported_package_id) IN (lower(r.package_id), 'winget:' || lower(r.package_id))
                   AND NULLIF(btrim(dp.reported_title), '') IS NOT NULL
                 ORDER BY dp.updated_at DESC NULLS LAST
                 LIMIT 1)
             ) AS name
        FROM public.device_broken_installs r
        JOIN public.patch_install_outcomes pio
          ON pio.id = r.opened_outcome_id
         AND pio.org_id = r.org_id
       WHERE r.display_name IS NULL
    ) found
   WHERE b.id = found.id
     AND found.name IS NOT NULL;

  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE NOTICE 'device_broken_installs: named % records opened before display_name', n;
  END IF;
END $$;
