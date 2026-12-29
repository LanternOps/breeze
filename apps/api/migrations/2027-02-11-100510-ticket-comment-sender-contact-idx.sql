-- @no-transaction
-- ticket_comments_sender_contact_idx (#4176 W05, sub-issue #12388; column
-- from 2027-02-11-100500-ticket-comment-sender-contact.sql).
--
-- Serves the ON DELETE SET NULL scan of ticket_comments when a contact is
-- deleted (ticket_comments_sender_contact_id_fkey). Partial: only emailed
-- comments from a matched contact carry the stamp.
--
-- CONCURRENTLY: ticket_comments is written by every ticket reply, note,
-- inbound email and import, and a plain CREATE INDEX would block those writes.
-- IF NOT EXISTS keeps re-application a no-op. No lock_timeout: a concurrent
-- build waits for older transactions without blocking writers, and cutting
-- that wait short would leave an INVALID index. Each statement is sent on its
-- own (no-transaction file).
--
-- Recovery from an INVALID index: DROP INDEX CONCURRENTLY
-- ticket_comments_sender_contact_idx, then let autoMigrate re-run this file.
--
-- Tenancy: index only (ticket_comments has no org_id). No row is written, so
-- no system-scope election (precedent
-- 2027-02-05-100100-ticket-comments-source-draft-uq.sql).

CREATE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_sender_contact_idx
  ON public.ticket_comments (sender_contact_id)
  WHERE sender_contact_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ticket_comments'::regclass
       AND c.relname = 'ticket_comments_sender_contact_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ticket_comments_sender_contact_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
