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

-- Runs of a partner-owned configuration policy (org_id NULL) are readable by
-- that partner's operators. SELECT only, and separate from the per-command
-- policies of 2026-07-02-automations-partner-ownership.sql, which stay as
-- they are: a partner reader cannot insert, update or delete these rows.
-- Policies on one table and command are OR-ed, so this only adds visibility.
ALTER TABLE automation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS automation_runs_partner_policy_select ON automation_runs;
CREATE POLICY automation_runs_partner_policy_select ON automation_runs FOR SELECT USING (
  automation_id IS NULL
  AND EXISTS (
    SELECT 1 FROM configuration_policies cp
     WHERE cp.id = automation_runs.config_policy_id
       AND cp.org_id IS NULL
       AND public.breeze_has_partner_access(cp.partner_id)
  )
);
