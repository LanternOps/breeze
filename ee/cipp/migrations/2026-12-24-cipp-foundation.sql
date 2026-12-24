-- 2026-12-24: CIPP integration foundation.
-- Three org-scoped (RLS shape 1) tables:
--   cipp_connections   — one per org: CIPP-API base URL + API key (secret ref)
--   cipp_tenant_links  — CIPP tenantId <-> Breeze org_id (idempotent re-link)
--   cipp_sync_runs     — one row per sync: counts, filter, cadence, errors
--   cipp_tech_commands — tech-control runs: command, tenant, actor, result
-- Idempotent; autoMigrate wraps the file in a transaction — no inner BEGIN/COMMIT.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cipp_connection_status') THEN
    CREATE TYPE cipp_connection_status AS ENUM ('active', 'paused', 'error');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'cipp_sync_kind') THEN
    CREATE TYPE cipp_sync_kind AS ENUM ('tenants', 'users', 'devices', 'standards', 'full');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS cipp_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  base_url text NOT NULL,
  api_key_secret_ref text NOT NULL,
  status cipp_connection_status NOT NULL DEFAULT 'active',
  sync_interval_minutes integer NOT NULL DEFAULT 60,
  import_filter jsonb NOT NULL DEFAULT '{"licensed": true, "privileged": true}'::jsonb,
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cipp_connections_org_uniq ON cipp_connections (org_id);

CREATE TABLE IF NOT EXISTS cipp_tenant_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id text NOT NULL,
  tenant_domain text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS cipp_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  kind cipp_sync_kind NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  tenants_seen integer NOT NULL DEFAULT 0,
  users_imported integer NOT NULL DEFAULT 0,
  devices_imported integer NOT NULL DEFAULT 0,
  error text
);

CREATE TABLE IF NOT EXISTS cipp_tech_commands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  tenant_id text NOT NULL,
  command text NOT NULL,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id uuid,
  status text NOT NULL DEFAULT 'pending',
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
