-- #13838 (feature #13824 B1b, contract C10): which trigger of a
-- configuration-policy automation item created a run.
--
-- trigger_kind — schedule | event | webhook | manual; NULL on runs recorded
--                before this column existed and on standalone runs, whose
--                trigger is read from `triggered_by` as before.
-- trigger_key  — the trigger's stable key (config_policy_automation_triggers
--                .trigger_key, or the item's own key for an item read as its
--                legacy single trigger); NULL where trigger_kind is NULL.
--
-- Nullable, no default, no backfill: existing rows keep NULL, and adding a
-- nullable column without a default is a catalog-only change.
-- automation_runs has no org_id and is in neither the org cascade list nor
-- the tenant export policy, so nothing else is registered.
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS trigger_kind varchar(16) NULL;
ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS trigger_key uuid NULL;
