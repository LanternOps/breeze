-- 2027-02-17-121000: a config-policy automation item stores a trigger list (#13837).
--
-- One job, several triggers (#13824, contract C9). Each automation item gets a
-- list of triggers in a child table; each trigger has a stable `trigger_key`
-- that, like the item's `item_key` (2027-02-17-100200), survives the policy
-- save that deletes and re-inserts the item's rows: the save copies each
-- trigger's key from the item settings onto its re-inserted row.
--
-- In this release an item holds at most one trigger and the worker keeps
-- reading the legacy single-trigger columns (trigger_type, cron_expression,
-- timezone, event_type), which the save still writes from the first trigger.
--
--   1. config_policy_automations.quiet_period_minutes integer NOT NULL
--      DEFAULT 60, 0 to 1440: the per-device quiet period a later release
--      applies across an item's triggers.
--   2. config_policy_automations gets a unique index on (id, feature_link_id),
--      so a trigger row's copy of its item's feature_link_id is bound to the
--      item by a composite foreign key.
--   3. config_policy_automation_triggers: kind 'schedule' or 'event', the
--      schedule's cron and timezone or the event type, a sort order.
--      feature_link_id is the parent item's (composite FK, ON DELETE CASCADE),
--      so the RLS predicate and the partner-export trigger read the link
--      without joining through an item row a cascade may already have deleted.
--      The text columns are as wide as the legacy columns they are copied
--      from (cron 100, timezone 100, event type 200).
--   4. RLS, enabled and forced here: the parent-FK join every config_policy_*
--      child uses (2026-07-26-a-normalized-policy-tenant-integrity.sql), keyed
--      on feature_link_id, plus the SELECT-only partner-wide branch
--      (2026-10-05-110000-config-policy-partner-wide-select.sql).
--   5. The normalized policy-child partner-export triggers
--      (breeze_partner_export_normalized_policy_child, whose default branch
--      reads feature_link_id), so a trigger edit invalidates the partner export.
--   6. breeze_config_policy_automation_triggers_json(): an item's trigger list
--      as JSON, the shape the API reads. With no trigger rows it is the legacy
--      columns' single trigger (none for any trigger_type other than schedule
--      or event), keyed by the item's own item_key, so an item saved by code
--      that does not write trigger rows reads as its legacy trigger.
--   7. The canonical partner-export projection serializes `quietPeriodMinutes`
--      and `triggers` in the automation branch. Fix-forward: the whole body of
--      breeze_partner_export_policy_settings_pre_patch from
--      2027-02-17-100200-config-policy-automation-item-key.sql, the currently
--      authoritative definition, copied verbatim except the automation branch.
--      The trailing REVOKE/GRANT block is re-emitted because CREATE OR REPLACE
--      resets ACLs.
--   8. Backfill (data section): one trigger row per live item (retired_at IS
--      NULL) whose trigger_type is 'schedule' or 'event' and that has no
--      trigger row yet, copied from the legacy columns with a new key; none
--      for 'manual' or any other trigger_type. Then every item of a link's
--      JSON mirror (config_policy_feature_links.inline_settings -> 'items')
--      that has no `triggers` and whose `itemKey` names a live row of that
--      link gets `triggers` from step 6, so the mirror carries the same keys.
--      A mirror item with no matching live row is left alone and counted.
--
-- Tenancy: the new table has no org_id and no partner_id. It is owned through
-- feature_link_id -> config_policy_feature_links -> configuration_policies
-- (org_id XOR partner_id), like config_policy_automations, so no cascade,
-- merge or export-policy registry entry changes (those registries key on
-- org_id). Deleting a policy, a link or an item row deletes its triggers through
-- the foreign keys.
--
-- The data section writes rows, so it elects system scope before its first
-- read, then takes the configuration-material partner-export locks (partners
-- exclusive, then their orgs) over every policy whose rows or link it writes.
-- Counts are raised as NOTICEs.
--
-- Idempotent: IF NOT EXISTS, DROP ... IF EXISTS before CREATE, CREATE OR
-- REPLACE; the backfill inserts only for items with no trigger row and
-- mirrors only items with no `triggers`, so a re-run reports 0 and 0. The
-- integration suite (configPolicyAutomationTriggers.integration.test.ts)
-- replays the data section, never the functions.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.config_policy_automations
  ADD COLUMN IF NOT EXISTS quiet_period_minutes integer NOT NULL DEFAULT 60;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'config_policy_automations_quiet_period_check'
       AND conrelid = 'public.config_policy_automations'::regclass
  ) THEN
    ALTER TABLE public.config_policy_automations
      ADD CONSTRAINT config_policy_automations_quiet_period_check
      CHECK (quiet_period_minutes BETWEEN 0 AND 1440);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS config_policy_automations_id_feature_link_uq
  ON public.config_policy_automations (id, feature_link_id);

