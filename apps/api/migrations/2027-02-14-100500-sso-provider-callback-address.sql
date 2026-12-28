-- Per-provider SSO callback addresses.
--
-- sso_providers.redirect_uri_mode records which callback address a provider's
-- sign-ins return to:
--   'shared'       -> /api/v1/sso/callback (the address every provider used
--                     before this migration)
--   'per_provider' -> /api/v1/sso/callback/<provider id>
--
-- Providers that exist when this runs keep 'shared', so nothing changes for
-- them until an administrator switches the provider. ADD COLUMN with a constant
-- default fills existing rows without rewriting them (no row-level writes, so
-- no scope election is needed). The default stays 'shared' for this release: a
-- writer that does not know the column (the previous release, during a rolling
-- deploy or after a rollback) tells the administrator to register the shared
-- address, so its rows must use it. The create route sets 'per_provider'
-- explicitly, so every provider it creates uses its own address only.
ALTER TABLE sso_providers
  ADD COLUMN IF NOT EXISTS redirect_uri_mode varchar(16) NOT NULL DEFAULT 'shared';

DO $$
BEGIN
  ALTER TABLE sso_providers
    ADD CONSTRAINT sso_providers_redirect_uri_mode_chk
    CHECK (redirect_uri_mode IN ('shared', 'per_provider'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Fourth sso_sessions mode: a test sign-in started from the provider settings
-- page. The callback exchanges the code and verifies the ID token, then reports
-- the result without signing anyone in or linking any account. Same
-- ON DELETE CASCADE rationale as link_user_id / reauth_user_id: sso_sessions has
-- no org_id/partner_id, so an abandoned transaction must not block a hard user
-- delete.
ALTER TABLE sso_sessions
  ADD COLUMN IF NOT EXISTS test_user_id uuid REFERENCES users(id) ON DELETE CASCADE;

-- A session is exactly one of: login (all NULL), link, reauth or test.
ALTER TABLE sso_sessions DROP CONSTRAINT IF EXISTS sso_sessions_single_mode_chk;
ALTER TABLE sso_sessions
  ADD CONSTRAINT sso_sessions_single_mode_chk
  CHECK (num_nonnulls(link_user_id, reauth_user_id, test_user_id) <= 1);

CREATE INDEX IF NOT EXISTS sso_sessions_test_user_id_idx
  ON sso_sessions (test_user_id)
  WHERE test_user_id IS NOT NULL;
