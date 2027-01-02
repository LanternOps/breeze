-- The start-up policy pass also converts the three tables that hold the
-- partner export clocks and the network topology table, so their tenant
-- policies evaluate the caller's tenant context once per statement:
-- public.partner_export_device_material_state,
-- public.partner_export_site_material_state,
-- public.partner_export_configuration_org_state and public.network_topology.
-- Every partner API export page that takes a snapshot reads the first three
-- over the requested organizations to choose its snapshot time.
--
-- public.breeze_policy_predicate_canary_tables() is redefined with those
-- tables added to the twenty-six that 2027-03-05-160500 lists and the
-- public.metric_rollups partition tree. As before, it returns each table only
-- if it exists, without duplicates, ordered by name, returns an empty array,
-- never NULL, does not raise when a table is missing, and reads the tree from
-- pg_inherits, which takes no lock on the partitions.
--
-- Converts nothing when applied: the start-up pass converts the listed
-- tables. Writes no rows. Idempotent: CREATE OR REPLACE.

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
        'public.partner_export_device_material_state',
        'public.partner_export_site_material_state',
        'public.partner_export_configuration_org_state',
        'public.network_topology'
      ]) AS root
    UNION ALL
    SELECT tree.rel FROM tree
  )
  SELECT coalesce(array_agg(t.rel ORDER BY t.rel::text COLLATE "C"), '{}'::regclass[])
    FROM (SELECT DISTINCT listed.rel FROM listed WHERE listed.rel IS NOT NULL) AS t
$$;
REVOKE ALL ON FUNCTION public.breeze_policy_predicate_canary_tables() FROM PUBLIC;
