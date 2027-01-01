-- CIPP Entra App integration: store the CIPP-SAM app credentials alongside
-- the CIPP integration data. The .env is manually edited by devs; the DB
-- value is stored but not used yet. When devs are ready, they manually edit
-- .env to point at CIPP-SAM.
--
-- Also drops the graph_override column (the alias layer is removed).

ALTER TABLE cipp_integrations
  ADD COLUMN IF NOT EXISTS entra_client_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS entra_client_secret_encrypted TEXT,
  ADD COLUMN IF NOT EXISTS entra_tenant_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS entra_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE cipp_integrations
  DROP COLUMN IF EXISTS graph_override;