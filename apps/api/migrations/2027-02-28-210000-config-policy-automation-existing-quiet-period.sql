-- 2027-02-28-210000: automations a configuration policy already has keep their rhythm (#13824).
--
-- config_policy_automations.quiet_period_minutes exists since
-- 2027-02-17-121000 with the default 60, and until this release nothing
-- applied it. This release applies it: a device runs an item at most once per
-- quiet period. An item made before was made without one, so with 60 it would
-- run less often after the upgrade (a schedule of every 15 minutes once an
-- hour, a second event within the hour not at all). This migration gives such
-- items 0: every trigger runs, as before.
--
-- Which items: quiet_period_minutes = 60 and at most one trigger row. Before
-- this release an item could not have more than one trigger, so an item with
-- several was made by code that already applies the period, and keeps its
-- value. So does every value other than 60: somebody chose it. The column
-- default stays 60, for new items. An item that gets a second trigger later
-- keeps its 0 until a person changes it in the form, which shows it.
--
--   * Organization-owned and partner-wide policies: both.
--   * Archived and inactive policies: like active ones, so an item keeps its
--     rhythm when its policy is activated again.
--   * Retired items (retired_at IS NOT NULL): also. They run nowhere, but
--     reverting a conversion makes the same row live again.
--   * Inherited links: a child policy without an automation link of its own
--     reads its parent's rows, so it follows the parent. A child's own link
--     (an override, a copy) has rows of its own, judged like any other.
--
-- The JSON mirror (config_policy_feature_links.inline_settings -> 'items')
-- gets the same value: each mirror item whose itemKey names a row changed here
-- has quietPeriodMinutes = 0 afterwards, whether or not it had the key before.
-- Mirror items that name no changed row are left as they are.
--
-- updated_at of the rows and links is not touched: nobody edited them. The
-- partner-export triggers on both tables do mark the configuration policies of
-- the owning organizations as changed, because the exported value
-- (quietPeriodMinutes) changed: a partner's next incremental export reads those
-- policies once more.
--
-- The writes need system scope (forced RLS) and the configuration-material
-- partner-export locks: partners exclusive, then their orgs, over every policy
-- whose rows or link are written, before the first write. The rows are read
-- once to know the owners and again under the locks, so a save that was in
-- flight is included. Counts are raised as NOTICEs.
--
-- Runs once, by the ledger (breeze_migrations). A second run right after the
-- first finds nothing and changes nothing. A second run LATER would not be a
-- no-op: an item made after the upgrade with one trigger and the default 60
-- looks exactly like an old one and would be set to 0. Do not replay this file
-- by hand on a database in use. The integration suite
-- (configPolicyAutomationExistingQuietPeriod.integration.test.ts) proves both.

SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  changed_rows uuid[];
  changed_links uuid[];
  lock_orgs uuid[];
  lock_partners uuid[];
  items_changed bigint;
  links_mirrored bigint;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  SELECT COALESCE(array_agg(a.id ORDER BY a.id), ARRAY[]::uuid[]),
         COALESCE(array_agg(DISTINCT a.feature_link_id ORDER BY a.feature_link_id), ARRAY[]::uuid[])
    INTO changed_rows, changed_links
    FROM config_policy_automations a
   WHERE a.quiet_period_minutes = 60
     AND (SELECT count(*) FROM config_policy_automation_triggers t WHERE t.automation_id = a.id) <= 1;

  SELECT COALESCE(array_agg(DISTINCT o.id ORDER BY o.id), ARRAY[]::uuid[])
    INTO lock_orgs
    FROM config_policy_feature_links l
    JOIN configuration_policies cp ON cp.id = l.config_policy_id
    JOIN organizations o
      ON o.id = cp.org_id OR (cp.org_id IS NULL AND o.partner_id = cp.partner_id)
   WHERE l.id = ANY(changed_links);
  SELECT COALESCE(array_agg(DISTINCT owners.partner_id ORDER BY owners.partner_id), ARRAY[]::uuid[])
    INTO lock_partners
    FROM (
      SELECT o.partner_id FROM organizations o WHERE o.id = ANY(lock_orgs)
      UNION
      SELECT cp.partner_id
        FROM config_policy_feature_links l
        JOIN configuration_policies cp ON cp.id = l.config_policy_id
       WHERE cp.org_id IS NULL
         AND l.id = ANY(changed_links)
    ) AS owners
   WHERE owners.partner_id IS NOT NULL;
  PERFORM public.breeze_partner_export_lock_partners_exclusive(lock_partners);
  PERFORM public.breeze_partner_export_lock_orgs_under_exclusive_partners(lock_orgs, lock_partners);

  -- Read again under the locks: a save that was in flight has committed by now,
  -- and it replaced its link's rows, so the ids read before name nothing. Only
  -- owners that are locked: any other owner had no such item at the first read,
  -- so what it has now was saved in between.
  SELECT COALESCE(array_agg(a.id ORDER BY a.id), ARRAY[]::uuid[]),
         COALESCE(array_agg(DISTINCT a.feature_link_id ORDER BY a.feature_link_id), ARRAY[]::uuid[])
    INTO changed_rows, changed_links
    FROM config_policy_automations a
    JOIN config_policy_feature_links l ON l.id = a.feature_link_id
    JOIN configuration_policies cp ON cp.id = l.config_policy_id
   WHERE a.quiet_period_minutes = 60
     AND (SELECT count(*) FROM config_policy_automation_triggers t WHERE t.automation_id = a.id) <= 1
     AND (cp.org_id = ANY(lock_orgs) OR (cp.org_id IS NULL AND cp.partner_id = ANY(lock_partners)));

  UPDATE config_policy_automations a
     SET quiet_period_minutes = 0
   WHERE a.id = ANY(changed_rows);
  GET DIAGNOSTICS items_changed = ROW_COUNT;

  UPDATE config_policy_feature_links l
     SET inline_settings = jsonb_set(l.inline_settings, '{items}', rebuilt.items)
    FROM (
      SELECT m.link_id,
             jsonb_agg(
               CASE WHEN owner_row.id = ANY(changed_rows)
                    THEN m.item || jsonb_build_object('quietPeriodMinutes', 0)
                    ELSE m.item END
               ORDER BY m.pos) AS items
        FROM (
          SELECT ml.id AS link_id, e.item, e.pos
            FROM config_policy_feature_links ml
           CROSS JOIN LATERAL jsonb_array_elements(CASE
                  WHEN jsonb_typeof(ml.inline_settings) = 'object'
                   AND jsonb_typeof(ml.inline_settings->'items') = 'array'
                  THEN ml.inline_settings->'items' ELSE '[]'::jsonb END)
                  WITH ORDINALITY AS e(item, pos)
           WHERE ml.id = ANY(changed_links)
        ) m
        -- The row the mirror item stands for: the live one with its key, else
        -- a retired one.
        LEFT JOIN LATERAL (
          SELECT a.id
            FROM config_policy_automations a
           WHERE a.feature_link_id = m.link_id
             AND jsonb_typeof(m.item) = 'object'
             AND jsonb_typeof(m.item->'itemKey') = 'string'
             -- The cast only after the pattern matched: the planner may order
             -- AND terms freely, and a non-uuid key must not abort the migration.
             AND a.item_key = CASE WHEN lower(m.item->>'itemKey') ~ uuid_re
                                   THEN lower(m.item->>'itemKey')::uuid END
           ORDER BY (a.retired_at IS NOT NULL), a.id
           LIMIT 1
        ) owner_row ON true
       GROUP BY m.link_id
    ) AS rebuilt
   WHERE l.id = rebuilt.link_id
     AND l.inline_settings->'items' IS DISTINCT FROM rebuilt.items;
  GET DIAGNOSTICS links_mirrored = ROW_COUNT;

  RAISE NOTICE 'config_policy_automation_quiet_period items_set_to_0=%', items_changed;
  RAISE NOTICE 'config_policy_automation_quiet_period links_mirrored=%', links_mirrored;
END $$;
