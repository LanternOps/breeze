-- Hudu deep data: asset + procedure metadata mirrors.
-- Idempotent; autoMigrate wraps the file in a transaction.

CREATE TABLE IF NOT EXISTS hudu_asset_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  hudu_asset_id text NOT NULL,
  name text NOT NULL,
  company_id text,
  archived boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, hudu_asset_id)
);

CREATE TABLE IF NOT EXISTS hudu_procedure_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  hudu_procedure_id text NOT NULL,
  name text NOT NULL,
  company_id text,
  archived boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, hudu_procedure_id)
);