CREATE TABLE IF NOT EXISTS public.config_policy_automation_triggers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id   uuid NOT NULL,
  feature_link_id uuid NOT NULL,
  trigger_key     uuid NOT NULL,
  kind            varchar(16) NOT NULL,
  cron_expression varchar(100),
  timezone        varchar(100),
  event_type      varchar(200),
  sort_order      integer NOT NULL DEFAULT 0,
  created_at      timestamp NOT NULL DEFAULT now(),
  updated_at      timestamp NOT NULL DEFAULT now(),
  CONSTRAINT config_policy_automation_triggers_kind_check CHECK (kind IN ('schedule', 'event')),
  CONSTRAINT config_policy_automation_triggers_automation_fk
    FOREIGN KEY (automation_id, feature_link_id)
    REFERENCES public.config_policy_automations (id, feature_link_id) ON DELETE CASCADE,
  CONSTRAINT config_policy_automation_triggers_key_uq UNIQUE (automation_id, trigger_key)
);

CREATE INDEX IF NOT EXISTS config_policy_automation_triggers_kind_event_idx
  ON public.config_policy_automation_triggers (kind, event_type);
CREATE INDEX IF NOT EXISTS config_policy_automation_triggers_feature_link_idx
  ON public.config_policy_automation_triggers (feature_link_id);

ALTER TABLE public.config_policy_automation_triggers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.config_policy_automation_triggers FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  predicate constant text :=
    'EXISTS (SELECT 1 FROM configuration_policies policy WHERE policy.id = '
    || '(SELECT link.config_policy_id FROM config_policy_feature_links link '
    || 'WHERE link.id = config_policy_automation_triggers.feature_link_id) AND '
    || '(breeze_has_org_access(policy.org_id) OR breeze_has_partner_access(policy.partner_id)))';
BEGIN
  DROP POLICY IF EXISTS breeze_parent_select ON public.config_policy_automation_triggers;
  DROP POLICY IF EXISTS breeze_parent_insert ON public.config_policy_automation_triggers;
  DROP POLICY IF EXISTS breeze_parent_update ON public.config_policy_automation_triggers;
  DROP POLICY IF EXISTS breeze_parent_delete ON public.config_policy_automation_triggers;
  EXECUTE format('CREATE POLICY breeze_parent_select ON public.config_policy_automation_triggers FOR SELECT USING (%s)', predicate);
  EXECUTE format('CREATE POLICY breeze_parent_insert ON public.config_policy_automation_triggers FOR INSERT WITH CHECK (%s)', predicate);
  EXECUTE format('CREATE POLICY breeze_parent_update ON public.config_policy_automation_triggers FOR UPDATE USING (%s) WITH CHECK (%s)', predicate, predicate);
  EXECUTE format('CREATE POLICY breeze_parent_delete ON public.config_policy_automation_triggers FOR DELETE USING (%s)', predicate);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.config_policy_automation_triggers TO breeze_app;
  END IF;
