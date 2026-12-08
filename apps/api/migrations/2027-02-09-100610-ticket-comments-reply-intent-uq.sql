-- @no-transaction
-- ticket_comments: one comment per AI reply intent (#4176 W06, sub-issue
-- #12389; column and guard from 2027-02-09-100600-ticket-reply-intent.sql).
--
--   * ticket_comments_reply_intent_uq (reply_intent_id) WHERE reply_intent_id
--     IS NOT NULL: a ticket_ai_reply intent is consumed by at most one
--     comment. The guard's intent_used check refuses a second comment it can
--     see; this index is the race-proof backstop (23505) for two concurrent
--     inserts and for a comment the caller's RLS hides.
--
-- The column is new (NULL on every existing row), so the build reads
-- ticket_comments once and writes an empty index.
--
-- CREATE UNIQUE INDEX CONCURRENTLY: ticket_comments is written by every
-- ticket reply, note, inbound email and import, and a plain CREATE INDEX would
-- block those writes for the whole build. IF NOT EXISTS keeps re-application
-- a no-op, so an index built by hand before deploy is accepted as is. No
-- lock_timeout: a concurrent build waits for older transactions without
-- blocking writers, and cutting that wait short would leave an INVALID index.
--
-- Until this file has run, the column exists without the index. Nothing mints
-- a ticket_ai_reply intent in this release (W06 ships the backstop only), and
-- the guard's intent_used check still refuses a sequential second use.
--
-- An interrupted build leaves an INVALID index that IF NOT EXISTS would
-- silently accept, so the DO block after the build fails loudly in that
-- state. Recovery: DROP INDEX CONCURRENTLY the named index, then let
-- autoMigrate re-run this file.
--
-- Tenancy: an index only, no column, policy or registration change
-- (ticket_comments has no org_id). No row is written, so no system-scope
-- election (precedent 2027-02-05-100100-ticket-comments-source-draft-uq.sql).

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_reply_intent_uq
  ON public.ticket_comments (reply_intent_id)
  WHERE reply_intent_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ticket_comments'::regclass
       AND c.relname = 'ticket_comments_reply_intent_uq'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ticket_comments_reply_intent_uq build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
