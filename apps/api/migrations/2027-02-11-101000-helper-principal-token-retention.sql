CREATE INDEX IF NOT EXISTS helper_principal_tokens_retention_idx
  ON helper_principal_tokens ((coalesce(revoked_at, expires_at)));
