-- Documentation (Weavestream) integration: one connection per partner,
-- plus one mapping row per Weavestream company (Breeze org -> company).
-- Partner-axis (RLS shape 3), modeled on pax8_integrations.
-- DDL only; no row writes, so no system-scope election is needed.

CREATE TABLE IF NOT EXISTS documentation_integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id),
  base_url varchar(500) NOT NULL,
  api_key_encrypted text,
  is_active boolean NOT NULL DEFAULT true,
  last_tested_at timestamptz,
  last_test_status varchar(20),
  last_test_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT documentation_integrations_partner_uq UNIQUE (partner_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS documentation_integrations_id_partner_idx
  ON documentation_integrations (id, partner_id);
CREATE INDEX IF NOT EXISTS idx_documentation_integrations_partner_id
  ON documentation_integrations (partner_id);

CREATE TABLE IF NOT EXISTS documentation_company_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL,
  partner_id uuid NOT NULL REFERENCES partners(id),
  weavestream_company_id varchar(128) NOT NULL,
  weavestream_company_name varchar(255),
  org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
  ignored boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT documentation_company_mappings_integration_partner_fkey
    FOREIGN KEY (integration_id, partner_id)
    REFERENCES documentation_integrations(id, partner_id)
    ON DELETE CASCADE,
  CONSTRAINT documentation_company_mappings_org_partner_fkey
    FOREIGN KEY (org_id, partner_id)
    REFERENCES organizations(id, partner_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS documentation_company_mappings_integration_company_uq
  ON documentation_company_mappings (integration_id, weavestream_company_id);
CREATE UNIQUE INDEX IF NOT EXISTS documentation_company_mappings_org_uq
  ON documentation_company_mappings (integration_id, org_id)
  WHERE org_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_documentation_company_mappings_integration_id
  ON documentation_company_mappings (integration_id);
CREATE INDEX IF NOT EXISTS idx_documentation_company_mappings_partner_id
  ON documentation_company_mappings (partner_id);
CREATE INDEX IF NOT EXISTS idx_documentation_company_mappings_org_id
  ON documentation_company_mappings (org_id);

ALTER TABLE documentation_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE documentation_integrations FORCE ROW LEVEL SECURITY;
ALTER TABLE documentation_company_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE documentation_company_mappings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS breeze_partner_isolation_select ON documentation_integrations;
DROP POLICY IF EXISTS breeze_partner_isolation_insert ON documentation_integrations;
DROP POLICY IF EXISTS breeze_partner_isolation_update ON documentation_integrations;
DROP POLICY IF EXISTS breeze_partner_isolation_delete ON documentation_integrations;
CREATE POLICY breeze_partner_isolation_select ON documentation_integrations
  FOR SELECT USING (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_insert ON documentation_integrations
  FOR INSERT WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_update ON documentation_integrations
  FOR UPDATE USING (public.breeze_has_partner_access(partner_id))
  WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_delete ON documentation_integrations
  FOR DELETE USING (public.breeze_has_partner_access(partner_id));

DROP POLICY IF EXISTS breeze_partner_isolation_select ON documentation_company_mappings;
DROP POLICY IF EXISTS breeze_partner_isolation_insert ON documentation_company_mappings;
DROP POLICY IF EXISTS breeze_partner_isolation_update ON documentation_company_mappings;
DROP POLICY IF EXISTS breeze_partner_isolation_delete ON documentation_company_mappings;
CREATE POLICY breeze_partner_isolation_select ON documentation_company_mappings
  FOR SELECT USING (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_insert ON documentation_company_mappings
  FOR INSERT WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_update ON documentation_company_mappings
  FOR UPDATE USING (public.breeze_has_partner_access(partner_id))
  WITH CHECK (public.breeze_has_partner_access(partner_id));
CREATE POLICY breeze_partner_isolation_delete ON documentation_company_mappings
  FOR DELETE USING (public.breeze_has_partner_access(partner_id));
