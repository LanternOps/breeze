-- CIPP-API auth is an Entra ID bearer token (client_credentials grant
-- against the CIPP API app registration), not an API key. Connection now
-- carries: base_url, client_id, client_secret (encrypted column), tenant_id,
-- api_scope. The old api_key_secret_ref column is kept for compat.
ALTER TABLE cipp_connections ADD COLUMN IF NOT EXISTS client_id text;
ALTER TABLE cipp_connections ADD COLUMN IF NOT EXISTS client_secret_encrypted text;
ALTER TABLE cipp_connections ADD COLUMN IF NOT EXISTS tenant_id text;
ALTER TABLE cipp_connections ADD COLUMN IF NOT EXISTS api_scope text;
