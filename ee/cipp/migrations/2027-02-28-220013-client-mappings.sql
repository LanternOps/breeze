-- 2027-02-28: client mapping (organization -> CIPP tenant -> Hudu company).
--   hudu_company_links gains a `domain` column so the Hudu sync can capture
--   each company's domain for auto-matching against cipp_tenant_links.
--   cipp_client_mappings holds explicit (manual) pins: one row per
--   (org_id, cipp_tenant_id, hudu_company_id) pairing.
-- Idempotent; autoMigrate wraps the file in a transaction — no inner BEGIN/COMMIT.

ALTER TABLE hudu_company_links ADD COLUMN IF NOT EXISTS domain text;

CREATE TABLE IF NOT EXISTS cipp_client_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  cipp_tenant_id text NOT NULL,
  cipp_tenant_domain text,
  hudu_company_id text NOT NULL,
  hudu_company_name text,
  source text NOT NULL DEFAULT 'manual',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, cipp_tenant_id, hudu_company_id)
);

-- RLS: shape 1 (direct org_id) on cipp_client_mappings.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cipp_client_mappings']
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