END $$;

DROP POLICY IF EXISTS config_policy_automation_triggers_partner_wide_select ON public.config_policy_automation_triggers;
CREATE POLICY config_policy_automation_triggers_partner_wide_select
  ON public.config_policy_automation_triggers
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.config_policy_feature_links fl
      JOIN public.configuration_policies cp ON cp.id = fl.config_policy_id
      WHERE fl.id = config_policy_automation_triggers.feature_link_id
        AND cp.org_id IS NULL
        AND cp.partner_id = public.breeze_current_partner_id()
    )
  );

DROP TRIGGER IF EXISTS breeze_partner_export_normalized_insert ON public.config_policy_automation_triggers;
CREATE TRIGGER breeze_partner_export_normalized_insert AFTER INSERT ON public.config_policy_automation_triggers
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.breeze_partner_export_normalized_policy_child();
DROP TRIGGER IF EXISTS breeze_partner_export_normalized_update ON public.config_policy_automation_triggers;
CREATE TRIGGER breeze_partner_export_normalized_update AFTER UPDATE ON public.config_policy_automation_triggers
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.breeze_partner_export_normalized_policy_child();
DROP TRIGGER IF EXISTS breeze_partner_export_normalized_delete ON public.config_policy_automation_triggers;
CREATE TRIGGER breeze_partner_export_normalized_delete AFTER DELETE ON public.config_policy_automation_triggers
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT
  EXECUTE FUNCTION public.breeze_partner_export_normalized_policy_child();

-- An item's trigger list, as the API reads it (services/configPolicyAutomationTriggers.ts
-- keeps the same rule in TypeScript): its trigger rows by sort order, else the
-- legacy columns' single trigger keyed by the item's item_key.
CREATE OR REPLACE FUNCTION public.breeze_config_policy_automation_triggers_json(
  p_automation_id uuid,
  p_item_key uuid,
  p_trigger_type text,
  p_cron_expression text,
  p_timezone text,
  p_event_type text
)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT COALESCE(
    (SELECT jsonb_agg(CASE t.kind
              WHEN 'schedule' THEN jsonb_build_object('id', t.trigger_key, 'kind', 'schedule',
                'cron', t.cron_expression, 'timezone', t.timezone)
              ELSE jsonb_build_object('id', t.trigger_key, 'kind', t.kind, 'eventType', t.event_type)
            END ORDER BY t.sort_order, t.id)
       FROM public.config_policy_automation_triggers t
      WHERE t.automation_id = p_automation_id),
    CASE p_trigger_type
      WHEN 'schedule' THEN jsonb_build_array(jsonb_build_object('id', p_item_key, 'kind', 'schedule',
        'cron', p_cron_expression, 'timezone', COALESCE(NULLIF(p_timezone, ''), 'UTC')))
      WHEN 'event' THEN jsonb_build_array(jsonb_build_object('id', p_item_key, 'kind', 'event',
        'eventType', p_event_type))
      ELSE '[]'::jsonb
    END
  );
$$;

