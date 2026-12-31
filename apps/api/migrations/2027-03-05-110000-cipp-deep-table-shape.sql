-- Normalize the four CIPP deep-data tables so a fresh install matches the
-- shape the sync actually writes and the shape production already carries.
--
-- Two defects, both invisible until a sync runs against a fresh database:
--
-- 1. Column name. 2027-03-03-120000-cipp-native.sql creates cipp_licenses
--    with `sku_id`, but cippSyncService.ts inserts into `sku` and conflicts on
--    (org_id, tenant_id, sku). Production, built from the former extension
--    migrations, has `sku`. So the sync worked in production and failed on a
--    fresh install with 42703 undefined_column.
--
-- 2. Missing unique constraints. The sync's four ON CONFLICT clauses require
--    UNIQUE (org_id, tenant_id, <key>) on cipp_mfa, cipp_groups, cipp_licenses
--    and cipp_devices. Those constraints only ever existed in the deleted
--    extension migrations; the native 120000 CREATE TABLEs declare none, so a
--    fresh install fails the first upsert of each table with 42P10 "there is
--    no unique or exclusion constraint matching the ON CONFLICT
--    specification".
--
-- Also restores the columns and defaults production has that 120000 never
-- created (licenses.warning/prepaid/state, devices.enrollment_date/
-- azure_ad_device_id) and the NOT NULL DEFAULT 0 / DEFAULT '[]'::jsonb
-- shapes, so drift checking agrees across both paths.
--
-- Idempotent: safe to re-run, and a no-op against a database that already
-- carries the production shape.

-- Writes rows below (the NULL backfills), so elect system scope first.
SELECT set_config('breeze.scope', 'system', true);

-- 1. sku_id -> sku, only when the table still has the native name and no
--    production-shaped `sku` column exists yet.
DO $$ BEGIN
  IF EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_name = 'cipp_licenses' AND column_name = 'sku_id')
     AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
         WHERE table_name = 'cipp_licenses' AND column_name = 'sku') THEN
    ALTER TABLE cipp_licenses RENAME COLUMN sku_id TO sku;
  END IF;
END $$;

-- 2. Columns production carries that the native CREATE TABLEs never made.
ALTER TABLE cipp_licenses ADD COLUMN IF NOT EXISTS warning integer NOT NULL DEFAULT 0;
ALTER TABLE cipp_licenses ADD COLUMN IF NOT EXISTS prepaid integer NOT NULL DEFAULT 0;
ALTER TABLE cipp_licenses ADD COLUMN IF NOT EXISTS state text;
ALTER TABLE cipp_devices  ADD COLUMN IF NOT EXISTS enrollment_date timestamp with time zone;
ALTER TABLE cipp_devices  ADD COLUMN IF NOT EXISTS azure_ad_device_id text;

-- 3. Defaults and nullability, matching production. Backfill before SET
--    NOT NULL so an existing NULL row cannot fail the alter.
ALTER TABLE cipp_licenses ALTER COLUMN consumed  SET DEFAULT 0;
UPDATE cipp_licenses SET consumed  = 0 WHERE consumed IS NULL;
ALTER TABLE cipp_licenses ALTER COLUMN consumed  SET NOT NULL;

ALTER TABLE cipp_licenses ALTER COLUMN available SET DEFAULT 0;
UPDATE cipp_licenses SET available = 0 WHERE available IS NULL;
ALTER TABLE cipp_licenses ALTER COLUMN available SET NOT NULL;

ALTER TABLE cipp_groups ALTER COLUMN group_types SET DEFAULT '[]'::jsonb;
UPDATE cipp_groups SET group_types = '[]'::jsonb WHERE group_types IS NULL;
ALTER TABLE cipp_groups ALTER COLUMN group_types SET NOT NULL;

ALTER TABLE cipp_mfa ALTER COLUMN methods SET DEFAULT '[]'::jsonb;
UPDATE cipp_mfa SET methods = '[]'::jsonb WHERE methods IS NULL;
ALTER TABLE cipp_mfa ALTER COLUMN methods SET NOT NULL;

-- 4. The four unique constraints the sync's ON CONFLICT clauses need.
--    Matched by definition, not by name: production's are auto-named
--    (cipp_licenses_org_id_tenant_id_sku_key) and must not be duplicated.
DO $$ BEGIN
  IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'cipp_mfa'::regclass AND contype = 'u'
           AND pg_get_constraintdef(oid) = 'UNIQUE (org_id, tenant_id, upn)') THEN
    ALTER TABLE cipp_mfa ADD CONSTRAINT uq_cipp_mfa_org_tenant_upn UNIQUE (org_id, tenant_id, upn);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'cipp_groups'::regclass AND contype = 'u'
           AND pg_get_constraintdef(oid) = 'UNIQUE (org_id, tenant_id, group_id)') THEN
    ALTER TABLE cipp_groups ADD CONSTRAINT uq_cipp_groups_org_tenant_group UNIQUE (org_id, tenant_id, group_id);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'cipp_licenses'::regclass AND contype = 'u'
           AND pg_get_constraintdef(oid) = 'UNIQUE (org_id, tenant_id, sku)') THEN
    ALTER TABLE cipp_licenses ADD CONSTRAINT uq_cipp_licenses_org_tenant_sku UNIQUE (org_id, tenant_id, sku);
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'cipp_devices'::regclass AND contype = 'u'
           AND pg_get_constraintdef(oid) = 'UNIQUE (org_id, tenant_id, device_id)') THEN
    ALTER TABLE cipp_devices ADD CONSTRAINT uq_cipp_devices_org_tenant_device UNIQUE (org_id, tenant_id, device_id);
  END IF;
END $$;