-- api_key_secret_ref is legacy; the connection now uses api_key_encrypted.
ALTER TABLE hudu_connections ALTER COLUMN api_key_secret_ref DROP NOT NULL;