REVOKE ALL ON FUNCTION public.breeze_config_policy_automation_triggers_json(uuid, uuid, text, text, text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_config_policy_automation_triggers_json(uuid, uuid, text, text, text, text) TO breeze_app;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.breeze_partner_export_policy_settings_pre_patch(
  link_id uuid,
  feature_type text,
  mirror jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE result jsonb;
BEGIN
  CASE feature_type
    WHEN 'alert_rule' THEN
      SELECT jsonb_build_object('items', COALESCE(jsonb_agg(jsonb_build_object(
        'name', name, 'severity', severity, 'conditions', conditions,
        'cooldownMinutes', cooldown_minutes, 'autoResolve', auto_resolve,
        'autoResolveConditions', auto_resolve_conditions,
        'titleTemplate', title_template, 'messageTemplate', message_template,
        'sortOrder', sort_order
      ) ORDER BY sort_order, id), '[]'::jsonb)) INTO result
      FROM public.config_policy_alert_rules WHERE feature_link_id = link_id;
    WHEN 'automation' THEN
      SELECT jsonb_build_object('items', COALESCE(jsonb_agg(jsonb_build_object(
        'name', a.name, 'enabled', a.enabled, 'triggerType', a.trigger_type,
        'cronExpression', a.cron_expression, 'timezone', a.timezone,
        'eventType', a.event_type, 'actions', a.actions, 'onFailure', a.on_failure,
        'sortOrder', a.sort_order, 'itemKey', a.item_key,
        'quietPeriodMinutes', a.quiet_period_minutes,
        'triggers', public.breeze_config_policy_automation_triggers_json(
          a.id, a.item_key, a.trigger_type, a.cron_expression, a.timezone, a.event_type)
      ) ORDER BY a.sort_order, a.id), '[]'::jsonb)) INTO result
      FROM public.config_policy_automations a WHERE a.feature_link_id = link_id;
    WHEN 'compliance' THEN
      SELECT jsonb_build_object('items', COALESCE(jsonb_agg(jsonb_build_object(
        'name', name, 'rules', rules, 'enforcementLevel', enforcement_level,
        'checkIntervalMinutes', check_interval_minutes,
        'remediationScriptId', remediation_script_id, 'sortOrder', sort_order
      ) ORDER BY sort_order, id), '[]'::jsonb)) INTO result
      FROM public.config_policy_compliance_rules WHERE feature_link_id = link_id;
    WHEN 'patch' THEN
      SELECT jsonb_build_object(
        'sources', settings.sources,
        'scheduleFrequency', settings.schedule_frequency,
        'scheduleTime', settings.schedule_time,
        'scheduleDayOfWeek', settings.schedule_day_of_week,
        'scheduleDayOfMonth', settings.schedule_day_of_month,
        'offlineBehavior', settings.offline_behavior,
        'rebootPolicy', settings.reboot_policy,
        'rebootDelayMinutes', settings.reboot_delay_minutes,
        'rebootAllowDeferral', settings.reboot_allow_deferral,
        'rebootMaxDeferrals', settings.reboot_max_deferrals,
        'rebootDeferralMinutes', settings.reboot_deferral_minutes,
        'rebootPromptTitle', settings.reboot_prompt_title,
        'rebootPromptBody', settings.reboot_prompt_body,
        'rebootPromptButton', settings.reboot_prompt_button,
        'exclusiveWindowsUpdate', settings.exclusive_windows_update
      ) INTO result FROM public.config_policy_patch_settings settings
      WHERE settings.feature_link_id = link_id;
    WHEN 'maintenance' THEN
      SELECT jsonb_build_object(
        'recurrence', recurrence, 'durationHours', duration_hours, 'timezone', timezone,
        'windowStart', window_start, 'suppressAlerts', suppress_alerts,
        'dayOfWeek', day_of_week, 'dayOfMonth', day_of_month,
        'suppressPatching', suppress_patching, 'suppressAutomations', suppress_automations,
        'suppressScripts', suppress_scripts, 'rebootIfPending', reboot_if_pending,
        'notifyBeforeMinutes', notify_before_minutes, 'notifyOnStart', notify_on_start,
        'notifyOnEnd', notify_on_end
      ) INTO result FROM public.config_policy_maintenance_settings WHERE feature_link_id = link_id;
    WHEN 'event_log' THEN
      SELECT jsonb_build_object(
        'retentionDays', retention_days, 'maxEventsPerCycle', max_events_per_cycle,
        'collectCategories', collect_categories, 'minimumLevel', minimum_level,
        'collectionIntervalMinutes', collection_interval_minutes,
        'applicationProviders', application_providers,
        'rateLimitPerHour', rate_limit_per_hour
      ) INTO result FROM public.config_policy_event_log_settings WHERE feature_link_id = link_id;
    WHEN 'sensitive_data' THEN
      SELECT jsonb_build_object(
        'detectionClasses', detection_classes, 'includePaths', include_paths,
        'excludePaths', exclude_paths, 'fileTypes', file_types,
        'maxFileSizeBytes', max_file_size_bytes, 'workers', workers,
        'timeoutSeconds', timeout_seconds, 'suppressPatternIds', suppress_pattern_ids,
        'scheduleType', schedule_type, 'intervalMinutes', interval_minutes,
        'cron', cron, 'timezone', timezone
      ) INTO result FROM public.config_policy_sensitive_data_settings WHERE feature_link_id = link_id;
    WHEN 'monitoring' THEN
      -- Canonical 2-key shape. Alert rules are owned by the alert_rule feature
      -- link as of this migration; the monitoring feature carries only the
      -- agent-side watch configuration.
      SELECT jsonb_build_object(
        'checkIntervalSeconds', settings.check_interval_seconds,
        'watches', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'watchType', watch_type, 'name', name, 'displayName', display_name,
          'enabled', enabled, 'alertOnStop', alert_on_stop,
          'alertAfterConsecutiveFailures', alert_after_consecutive_failures,
          'alertSeverity', alert_severity, 'cpuThresholdPercent', cpu_threshold_percent,
          'memoryThresholdMb', memory_threshold_mb,
          'thresholdDurationSeconds', threshold_duration_seconds,
          'autoRestart', auto_restart, 'maxRestartAttempts', max_restart_attempts,
          'restartCooldownSeconds', restart_cooldown_seconds
        ) ORDER BY sort_order, id) FROM public.config_policy_monitoring_watches
          WHERE settings_id = settings.id), '[]'::jsonb)
      ) INTO result FROM public.config_policy_monitoring_settings settings
      WHERE settings.feature_link_id = link_id;
    WHEN 'backup' THEN
      SELECT jsonb_strip_nulls(jsonb_build_object(
        'schedule', schedule, 'retention', retention, 'paths', paths,
        'backupMode', backup_mode, 'targets', targets,
        'backupProfileId', backup_profile_id,
        'destinationConfigId', destination_config_id
      )) INTO result FROM public.config_policy_backup_settings WHERE feature_link_id = link_id;
    WHEN 'remote_access' THEN
      SELECT COALESCE(mirror, '{}'::jsonb) || jsonb_build_object(
        'sessionPromptMode', session_prompt_mode,
        'consentUnavailableBehavior', consent_unavailable_behavior,
        'notifyOnSessionEnd', notify_on_session_end,
        'showActiveIndicator', show_active_indicator,
        'technicianIdentityLevel', technician_identity_level,
        'allowUserEndSession', allow_user_end_session
      ) INTO result FROM public.config_policy_remote_access_settings WHERE feature_link_id = link_id;
    WHEN 'onedrive_helper' THEN
      SELECT jsonb_build_object(
        'silentAccountConfig', settings.silent_account_config,
        'filesOnDemand', settings.files_on_demand,
        'kfmSilentOptIn', settings.kfm_silent_opt_in,
        'kfmFolders', settings.kfm_folders,
        'kfmBlockOptOut', settings.kfm_block_opt_out,
        'tenantAssociationId', settings.tenant_association_id,
        'restartOnChange', settings.restart_on_change,
        'libraries', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'libraryId', library_id, 'displayName', display_name, 'siteUrl', site_url,
          'siteId', site_id, 'webId', web_id, 'listId', list_id,
          'targetingMode', targeting_mode, 'groupId', group_id, 'groupName', group_name,
          'hiveScope', hive_scope, 'enabled', enabled
        ) ORDER BY sort_order, id) FROM public.config_policy_onedrive_libraries
          WHERE settings_id = settings.id), '[]'::jsonb)
      ) INTO result FROM public.config_policy_onedrive_settings settings
      WHERE settings.feature_link_id = link_id;
    ELSE result := NULL;
  END CASE;
  RETURN COALESCE(result, mirror);
