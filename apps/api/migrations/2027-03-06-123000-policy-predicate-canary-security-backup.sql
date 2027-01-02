-- Adds the security, backup, privilege elevation, patch and policy compliance,
-- AI agent run and software inventory state tables to the list the start-up
-- policy pass converts.
--
-- breeze_policy_predicate_canary_tables() is redefined with the tables of
-- 2027-03-05-160500 plus these ten and the metric_rollups tree. It returns each
-- only if it exists, without duplicates, ordered by name, never NULL, and takes
-- no lock on the partitions it reads.
--
-- Converts nothing when applied: the start-up pass converts the listed tables.
-- Writes no rows. Idempotent: CREATE OR REPLACE.

SELECT set_config('breeze.scope', 'system', true);

CREATE OR REPLACE FUNCTION public.breeze_policy_predicate_canary_tables()
RETURNS regclass[]
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  WITH RECURSIVE tree(rel) AS (
    SELECT pg_catalog.to_regclass('public.metric_rollups')
    UNION
    SELECT i.inhrelid::regclass
      FROM pg_catalog.pg_inherits i
      JOIN tree ON i.inhparent = tree.rel::oid
  ),
  listed(rel) AS (
    SELECT pg_catalog.to_regclass(root)
      FROM unnest(ARRAY[
        'public.devices',
        'public.device_metrics',
        'public.audit_logs',
        'public.device_event_logs',
        'public.snmp_metrics',
        'public.software_inventory',
        'public.device_custom_field_values',
        'public.organizations',
        'public.device_patches',
        'public.discovered_assets',
        'public.snmp_devices',
        'public.network_monitors',
        'public.discovery_jobs',
        'public.discovery_profiles',
        'public.sites',
        'public.alerts',
        'public.tickets',
        'public.device_vulnerabilities',
        'public.device_hardware',
        'public.device_network',
        'public.device_group_memberships',
        'public.remote_sessions',
        'public.security_status',
        'public.script_executions',
        'public.device_reliability',
        'public.user_notifications',
        'public.security_posture_snapshots',
        'public.security_threats',
        'public.backup_jobs',
        'public.elevation_requests',
        'public.sensitive_data_findings',
        'public.security_agent_device_status',
        'public.automation_policy_compliance',
        'public.device_patch_compliance',
        'public.ai_agent_runs',
        'public.device_software_inventory_state'
      ]) AS root
    UNION ALL
    SELECT tree.rel FROM tree
  )
  SELECT coalesce(array_agg(t.rel ORDER BY t.rel::text COLLATE "C"), '{}'::regclass[])
    FROM (SELECT DISTINCT listed.rel FROM listed WHERE listed.rel IS NOT NULL) AS t
$$;
REVOKE ALL ON FUNCTION public.breeze_policy_predicate_canary_tables() FROM PUBLIC;
