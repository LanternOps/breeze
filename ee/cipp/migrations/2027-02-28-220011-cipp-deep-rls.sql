-- RLS: shape 1 (direct org_id) on the four deep cipp tables.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cipp_groups','cipp_licenses','cipp_devices','cipp_mfa']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_select ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_insert ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_update ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_delete ON %I', t);
    EXECUTE format('CREATE POLICY breeze_org_isolation_select ON %I FOR SELECT USING (public.breeze_has_org_access(org_id))', t);
    EXECUTE format('CREATE POLICY breeze_org_isolation_insert ON %I FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id))', t);
    EXECUTE format('CREATE POLICY breeze_org_isolation_update ON %I FOR UPDATE USING (public.breeze_has_org_access(org_id)) WITH CHECK (public.breeze_has_org_access(org_id))', t);
    EXECUTE format('CREATE POLICY breeze_org_isolation_delete ON %I FOR DELETE USING (public.breeze_has_org_access(org_id))', t);
  END LOOP;
END $$;
