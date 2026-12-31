-- What a device reports about an update's identity, kept on that device's
-- row, and a marker for shared catalog rows the curated third-party catalog
-- describes.
--
-- `patches` is one row per (source, external_id) for every tenant. Agent
-- reports no longer write title, vendor, package id, version or release date
-- to it (routes/agents/patches.ts): each device's own values live on its
-- `device_patches` row, and readers prefer them
-- (services/patchReportedAttributes.ts). The shared title and vendor are
-- authoritative only for a row the curated catalog describes, marked by
-- `curated_catalog_id`.
--
-- Additive, nullable, no default: no row of either table is rewritten by the
-- column changes. The backfill at the end rewrites only the title and vendor
-- of rows marked curated.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE device_patches
  ADD COLUMN IF NOT EXISTS reported_title varchar(500);
ALTER TABLE device_patches
  ADD COLUMN IF NOT EXISTS reported_vendor varchar(255);
ALTER TABLE device_patches
  ADD COLUMN IF NOT EXISTS reported_package_id varchar(256);
ALTER TABLE device_patches
  ADD COLUMN IF NOT EXISTS reported_release_date date;

ALTER TABLE patches
  ADD COLUMN IF NOT EXISTS curated_catalog_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'patches_curated_catalog_id_fk'
  ) THEN
    ALTER TABLE patches
      ADD CONSTRAINT patches_curated_catalog_id_fk
      FOREIGN KEY (curated_catalog_id)
      REFERENCES third_party_package_catalog(id)
      ON DELETE SET NULL;
  END IF;
END $$;

-- Mark existing rows from the row's key alone, never from a device-written
-- column: a third-party row is curated when its external id is a catalog
-- package id, exactly or behind the agent's "winget:" prefix (the same rule
-- services/thirdPartyEnrichment.ts applies at ingest). The exact match wins.
-- Touches at most two rows per catalog entry, found through the
-- (source, external_id) unique index. A marked row's title and vendor are
-- read as authoritative, so each statement also copies the catalog's name and
-- vendor onto it, as ingest does for a curated match (routes/agents/patches.ts).
UPDATE patches p
   SET curated_catalog_id = c.id,
       title = c.friendly_name,
       vendor = COALESCE(c.vendor, p.vendor)
  FROM third_party_package_catalog c
 WHERE p.source = 'third_party'
   AND p.curated_catalog_id IS NULL
   AND c.source = p.source
   AND p.external_id = c.package_id;

UPDATE patches p
   SET curated_catalog_id = c.id,
       title = c.friendly_name,
       vendor = COALESCE(c.vendor, p.vendor)
  FROM third_party_package_catalog c
 WHERE p.source = 'third_party'
   AND p.curated_catalog_id IS NULL
   AND c.source = p.source
   AND p.external_id = 'winget:' || c.package_id;

-- Readers trust the shared title and vendor of a curated row, so every marked
-- row carries its catalog entry's name and vendor, as ingest writes them
-- (services/thirdPartyEnrichment.ts). A row marked above, or one an installed
-- report marked while keeping the first reporter's title and vendor, may
-- still hold a device's values. Only rows that differ are written, so a
-- re-run touches nothing. `patches` is global: no RLS, no partner-export
-- trigger.
DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE patches p
     SET title = c.friendly_name,
         vendor = c.vendor,
         updated_at = now()
    FROM third_party_package_catalog c
   WHERE p.curated_catalog_id = c.id
     AND (p.title IS DISTINCT FROM c.friendly_name
          OR p.vendor IS DISTINCT FROM c.vendor);
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN
    RAISE WARNING 'set the catalog title and vendor on % curated patches rows', n;
  END IF;
END $$;
