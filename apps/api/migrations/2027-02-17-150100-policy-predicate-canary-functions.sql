-- New partitions of metric_rollups and topology_interface_samples get tenant
-- policies that evaluate the caller's tenant context once per statement, and
-- an owner-only function lists the tables converted first.
--
-- 1. public.breeze_policy_predicate_canary_tables() returns public.devices,
--    public.device_metrics, public.audit_logs, public.device_event_logs,
--    public.snmp_metrics, public.software_inventory and every member of the
--    public.metric_rollups partition tree (the root included), each only if
--    it exists, without duplicates, ordered by name. It returns an empty
--    array, never NULL, and does not raise when a table is missing. The tree
--    is read from pg_inherits, which takes no lock on the partitions, so a
--    lock held on one of them does not make the function wait.
-- 2. public.breeze_converge_metric_rollup_rls(text) and
--    public.breeze_converge_topology_interface_sample_rls(text) are
--    redefined with their latest bodies, changed only in the three policy
--    clauses, which now call
--      public.breeze_has_org_access(org_id,
--        (SELECT public.breeze_current_scope()),
--        (SELECT public.breeze_accessible_org_ids()))
--    Both create a policy only when none of that name exists on the
--    relation, so a partition that already exists keeps its stored policy
--    text; a partition created from now on gets the new clauses.
--
-- Writes no rows. Idempotent: CREATE OR REPLACE throughout.

SELECT set_config('breeze.scope', 'system', true);

-- ---------------------------------------------------------------------------
-- 1. Tables converted first
-- ---------------------------------------------------------------------------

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
        'public.software_inventory'
      ]) AS root
    UNION ALL
    SELECT tree.rel FROM tree
  )
  SELECT coalesce(array_agg(t.rel ORDER BY t.rel::text COLLATE "C"), '{}'::regclass[])
    FROM (SELECT DISTINCT listed.rel FROM listed WHERE listed.rel IS NOT NULL) AS t
$$;
REVOKE ALL ON FUNCTION public.breeze_policy_predicate_canary_tables() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 2. Partition policy functions
--
-- Each definition below is the latest shipped one (metric_rollups:
-- 2026-12-23-120000-metric-rollups-analyze-freshness.sql; interface samples:
-- 2026-11-06-210000-topology-interface-samples.sql) with only its three
-- clause strings changed.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.breeze_converge_metric_rollup_rls(p_relation TEXT)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_rls    BOOLEAN;
  v_forced BOOLEAN;
  v_cmd    TEXT;
  v_policy TEXT;
  v_clause TEXT;
BEGIN
  IF p_relation IS NULL OR (
    p_relation !~ '^metric_rollups_y[0-9]{4}m[0-9]{2}(_(5m|1h|1d))?$'
    AND p_relation <> 'metric_rollups_default'
  ) THEN
    RAISE EXCEPTION 'breeze_converge_metric_rollup_rls: % is not a metric_rollups partition or leaf', p_relation;
  END IF;

  SELECT c.relrowsecurity, c.relforcerowsecurity INTO v_rls, v_forced
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = p_relation;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'breeze_converge_metric_rollup_rls: % does not exist', p_relation;
  END IF;
  IF NOT v_rls THEN
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', p_relation);
  END IF;
  IF NOT v_forced THEN
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', p_relation);
  END IF;

  FOREACH v_cmd IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    v_policy := 'breeze_org_isolation_' || lower(v_cmd);
    v_clause := CASE v_cmd
      WHEN 'INSERT' THEN 'WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))'
      WHEN 'UPDATE' THEN 'USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids()))) WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))'
      ELSE 'USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))'
    END;
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = p_relation AND p.policyname = v_policy
    ) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR %s %s', v_policy, p_relation, v_cmd, v_clause);
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app')
    AND NOT (
      has_table_privilege('breeze_app', format('public.%I', p_relation), 'SELECT')
      AND has_table_privilege('breeze_app', format('public.%I', p_relation), 'INSERT')
      AND has_table_privilege('breeze_app', format('public.%I', p_relation), 'UPDATE')
      AND has_table_privilege('breeze_app', format('public.%I', p_relation), 'DELETE')
    ) THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO breeze_app', p_relation);
  END IF;

  PERFORM public.breeze_converge_metric_rollup_autovacuum(p_relation);
END;
$$;
REVOKE ALL ON FUNCTION public.breeze_converge_metric_rollup_rls(TEXT) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.breeze_converge_topology_interface_sample_rls(p_relation text)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE command text; policy_name text; clause text;
BEGIN
  IF p_relation IS NULL OR p_relation !~ '^topology_interface_samples(_(raw|5m|1h)(_p[0-9]{8})?)?$' THEN
    RAISE EXCEPTION 'breeze_converge_topology_interface_sample_rls: % is not an interface sample relation', p_relation;
  END IF;
  EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', p_relation);
  EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', p_relation);
  FOREACH command IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE'] LOOP
    policy_name := 'breeze_org_isolation_' || lower(command);
    clause := CASE command
      WHEN 'INSERT' THEN 'WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))'
      WHEN 'UPDATE' THEN 'USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids()))) WITH CHECK (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))'
      ELSE 'USING (public.breeze_has_org_access(org_id, (SELECT public.breeze_current_scope()), (SELECT public.breeze_accessible_org_ids())))' END;
    IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'
        AND p.tablename = p_relation AND p.policyname = policy_name) THEN
      EXECUTE format('CREATE POLICY %I ON public.%I FOR %s %s', policy_name, p_relation, command, clause);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO breeze_app', p_relation);
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.breeze_converge_topology_interface_sample_rls(text) FROM PUBLIC;