END;
$$;

REVOKE ALL ON FUNCTION public.breeze_partner_export_policy_settings_pre_patch(uuid, text, jsonb) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_partner_export_policy_settings_pre_patch(uuid, text, jsonb) TO breeze_app;
  END IF;
END $$;


-- @data-section-start
SELECT set_config('breeze.scope', 'system', true);

DO $$
DECLARE
  uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  candidate_rows uuid[];
  mirror_links uuid[];
  lock_orgs uuid[];
  lock_partners uuid[];
  triggers_inserted bigint;
  links_mirrored bigint;
  items_unmatched bigint;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  -- Live schedule and event items with no trigger row yet.
  SELECT COALESCE(array_agg(a.id ORDER BY a.id), ARRAY[]::uuid[])
    INTO candidate_rows
    FROM config_policy_automations a
   WHERE a.retired_at IS NULL
     AND a.trigger_type IN ('schedule', 'event')
     AND NOT EXISTS (SELECT 1 FROM config_policy_automation_triggers t WHERE t.automation_id = a.id);

  -- Automation links whose mirror has an item without `triggers` that names
  -- one of the link's live rows by itemKey. The CASE guards keep
  -- jsonb_array_elements off a non-array whatever order the planner
  -- evaluates the quals in.
  SELECT COALESCE(array_agg(l.id ORDER BY l.id), ARRAY[]::uuid[])
    INTO mirror_links
    FROM config_policy_feature_links l
   WHERE l.feature_type = 'automation'
     AND EXISTS (
       SELECT 1
         FROM jsonb_array_elements(CASE
                WHEN jsonb_typeof(l.inline_settings) = 'object'
                 AND jsonb_typeof(l.inline_settings->'items') = 'array'
                THEN l.inline_settings->'items' ELSE '[]'::jsonb END) AS e(item)
         JOIN config_policy_automations a
           ON a.feature_link_id = l.id
          AND a.retired_at IS NULL
          AND jsonb_typeof(e.item) = 'object'
          AND jsonb_typeof(e.item->'itemKey') = 'string'
          -- The cast only after the pattern matched: the planner may order
          -- AND terms freely, and a non-uuid key must not abort the migration.
          AND a.item_key = CASE WHEN lower(e.item->>'itemKey') ~ uuid_re
                                THEN lower(e.item->>'itemKey')::uuid END
        WHERE NOT (e.item ? 'triggers')
     );

  -- Configuration-family partner-export pre-locks (#5912): partners
  -- exclusive, then their orgs, before the first write. The set covers every
  -- link either write below touches.
  SELECT COALESCE(array_agg(DISTINCT o.id ORDER BY o.id), ARRAY[]::uuid[])
    INTO lock_orgs
    FROM config_policy_feature_links l
    JOIN configuration_policies cp ON cp.id = l.config_policy_id
    JOIN organizations o
      ON o.id = cp.org_id OR (cp.org_id IS NULL AND o.partner_id = cp.partner_id)
   WHERE l.id = ANY(mirror_links)
      OR l.id IN (SELECT a.feature_link_id FROM config_policy_automations a WHERE a.id = ANY(candidate_rows));
  SELECT COALESCE(array_agg(DISTINCT owners.partner_id ORDER BY owners.partner_id), ARRAY[]::uuid[])
    INTO lock_partners
    FROM (
      SELECT o.partner_id FROM organizations o WHERE o.id = ANY(lock_orgs)
      UNION
      SELECT cp.partner_id
        FROM config_policy_feature_links l
        JOIN configuration_policies cp ON cp.id = l.config_policy_id
       WHERE cp.org_id IS NULL
         AND (l.id = ANY(mirror_links)
              OR l.id IN (SELECT a.feature_link_id FROM config_policy_automations a WHERE a.id = ANY(candidate_rows)))
    ) AS owners
   WHERE owners.partner_id IS NOT NULL;
  PERFORM public.breeze_partner_export_lock_partners_exclusive(lock_partners);
  PERFORM public.breeze_partner_export_lock_orgs_under_exclusive_partners(lock_orgs, lock_partners);

  INSERT INTO config_policy_automation_triggers
    (automation_id, feature_link_id, trigger_key, kind, cron_expression, timezone, event_type, sort_order)
  SELECT a.id, a.feature_link_id, gen_random_uuid(), a.trigger_type,
         CASE WHEN a.trigger_type = 'schedule' THEN a.cron_expression END,
         CASE WHEN a.trigger_type = 'schedule' THEN COALESCE(NULLIF(a.timezone, ''), 'UTC') END,
         CASE WHEN a.trigger_type = 'event' THEN a.event_type END,
         0
    FROM config_policy_automations a
   WHERE a.id = ANY(candidate_rows);
  GET DIAGNOSTICS triggers_inserted = ROW_COUNT;

  UPDATE config_policy_feature_links l
     SET inline_settings = jsonb_set(l.inline_settings, '{items}', rebuilt.items)
    FROM (
      SELECT m.link_id,
             jsonb_agg(
               CASE WHEN a.id IS NOT NULL AND NOT (m.item ? 'triggers')
                    THEN m.item || jsonb_build_object('triggers',
                           public.breeze_config_policy_automation_triggers_json(
                             a.id, a.item_key, a.trigger_type, a.cron_expression, a.timezone, a.event_type))
                    ELSE m.item END
               ORDER BY m.pos) AS items
        FROM (
          SELECT ml.id AS link_id, e.item, e.pos
            FROM config_policy_feature_links ml
           CROSS JOIN LATERAL jsonb_array_elements(CASE
                  WHEN jsonb_typeof(ml.inline_settings->'items') = 'array'
                  THEN ml.inline_settings->'items' ELSE '[]'::jsonb END)
                  WITH ORDINALITY AS e(item, pos)
           WHERE ml.id = ANY(mirror_links)
        ) m
        LEFT JOIN config_policy_automations a
          ON a.feature_link_id = m.link_id
         AND a.retired_at IS NULL
         AND jsonb_typeof(m.item) = 'object'
         AND jsonb_typeof(m.item->'itemKey') = 'string'
         -- The cast only after the pattern matched: the planner may order
         -- AND terms freely, and a non-uuid key must not abort the migration.
         AND a.item_key = CASE WHEN lower(m.item->>'itemKey') ~ uuid_re
                               THEN lower(m.item->>'itemKey')::uuid END
       GROUP BY m.link_id
    ) AS rebuilt
   WHERE l.id = rebuilt.link_id;
  GET DIAGNOSTICS links_mirrored = ROW_COUNT;

  -- Mirror items still without `triggers` (no live row carries their key):
  -- left alone; the next save of the link writes them.
  SELECT count(*)
    INTO items_unmatched
    FROM config_policy_feature_links l
   CROSS JOIN LATERAL jsonb_array_elements(CASE
          WHEN jsonb_typeof(l.inline_settings) = 'object'
           AND jsonb_typeof(l.inline_settings->'items') = 'array'
          THEN l.inline_settings->'items' ELSE '[]'::jsonb END) AS e(item)
   WHERE l.feature_type = 'automation'
     AND jsonb_typeof(e.item) = 'object'
     AND NOT (e.item ? 'triggers');

  RAISE NOTICE 'config_policy_automation_triggers triggers_inserted=%', triggers_inserted;
  RAISE NOTICE 'config_policy_automation_triggers links_mirrored=%', links_mirrored;
  RAISE NOTICE 'config_policy_automation_triggers mirror_items_unmatched=%', items_unmatched;
END $$;
-- @data-section-end
