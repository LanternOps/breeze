-- 2027-02-17-100200: a stable key for every config-policy automation item (#13827).
--
-- A policy save deletes a link's live config_policy_automations rows and
-- inserts them again, so a row id does not survive an edit. item_key does:
-- the save copies each item's `itemKey` from the settings onto its re-inserted
-- row and mints one for a new item (services/configurationPolicy.ts), so run
-- history and triggers can key on the item across saves.
--
--   1. config_policy_automations.item_key uuid NOT NULL DEFAULT
--      gen_random_uuid(). A legacy replica's save during the rolling deploy
--      inserts rows without the column, so they take the default: that item
--      gets a new key once and its history starts again.
--   2. Backfill (data section): every row without a key gets one, retired rows
--      too. Each live row's key is then written into its link's JSON mirror
--      (config_policy_feature_links.inline_settings -> 'items'), one jsonb_set
--      per item. The save inserts item i of the mirror with sort_order =
--      item.sortOrder ?? i, so mirror item i is the live row ranked i by
--      (sort_order, id). A link is written only when that mapping is certain:
--      as many live rows as mirror items, every item an object whose name and
--      effective sortOrder equal its row's, and no two live rows sharing a
--      sort_order and name. Any other link is counted as skipped and left
--      alone (its ids are raised, the first 50); the next save writes its
--      keys. In a written link every mirror item takes its row's key, so the
--      mirror and the rows never disagree.
--   3. The canonical partner-export projection serializes `itemKey` in the
--      automation branch. Fix-forward per the never-edit-a-shipped-migration
--      rule: the whole body of breeze_partner_export_policy_settings_pre_patch
--      from 2027-01-28-100000-maintenance-window-day.sql, the currently
--      authoritative definition, copied verbatim with only
--      `'itemKey', item_key` added to the 'automation' branch. The trailing
--      REVOKE/GRANT block is re-emitted because CREATE OR REPLACE resets ACLs.
--
-- Tenancy: config_policy_automations has no org_id and no partner_id; it is
-- owned through feature_link_id -> config_policy_feature_links ->
-- configuration_policies (org_id XOR partner_id), so no RLS, cascade, merge
-- or export-policy registry entry changes (those registries key on org_id).
--
-- The data section writes rows, so it elects system scope before its first
-- read, then takes the configuration-material partner-export locks (partners
-- exclusive, then their orgs) over every policy whose rows or link it writes:
-- the policy's own org, or every org of its partner for a partner-wide
-- policy, those orgs' partners and the partner-wide policy's own partner.
-- Counts are raised as NOTICEs.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE, and the backfill
-- matches only rows without a key and mirror items without one, so a re-run
-- reports 0 rows keyed and 0 links mirrored. The integration suite
-- (configPolicyAutomationItemKey.integration.test.ts) replays the data
-- section and the tail, never the function.

ALTER TABLE config_policy_automations ADD COLUMN IF NOT EXISTS item_key uuid;
ALTER TABLE config_policy_automations ALTER COLUMN item_key SET DEFAULT gen_random_uuid();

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
        'name', name, 'enabled', enabled, 'triggerType', trigger_type,
        'cronExpression', cron_expression, 'timezone', timezone,
        'eventType', event_type, 'actions', actions, 'onFailure', on_failure,
        'sortOrder', sort_order, 'itemKey', item_key
      ) ORDER BY sort_order, id), '[]'::jsonb)) INTO result
      FROM public.config_policy_automations WHERE feature_link_id = link_id;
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
  candidate_links uuid[];
  mirror_links uuid[];
  lock_orgs uuid[];
  lock_partners uuid[];
  rows_keyed bigint;
  links_mirrored bigint;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  -- Automation links whose mirror has an item without a well-formed key. The
  -- CASE guards keep jsonb_array_elements off a non-array whatever order the
  -- planner evaluates the quals in.
  SELECT COALESCE(array_agg(l.id ORDER BY l.id), ARRAY[]::uuid[])
    INTO candidate_links
    FROM config_policy_feature_links l
   WHERE l.feature_type = 'automation'
     AND EXISTS (
       SELECT 1
         FROM jsonb_array_elements(CASE
                WHEN jsonb_typeof(l.inline_settings) = 'object'
                 AND jsonb_typeof(l.inline_settings->'items') = 'array'
                THEN l.inline_settings->'items' ELSE '[]'::jsonb END) AS e(item)
        WHERE NOT COALESCE(
          jsonb_typeof(e.item) = 'object'
          AND jsonb_typeof(e.item->'itemKey') = 'string'
          AND lower(e.item->>'itemKey') ~ uuid_re,
          false)
     );

  -- Of those, the links whose mirror item i is certainly live row i.
  SELECT COALESCE(array_agg(l.id ORDER BY l.id), ARRAY[]::uuid[])
    INTO mirror_links
    FROM config_policy_feature_links l
   WHERE l.id = ANY(candidate_links)
     AND (CASE WHEN jsonb_typeof(l.inline_settings->'items') = 'array'
               THEN jsonb_array_length(l.inline_settings->'items') END)
         = (SELECT count(*) FROM config_policy_automations a
             WHERE a.feature_link_id = l.id AND a.retired_at IS NULL)
     AND NOT EXISTS (
       SELECT 1
         FROM jsonb_array_elements(CASE
                WHEN jsonb_typeof(l.inline_settings->'items') = 'array'
                THEN l.inline_settings->'items' ELSE '[]'::jsonb END)
                WITH ORDINALITY AS m(item, pos)
         LEFT JOIN (
           SELECT a.name, a.sort_order,
                  row_number() OVER (ORDER BY a.sort_order, a.id) AS pos
             FROM config_policy_automations a
            WHERE a.feature_link_id = l.id AND a.retired_at IS NULL
         ) r ON r.pos = m.pos
        WHERE r.pos IS NULL
           OR jsonb_typeof(m.item) IS DISTINCT FROM 'object'
           OR COALESCE(m.item->>'name', 'Automation ' || m.pos) IS DISTINCT FROM r.name
           OR (CASE WHEN jsonb_typeof(m.item->'sortOrder') = 'number'
                    THEN (m.item->>'sortOrder')::numeric
                    ELSE m.pos - 1 END) IS DISTINCT FROM r.sort_order::numeric
     )
     AND NOT EXISTS (
       SELECT 1
         FROM config_policy_automations a
        WHERE a.feature_link_id = l.id AND a.retired_at IS NULL
        GROUP BY a.sort_order, a.name
       HAVING count(*) > 1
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
      OR l.id IN (SELECT a.feature_link_id FROM config_policy_automations a WHERE a.item_key IS NULL);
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
              OR l.id IN (SELECT a.feature_link_id FROM config_policy_automations a WHERE a.item_key IS NULL))
    ) AS owners
   WHERE owners.partner_id IS NOT NULL;
  PERFORM public.breeze_partner_export_lock_partners_exclusive(lock_partners);
  PERFORM public.breeze_partner_export_lock_orgs_under_exclusive_partners(lock_orgs, lock_partners);

  UPDATE config_policy_automations
     SET item_key = gen_random_uuid()
   WHERE item_key IS NULL;
  GET DIAGNOSTICS rows_keyed = ROW_COUNT;

  UPDATE config_policy_feature_links l
     SET inline_settings = jsonb_set(l.inline_settings, '{items}', keyed.items)
    FROM (
      SELECT m.link_id,
             jsonb_agg(
               jsonb_set(m.item, '{itemKey}', to_jsonb(r.item_key::text))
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
        JOIN (
          SELECT a.feature_link_id, a.item_key,
                 row_number() OVER (PARTITION BY a.feature_link_id ORDER BY a.sort_order, a.id) AS pos
            FROM config_policy_automations a
           WHERE a.feature_link_id = ANY(mirror_links) AND a.retired_at IS NULL
        ) r ON r.feature_link_id = m.link_id AND r.pos = m.pos
       GROUP BY m.link_id
    ) AS keyed
   WHERE l.id = keyed.link_id;
  GET DIAGNOSTICS links_mirrored = ROW_COUNT;

  RAISE NOTICE 'config_policy_automation_item_key rows_keyed=%', rows_keyed;
  RAISE NOTICE 'config_policy_automation_item_key links_mirrored=%', links_mirrored;
  RAISE NOTICE 'config_policy_automation_item_key links_skipped=%',
    cardinality(candidate_links) - cardinality(mirror_links);
  IF cardinality(candidate_links) > cardinality(mirror_links) THEN
    RAISE NOTICE 'config_policy_automation_item_key skipped link ids (first 50): %',
      (SELECT array_agg(id ORDER BY id) FROM (
        SELECT id FROM unnest(candidate_links) AS c(id)
         WHERE NOT (id = ANY(mirror_links))
         ORDER BY id LIMIT 50) AS skipped);
  END IF;
END $$;
-- @data-section-end

ALTER TABLE config_policy_automations ALTER COLUMN item_key SET NOT NULL;
