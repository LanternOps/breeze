-- @no-transaction
-- ticket_comments: one comment per AI draft (#4176 W01, sub-issue #12384;
-- column and FK from 2027-02-05-100000-ticket-draft-outcomes.sql).
--
--   * ticket_comments_source_draft_uq (source_draft_id) WHERE source_draft_id
--     IS NOT NULL: a draft is sent as at most one comment. Also the index the
--     ticket_comments_source_draft_fk ON DELETE SET NULL uses when a draft is
--     deleted.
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
-- Until this file has run, the column exists without the index. The only
-- writer of source_draft_id (sendTicketDraft) already allows one comment per
-- draft on its own: it locks the draft row FOR UPDATE and refuses a draft
-- that is no longer active, and nothing uses the index as an ON CONFLICT
-- target. The index is the database's backstop, not the application's guard.
--
-- A unique build also fails on an existing duplicate (23505); that and an
-- interrupted build both leave an INVALID index that IF NOT EXISTS would
-- silently accept, so the DO block after the build fails loudly in that state.
-- Recovery: resolve any duplicate source_draft_id by hand, DROP INDEX
-- CONCURRENTLY the named index, then let autoMigrate re-run this file.
--
-- Tenancy: an index only, no column, policy or registration change
-- (ticket_comments has no org_id). No row is written, so no system-scope
-- election (precedent 2027-02-02-140200-ai-agent-fix-watches-wisp-proof-idx.sql).

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_source_draft_uq
  ON public.ticket_comments (source_draft_id)
  WHERE source_draft_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ticket_comments'::regclass
       AND c.relname = 'ticket_comments_source_draft_uq'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ticket_comments_source_draft_uq build left an INVALID index — resolve any duplicate source_draft_id, DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
