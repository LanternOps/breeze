-- CIPP deep data: groups, license usage, devices, MFA — per tenant.
-- Idempotent; autoMigrate wraps the file in a transaction.

CREATE TABLE IF NOT EXISTS cipp_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id text NOT NULL,
  group_id text NOT NULL,
  display_name text,
  description text,
  group_types jsonb NOT NULL DEFAULT '[]'::jsonb,
  visibility text,
  membership_rule text,
  created_on timestamptz,
  updated_on timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, tenant_id, group_id)
);

CREATE TABLE IF NOT EXISTS cipp_licenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id text NOT NULL,
  sku text NOT NULL,
  consumed integer NOT NULL DEFAULT 0,
  available integer NOT NULL DEFAULT 0,
  warning integer NOT NULL DEFAULT 0,
  prepaid integer NOT NULL DEFAULT 0,
  state text,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, tenant_id, sku)
);

CREATE TABLE IF NOT EXISTS cipp_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  display_name text,
  operating_system text,
  trust_type text,
  compliance_state text,
  enrollment_date timestamptz,
  azure_ad_device_id text,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, tenant_id, device_id)
);

CREATE TABLE IF NOT EXISTS cipp_mfa (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id text NOT NULL,
  upn text NOT NULL,
  display_name text,
  mfa_enabled boolean NOT NULL DEFAULT false,
  is_admin boolean NOT NULL DEFAULT false,
  methods jsonb NOT NULL DEFAULT '[]'::jsonb,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, tenant_id, upn)
);
