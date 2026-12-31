-- Native CIPP integration (partner-scoped, modeled on Pax8).
-- Replaces the deprecated ee/cipp extension. Extension tables are
-- recreated here so a fresh install gets them; existing installs keep
-- their data, and the legacy cipp_connections row is promoted into a
-- partner-scoped cipp_integrations row.
CREATE TABLE IF NOT EXISTS cipp_integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id),
  name varchar(255) NOT NULL DEFAULT 'CIPP',
  base_url varchar(500) NOT NULL,
  client_id varchar(255),
  client_secret_encrypted text,
  tenant_id varchar(255),
  api_scope varchar(500),
  sync_interval_minutes integer NOT NULL DEFAULT 60,
  user_import_filter jsonb NOT NULL DEFAULT '{"preset":"active-enabled-licensed"}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  last_sync_at timestamp with time zone,
  last_sync_status varchar(50),
  last_sync_error text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cipp_integrations_partner_id ON cipp_integrations (partner_id);

CREATE TABLE IF NOT EXISTS cipp_tenant_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES cipp_integrations(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  cipp_tenant_id varchar(255) NOT NULL,
  cipp_tenant_domain varchar(255),
  cipp_tenant_name varchar(255),
  org_id uuid REFERENCES organizations(id),
  ignored boolean NOT NULL DEFAULT false,
  source varchar(50) NOT NULL DEFAULT 'manual',
  last_seen_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT uq_cipp_tenant_mappings_tenant UNIQUE (integration_id, cipp_tenant_id)
);
CREATE INDEX IF NOT EXISTS idx_cipp_tenant_mappings_integration_id ON cipp_tenant_mappings (integration_id);
CREATE INDEX IF NOT EXISTS idx_cipp_tenant_mappings_partner_id ON cipp_tenant_mappings (partner_id);
CREATE INDEX IF NOT EXISTS idx_cipp_tenant_mappings_org_id ON cipp_tenant_mappings (org_id);

-- Deep-data tables: create if the extension never ran, add integration_id
-- to the extension-created tables if present.
CREATE TABLE IF NOT EXISTS cipp_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id varchar(255) NOT NULL,
  group_id varchar(255) NOT NULL,
  display_name varchar(255),
  description text,
  group_types jsonb,
  visibility varchar(50),
  membership_rule text,
  created_on timestamp with time zone,
  updated_on timestamp with time zone,
  synced_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cipp_licenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id varchar(255) NOT NULL,
  sku_id varchar(255) NOT NULL,
  sku_part_number varchar(255),
  consumed integer,
  available integer,
  synced_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cipp_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id varchar(255) NOT NULL,
  device_id varchar(255) NOT NULL,
  display_name varchar(255),
  trust_type varchar(50),
  compliance_state varchar(50),
  operating_system varchar(255),
  os_version varchar(255),
  model varchar(255),
  manufacturer varchar(255),
  enrollment_state varchar(50),
  synced_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cipp_mfa (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id varchar(255) NOT NULL,
  upn varchar(255) NOT NULL,
  display_name varchar(255),
  mfa_enabled boolean NOT NULL DEFAULT false,
  is_admin boolean NOT NULL DEFAULT false,
  methods jsonb,
  synced_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS cipp_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id),
  tenant_id varchar(255),
  kind varchar(50) NOT NULL DEFAULT 'sync',
  status varchar(20) NOT NULL DEFAULT 'running',
  error text,
  started_at timestamp with time zone NOT NULL DEFAULT now(),
  finished_at timestamp with time zone
);
CREATE TABLE IF NOT EXISTS cipp_tech_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id varchar(255),
  command varchar(255) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'running',
  error text,
  started_at timestamp with time zone NOT NULL DEFAULT now(),
  finished_at timestamp with time zone
);

DO $$ BEGIN
  BEGIN ALTER TABLE cipp_groups ADD COLUMN integration_id uuid REFERENCES cipp_integrations(id); EXCEPTION WHEN duplicate_column THEN NULL; END;
  BEGIN ALTER TABLE cipp_licenses ADD COLUMN integration_id uuid REFERENCES cipp_integrations(id); EXCEPTION WHEN duplicate_column THEN NULL; END;
  BEGIN ALTER TABLE cipp_devices ADD COLUMN integration_id uuid REFERENCES cipp_integrations(id); EXCEPTION WHEN duplicate_column THEN NULL; END;
  BEGIN ALTER TABLE cipp_mfa ADD COLUMN integration_id uuid REFERENCES cipp_integrations(id); EXCEPTION WHEN duplicate_column THEN NULL; END;
  BEGIN ALTER TABLE cipp_sync_runs ADD COLUMN integration_id uuid REFERENCES cipp_integrations(id); EXCEPTION WHEN duplicate_column THEN NULL; END;
  BEGIN ALTER TABLE cipp_tech_commands ADD COLUMN integration_id uuid REFERENCES cipp_integrations(id); EXCEPTION WHEN duplicate_column THEN NULL; END;
END $$;

-- Promote the former org-scoped extension connection into a partner
-- integration (one per partner, first org wins if several were set up).
-- Elects system scope first: the INSERT reads RLS-scoped cipp_connections and
-- writes partner-scoped cipp_integrations, so on a connection that does not
-- bypass RLS the write would otherwise abort with 42501.
-- The promotion is guarded on the legacy table existing: a fresh install never
-- ran the ee/cipp extension, so cipp_connections is absent and the SELECT
-- would fail with 42P01 before a single row could be promoted.
SELECT set_config('breeze.scope', 'system', true);
DO $$
BEGIN
  IF to_regclass('public.cipp_connections') IS NOT NULL THEN
    INSERT INTO cipp_integrations (
      partner_id, name, base_url, client_id, client_secret_encrypted,
      tenant_id, api_scope, sync_interval_minutes, user_import_filter, is_active
    )
    SELECT DISTINCT ON (o.partner_id)
      o.partner_id, 'CIPP (migrated)', cc.base_url, cc.client_id, cc.client_secret_encrypted,
      cc.tenant_id, cc.api_scope, cc.sync_interval_minutes,
      COALESCE(cc.import_filter, '{"preset":"active-enabled-licensed"}'::jsonb), true
    FROM cipp_connections cc
    JOIN organizations o ON o.id = cc.org_id
    WHERE NOT EXISTS (
      SELECT 1 FROM cipp_integrations ci WHERE ci.partner_id = o.partner_id
    )
    ORDER BY o.partner_id, cc.updated_at DESC;
  END IF;
END $$;

DROP TABLE IF EXISTS cipp_client_mappings;
DROP TABLE IF EXISTS cipp_connections;
