-- Remote access consent: when a signed-in user does not answer the consent
-- prompt (or nobody is signed in), the session is blocked by default.
-- Proceeding is an explicit choice on the policy.
--
-- Changes the column default only, for rows written from now on. Stored rows
-- keep the value they hold, so no policy changes behaviour on upgrade.
-- Idempotent; writes no rows.
ALTER TABLE config_policy_remote_access_settings
  ALTER COLUMN consent_unavailable_behavior SET DEFAULT 'block';
