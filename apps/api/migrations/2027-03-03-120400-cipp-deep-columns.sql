-- The cipp_devices / cipp_licenses tables were first created by the
-- cipp-foundation migration (2026-12-24), before the current
-- 2027-03-03-120000-cipp-native.sql ran its CREATE TABLE IF NOT EXISTS
-- with the full column set. The live tables therefore lack the columns
-- the deep-sync INSERTs write. Add them idempotently.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE cipp_devices ADD COLUMN IF NOT EXISTS os_version varchar(255);
ALTER TABLE cipp_devices ADD COLUMN IF NOT EXISTS model varchar(255);
ALTER TABLE cipp_devices ADD COLUMN IF NOT EXISTS manufacturer varchar(255);
ALTER TABLE cipp_devices ADD COLUMN IF NOT EXISTS enrollment_state varchar(50);

ALTER TABLE cipp_licenses ADD COLUMN IF NOT EXISTS sku_part_number varchar(255);
