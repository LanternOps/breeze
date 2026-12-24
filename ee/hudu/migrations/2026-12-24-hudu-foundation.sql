-- 2026-12-24: Hudu integration foundation.
--   hudu_connections   — one per org: Hudu base URL + API key (secret ref)
--   hudu_company_links — Hudu companyId <-> Breeze org_id (idempotent)
--   hudu_doc_cache     — doc metadata mirror (body fetched on demand, never cached)
--   hudu_password_cache — password metadata mirror (values fetched on demand only)
--   hudu_sync_runs     — one row per sync
-- Idempotent; autoMigrate wraps the file in a transaction — no inner BEGIN/COMMIT.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'hudu_connection_status') THEN
    CREATE TYPE hudu_connection_status AS ENUM ('active', 'paused', 'error');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'hudu_sync_kind') THEN
    CREATE TYPE hudu_sync_kind AS ENUM ('companies', 'contacts', 'assets', 'docs', 'passwords', 'full');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS hudu_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  base_url text NOT NULL,
  api_key_secret_ref text NOT NULL,
  status hudu_connection_status NOT NULL DEFAULT 'active',
  sync_interval_minutes integer NOT NULL DEFAULT 60,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS hudu_connections_org_uniq ON hudu_connections (org_id);

CREATE TABLE IF NOT EXISTS hudu_company_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  company_id text NOT NULL,
  company_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, company_id)
);

CREATE TABLE IF NOT EXISTS hudu_doc_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  hudu_doc_id text NOT NULL,
  name text NOT NULL,
  company_id text,
  space_id text,
  archived boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, hudu_doc_id)
);

CREATE TABLE IF NOT EXISTS hudu_password_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  hudu_password_id text NOT NULL,
  name text NOT NULL,
  username text,
  url text,
  company_id text,
  archived boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, hudu_password_id)
);

CREATE TABLE IF NOT EXISTS hudu_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  kind hudu_sync_kind NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  companies_seen integer NOT NULL DEFAULT 0,
  docs_imported integer NOT NULL DEFAULT 0,
  passwords_imported integer NOT NULL DEFAULT 0,
  error text
);
