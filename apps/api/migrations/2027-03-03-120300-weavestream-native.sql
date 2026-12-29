-- Native Weavestream documentation integration (partner-scoped, modeled on
-- cipp_integrations / pax8_integrations).
--
-- Weavestream is the store: articles, folders, and passwords live there.
-- Breeze is the front door: one connection per partner, one mapping row per
-- Breeze org -> Weavestream company, and a health snapshot for the
-- Documentation tab. The API key is sealed with encryptForColumn bound to
-- `weavestream_integrations.api_key_encrypted` (v3 AAD).
CREATE TABLE IF NOT EXISTS weavestream_integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES partners(id),
  name varchar(255) NOT NULL DEFAULT 'Weavestream',
  base_url varchar(500) NOT NULL,
  api_key_encrypted text,
  is_active boolean NOT NULL DEFAULT true,
  last_sync_at timestamp with time zone,
  last_sync_status varchar(50),
  last_sync_error text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_weavestream_integrations_partner_id ON weavestream_integrations (partner_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_weavestream_integrations_active_partner
  ON weavestream_integrations (partner_id);

CREATE TABLE IF NOT EXISTS weavestream_company_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES weavestream_integrations(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  weavestream_company_id varchar(255) NOT NULL,
  weavestream_company_name varchar(255),
  org_id uuid REFERENCES organizations(id),
  ignored boolean NOT NULL DEFAULT false,
  source varchar(50) NOT NULL DEFAULT 'manual',
  last_seen_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT uq_weavestream_company_mappings_company UNIQUE (integration_id, weavestream_company_id)
);
CREATE INDEX IF NOT EXISTS idx_weavestream_company_mappings_integration_id ON weavestream_company_mappings (integration_id);
CREATE INDEX IF NOT EXISTS idx_weavestream_company_mappings_partner_id ON weavestream_company_mappings (partner_id);
CREATE INDEX IF NOT EXISTS idx_weavestream_company_mappings_org_id ON weavestream_company_mappings (org_id);

CREATE TABLE IF NOT EXISTS weavestream_company_stats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  integration_id uuid NOT NULL REFERENCES weavestream_integrations(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  weavestream_company_id varchar(255) NOT NULL,
  weavestream_company_name varchar(255),
  org_id uuid REFERENCES organizations(id),
  article_count integer NOT NULL DEFAULT 0,
  password_count integer NOT NULL DEFAULT 0,
  folder_count integer NOT NULL DEFAULT 0,
  last_seen_at timestamp with time zone,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT uq_weavestream_company_stats_company UNIQUE (integration_id, weavestream_company_id)
);
CREATE INDEX IF NOT EXISTS idx_weavestream_company_stats_integration_id ON weavestream_company_stats (integration_id);
CREATE INDEX IF NOT EXISTS idx_weavestream_company_stats_partner_id ON weavestream_company_stats (partner_id);
