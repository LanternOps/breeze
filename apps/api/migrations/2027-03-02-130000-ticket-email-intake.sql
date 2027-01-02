-- Incoming ticket mail that Breeze has accepted and not finished yet.
--
-- A message is stored here before Breeze confirms it to the mail service, and
-- before a connected mailbox moves its cursor or marks the message as read. The
-- queue job carries only the row's id. The row is deleted in the same
-- transaction that writes the outcome (a ticket, a comment, or a row in
-- ticket_email_inbound), so a row that exists is work that is not done, and a
-- regular pass finds it again. A row lives for seconds as a rule. After 24 hours
-- it goes to the review queue, and after 48 hours it is recorded there without
-- any matching, so it is gone after about two days at the latest.
--
--   partner_id        whose mail it is, as far as known on arrival. NULL when
--                     the recipient address belongs to no partner. Information
--                     for purge and ordering, never authority: processing
--                     resolves the partner again.
--   dedupe_key        digest of the provider, the mailbox generation or the
--                     recipient, and the provider's message id. A repeat of a
--                     message that still waits adds no second row.
--   thread_keys       message ids and ticket numbers that tie the message to a
--                     conversation. An older waiting row with a common key is
--                     processed first.
--   email             the normalized message, including the sender verdict and
--                     the loop headers read on arrival. No attachment content.
--   mailbox_generation  the mailbox connection a polled message came from.
--   received_at       when the mailbox (or, for the webhook, Breeze) received it
--   stored_at         start of the maximum age
--   attempts          processing attempts started
--   file_fetch_failures  failed tries to fetch the message's files from its
--                     mailbox; counted on its own, so that other faults do not
--                     use up those tries
--   next_attempt_at   when the regular pass queues the row again
--   claim_token / claimed_until  the worker that has the row, and when another
--                     may take over
--
-- Tenancy: system-only. The rows hold customer mail that no check has looked at
-- yet and whose partner may be unknown, so no tenant session may read them;
-- staff see a message in the review queue (ticket_email_inbound) once it has an
-- outcome. partner_id is in the table so that a partner purge reaches the rows
-- (cascadeDeletePartner's partner_id sweep). There is no org_id: the
-- organization is not known before processing, so no cascade, merge or export
-- registration applies.
--
-- Idempotent; no inner BEGIN/COMMIT; writes no rows. The previous version does
-- not know the table and is not affected by it.

CREATE TABLE IF NOT EXISTS ticket_email_intake (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id          uuid REFERENCES partners(id) ON DELETE CASCADE,
  provider            varchar(50) NOT NULL,
  provider_message_id text NOT NULL,
  dedupe_key          text NOT NULL,
  thread_keys         text[] NOT NULL DEFAULT '{}',
  email               jsonb NOT NULL,
  mailbox_generation  jsonb,
  received_at         timestamptz NOT NULL DEFAULT now(),
  stored_at           timestamptz NOT NULL DEFAULT now(),
  attempts            integer NOT NULL DEFAULT 0,
  file_fetch_failures integer NOT NULL DEFAULT 0,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  claim_token         uuid,
  claimed_until       timestamptz,
  last_error          text,
  CONSTRAINT ticket_email_intake_claim_chk
    CHECK ((claim_token IS NULL) = (claimed_until IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS ticket_email_intake_dedupe_uq
  ON ticket_email_intake (dedupe_key);
CREATE INDEX IF NOT EXISTS ticket_email_intake_due_idx
  ON ticket_email_intake (next_attempt_at);
CREATE INDEX IF NOT EXISTS ticket_email_intake_order_idx
  ON ticket_email_intake (partner_id, received_at);

ALTER TABLE ticket_email_intake ENABLE ROW LEVEL SECURITY;
ALTER TABLE ticket_email_intake FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ticket_email_intake_system_only ON ticket_email_intake;
CREATE POLICY ticket_email_intake_system_only
  ON ticket_email_intake
  FOR ALL
  USING      (current_setting('breeze.scope', true) = 'system')
  WITH CHECK (current_setting('breeze.scope', true) = 'system');
GRANT SELECT, INSERT, UPDATE, DELETE ON ticket_email_intake TO breeze_app;
