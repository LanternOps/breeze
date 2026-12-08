-- ticket_comments.sender_contact_id (#4176 W05, sub-issue #12388; W00 C5).
--
-- The contact an emailed comment's authenticated sender matched, stamped at
-- inbound email intake only for a sender whose verdict is `verified`, through
-- a read-only contact match that never creates a contact. It is an identity
-- stamp, not a grant of trust: a comment continues a ticket_work run only
-- when the ticket's own requester is verified (isVerifiedRequester) and this
-- stamp equals the ticket's requester_contact_id.
--
-- FK ticket_comments_sender_contact_id_fkey -> contacts(id) ON DELETE SET NULL:
-- deleting a contact keeps the comment and clears the stamp. Added NOT VALID
-- so this transaction reads no ticket_comments row; validated by
-- 2027-02-11-100520-ticket-comment-sender-contact-validate.sql in its own
-- transaction, under locks that let writes continue. Added only when missing
-- (not DROP + ADD), so a re-run never turns the validated FK back into a NOT
-- VALID one. Single column, not deferrable: ticket_comments has no org_id, so
-- the composite org_id FK rule does not apply.
--
-- The partial index that serves the ON DELETE SET NULL scan is built
-- CONCURRENTLY by 2027-02-11-100510-ticket-comment-sender-contact-idx.sql: a
-- plain CREATE INDEX here would block writes to ticket_comments for the
-- whole build.
--
-- Tenancy: ticket_comments is a child of tickets (no org_id) and is in no
-- cascade, merge or export registry; the new column needs no registration.
-- DDL only, no row writes; elects system scope anyway, per the README.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments ADD COLUMN IF NOT EXISTS sender_contact_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ticket_comments_sender_contact_id_fkey'
       AND conrelid = 'public.ticket_comments'::regclass
  ) THEN
    ALTER TABLE public.ticket_comments
      ADD CONSTRAINT ticket_comments_sender_contact_id_fkey
      FOREIGN KEY (sender_contact_id) REFERENCES public.contacts (id)
      ON DELETE SET NULL NOT VALID;
  END IF;
END $$;
