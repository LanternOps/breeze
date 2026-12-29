-- CIPP import enable flag + org domains + org-scoped custom fields.
-- 1) cipp_integrations.import_contacts: gate the hourly contact import
--    (ListUsers -> contacts). Off by default: mapping/counts only.
ALTER TABLE cipp_integrations
  ADD COLUMN IF NOT EXISTS import_contacts boolean NOT NULL DEFAULT false;

-- 2) organizations.domains: M365 tenant domains pulled from CIPP ListTenants
--    (defaultDomainName + initialDomainName + domains list).
ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS domains text[] NOT NULL DEFAULT '{}';

-- 3) org-scoped custom fields: custom_field_definitions with scope='org'
--    (values in org_custom_field_values), mirroring contact_custom_field_values.
ALTER TYPE custom_field_scope ADD VALUE IF NOT EXISTS 'org';

CREATE TABLE IF NOT EXISTS org_custom_field_values (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  field_key varchar(64) NOT NULL,
  value text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT org_custom_field_values_org_def_uq UNIQUE (org_id, field_key)
);
