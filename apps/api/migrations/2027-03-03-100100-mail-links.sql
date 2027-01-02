-- Links sent by mail: password reset, sign-up confirmation, staff and portal
-- invitations, portal password reset and portal access requests.
--
-- A row here is the durable record of one request: the
-- SHA-256 of the token in the mail, what the link is for, until when it works,
-- whether it was used, and whether its mail went out. A pass in an existing
-- timer (services/mailLinks/sweep.ts) finds requests whose mail never left.
--
-- The token itself is never stored. It exists only in the process that sends
-- the mail; when that process dies, the next attempt makes a new token, which
-- replaces the hash of the old one.
--
-- payload is encrypted with the application key and bound to its row. It holds
-- what the link proves (account, address, generation) and what the mail needs.
-- For a sign-up that includes the name, company, hashed password, IP address
-- and browser of the person, for at most one hour. It is cleared when the link
-- is used, ended or expired. Its length is bounded: visitors decide what is in it.
--
-- Tenancy: system-only (forced RLS, one system-scope policy), like
-- portal_session_revocations. Most rows are written for a visitor who is not
-- signed in, and a sign-up has no tenant yet. No org_id, so there is nothing
-- to register for cascade, merge or export: invitation rows go with their
-- account (ON DELETE CASCADE), and every other row names no account and is
-- deleted when its link expires.
--
-- address_digest is a keyed digest (HMAC), so the table cannot be searched for
-- an address without the application key. Requests for an address that has no
-- account leave a row of the same form as those that have one.
--
-- Safe with the previous version running: it neither reads nor writes this table.

CREATE TABLE IF NOT EXISTS mail_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose varchar(32) NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  portal_user_id uuid REFERENCES portal_users(id) ON DELETE CASCADE,
  address_digest varchar(64),
  token_hash varchar(64),
  payload text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  ended_at timestamptz,
  mail_state varchar(16) NOT NULL DEFAULT 'waiting',
  mail_sends smallint NOT NULL DEFAULT 0,
  mail_claim uuid,
  mail_claimed_at timestamptz,
  mail_not_before timestamptz,
  mail_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_links_purpose_chk CHECK (purpose IN (
    'password_reset', 'signup', 'staff_invite', 'portal_invite', 'portal_password_reset', 'portal_self_register'
  )),
  CONSTRAINT mail_links_subject_chk CHECK (
    (purpose = 'staff_invite') = (user_id IS NOT NULL)
    AND (purpose = 'portal_invite') = (portal_user_id IS NOT NULL)
    AND (purpose IN ('staff_invite', 'portal_invite')) = (address_digest IS NULL)
  ),
  CONSTRAINT mail_links_address_digest_chk CHECK (address_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT mail_links_token_hash_chk CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT mail_links_payload_chk CHECK (length(payload) <= 65536),
  CONSTRAINT mail_links_mail_state_chk CHECK (mail_state IN ('none', 'waiting', 'sending', 'sent', 'failed')),
  CONSTRAINT mail_links_mail_claim_chk CHECK ((mail_state = 'sending') = (mail_claim IS NOT NULL)),
  CONSTRAINT mail_links_mail_sends_chk CHECK (mail_sends BETWEEN 0 AND 2)
);

CREATE UNIQUE INDEX IF NOT EXISTS mail_links_token_hash_uq
  ON mail_links (token_hash) WHERE token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS mail_links_user_idx
  ON mail_links (user_id) WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS mail_links_portal_user_idx
  ON mail_links (portal_user_id) WHERE portal_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS mail_links_address_idx
  ON mail_links (address_digest, purpose) WHERE address_digest IS NOT NULL;

-- The timer's question: which mails are still open?
CREATE INDEX IF NOT EXISTS mail_links_mail_open_idx
  ON mail_links (created_at) WHERE mail_state IN ('waiting', 'sending');

CREATE INDEX IF NOT EXISTS mail_links_expires_idx
  ON mail_links (expires_at);

ALTER TABLE mail_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE mail_links FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'mail_links'
      AND policyname = 'mail_links_system_only'
  ) THEN
    CREATE POLICY mail_links_system_only
      ON mail_links
      FOR ALL TO breeze_app
      USING (current_setting('breeze.scope', true) = 'system')
      WITH CHECK (current_setting('breeze.scope', true) = 'system');
  END IF;
END $$;
