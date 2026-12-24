-- api_key_secret_ref is legacy; the connection now uses client_id /
-- client_secret_encrypted / tenant_id / api_scope. Relax not-null.
ALTER TABLE cipp_connections ALTER COLUMN api_key_secret_ref DROP NOT NULL;
