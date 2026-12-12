-- #9900 A1a: columns of a run record that says why a slot did not run, and
-- which configuration-policy automation item a run belongs to.
--
-- skip_reason          — set on a `skipped` run only (AUTOMATION_RUN_SKIP_REASONS
--                        in packages/shared/src/constants/automationRunSkipReasons.ts);
--                        NULL on every other status.
-- devices_not_admitted — targeted devices a run left out because they were not
--                        admitted to a reviewed group; NULL where not counted.
-- config_item_key      — the stable key of the configuration-policy automation
--                        item the run belongs to; NULL on standalone runs and on
--                        runs recorded before the key existed.
--
-- Nullable, no default, no backfill: existing rows keep NULL, and adding a
-- nullable column without a default is a catalog-only change.
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS skip_reason varchar(64) NULL;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS devices_not_admitted integer NULL;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS config_item_key uuid NULL;
