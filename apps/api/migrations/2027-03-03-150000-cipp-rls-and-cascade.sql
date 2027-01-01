-- CIPP integration: RLS policies, FK ON DELETE fixes, and cascade indexes.
-- Eight tables get RLS (partner-axis for cipp_integrations and
-- cipp_tenant_mappings, org-axis for the six deep-data/log tables).
-- FK ON DELETE clauses are fixed so org deletion cascades correctly.

SELECT set_config('breeze.scope', 'system', true);

-- ── RLS: cipp_integrations (partner-axis, shape 3) ──
ALTER TABLE cipp_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE cipp_integrations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_partner_isolation_select ON cipp_integrations;
DROP POLICY IF EXISTS breeze_partner_isolation_insert ON cipp_integrations;
DROP POLICY IF EXISTS breeze_partner_isolation_update ON cipp_integrations;
DROP POLICY IF EXISTS breeze_partner_isolation_delete ON cipp_integrations;
CREATE POLICY breeze_partner_isolation_select ON cipp_integrations
  FOR SELECT USING (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_insert ON cipp_integrations
  FOR INSERT WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_update ON cipp_integrations
  FOR UPDATE USING (public.breeze_has_partner_access(partner_id))
  WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_delete ON cipp_integrations
  FOR DELETE USING (public.breeze_has_partner_access(partner_id));

-- ── RLS: cipp_tenant_mappings (partner-axis, shape 3) ──
ALTER TABLE cipp_tenant_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE cipp_tenant_mappings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_partner_isolation_select ON cipp_tenant_mappings;
DROP POLICY IF EXISTS breeze_partner_isolation_insert ON cipp_tenant_mappings;
DROP POLICY IF EXISTS breeze_partner_isolation_update ON cipp_tenant_mappings;
DROP POLICY IF EXISTS breeze_partner_isolation_delete ON cipp_tenant_mappings;
CREATE POLICY breeze_partner_isolation_select ON cipp_tenant_mappings
  FOR SELECT USING (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_insert ON cipp_tenant_mappings
  FOR INSERT WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_update ON cipp_tenant_mappings
  FOR UPDATE USING (public.breeze_has_partner_access(partner_id))
  WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_delete ON cipp_tenant_mappings
  FOR DELETE USING (public.breeze_has_partner_access(partner_id));

-- ── RLS: org-axis tables (shape 1) ──
-- cipp_groups, cipp_licenses, cipp_devices, cipp_mfa, cipp_tech_commands,
-- cipp_sync_runs all carry org_id. Policy: breeze_has_org_access with the
-- 3-arg convergence form.

DO $$
DECLARE
  t text;
  tables text[] := ARRAY[
    'cipp_groups', 'cipp_licenses', 'cipp_devices',
    'cipp_mfa', 'cipp_tech_commands', 'cipp_sync_runs'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);

    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_select ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_insert ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_update ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS breeze_org_isolation_delete ON %I', t);

    EXECUTE format(
      'CREATE POLICY breeze_org_isolation_select ON %I FOR SELECT USING (public.breeze_has_org_access(org_id, breeze_current_scope(), breeze_accessible_org_ids()))',
      t
    );
    EXECUTE format(
      'CREATE POLICY breeze_org_isolation_insert ON %I FOR INSERT WITH CHECK (public.breeze_has_org_access(org_id, breeze_current_scope(), breeze_accessible_org_ids()))',
      t
    );
    EXECUTE format(
      'CREATE POLICY breeze_org_isolation_update ON %I FOR UPDATE USING (public.breeze_has_org_access(org_id, breeze_current_scope(), breeze_accessible_org_ids())) WITH CHECK (public.breeze_has_org_access(org_id, breeze_current_scope(), breeze_accessible_org_ids()))',
      t
    );
    EXECUTE format(
      'CREATE POLICY breeze_org_isolation_delete ON %I FOR DELETE USING (public.breeze_has_org_access(org_id, breeze_current_scope(), breeze_accessible_org_ids()))',
      t
    );
  END LOOP;
END $$;

-- ── FK ON DELETE fixes ──
-- cipp_tenant_mappings.org_id: SET NULL so org deletion unmaps the tenant
-- instead of blocking the delete.
ALTER TABLE cipp_tenant_mappings
  DROP CONSTRAINT IF EXISTS cipp_tenant_mappings_org_id_fkey;
ALTER TABLE cipp_tenant_mappings
  ADD CONSTRAINT cipp_tenant_mappings_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE SET NULL;

-- cipp_sync_runs.org_id: SET NULL (nullable log table).
ALTER TABLE cipp_sync_runs
  DROP CONSTRAINT IF EXISTS cipp_sync_runs_org_id_fkey;
ALTER TABLE cipp_sync_runs
  ADD CONSTRAINT cipp_sync_runs_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE SET NULL;

-- cipp_tech_commands.org_id: CASCADE (command log belongs to the org).
ALTER TABLE cipp_tech_commands
  DROP CONSTRAINT IF EXISTS cipp_tech_commands_org_id_fkey;
ALTER TABLE cipp_tech_commands
  ADD CONSTRAINT cipp_tech_commands_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

-- Deep-data tables: CASCADE (derived state, rebuilt on next sync).
ALTER TABLE cipp_groups
  DROP CONSTRAINT IF EXISTS cipp_groups_org_id_fkey;
ALTER TABLE cipp_groups
  ADD CONSTRAINT cipp_groups_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

ALTER TABLE cipp_licenses
  DROP CONSTRAINT IF EXISTS cipp_licenses_org_id_fkey;
ALTER TABLE cipp_licenses
  ADD CONSTRAINT cipp_licenses_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

ALTER TABLE cipp_devices
  DROP CONSTRAINT IF EXISTS cipp_devices_org_id_fkey;
ALTER TABLE cipp_devices
  ADD CONSTRAINT cipp_devices_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

ALTER TABLE cipp_mfa
  DROP CONSTRAINT IF EXISTS cipp_mfa_org_id_fkey;
ALTER TABLE cipp_mfa
  ADD CONSTRAINT cipp_mfa_org_id_fkey
  FOREIGN KEY (org_id) REFERENCES organizations(id) ON DELETE CASCADE;

-- ── GRANT breeze_app ──
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_integrations TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_tenant_mappings TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_groups TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_licenses TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_devices TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_mfa TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_sync_runs TO breeze_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cipp_tech_commands TO breeze_app;
