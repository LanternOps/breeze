-- @no-transaction
-- ticket_comments: one AI note per run PER PURPOSE (#4176 W04, sub-issue
-- #12387; column from 2027-02-10-100400-ticket-work-profile.sql).
--
--   * ticket_comments_one_ai_note_per_run_purpose_uq
--       (agent_run_id, COALESCE(ai_note_purpose, 'triage'))
--       WHERE agent_run_id IS NOT NULL AND origin_principal_kind = 'ai_agent'
--     replaces ticket_comments_one_ai_note_per_run_uq (agent_run_id) with the
--     same predicate (2026-09-25-ai-agents-ticket-triage.sql). A legacy AI note
--     with no purpose counts as 'triage', so it still blocks a second triage
--     note on its run; a ticket_work run can now also hold a 'findings' and a
--     'result' note.
--
-- Order: build the new index, fail loudly if the build left it INVALID, then
-- drop the old one. The old index is strictly narrower (any row pair it
-- allows, the new one allows), so every existing row satisfies the new index
-- and there is no moment without a uniqueness constraint. Until the drop runs,
-- a second AI note on one run is still refused by the old index; only W04's
-- code writes one, and it ships with this file.
--
-- CONCURRENTLY: ticket_comments is written by every ticket reply, note,
-- inbound email and import, and a plain CREATE or DROP INDEX would block those
-- writes. IF NOT EXISTS / IF EXISTS keep re-application a no-op. No
-- lock_timeout: a concurrent build waits for older transactions without
-- blocking writers, and cutting that wait short would leave an INVALID index.
-- Each statement is sent on its own (no-transaction file).
--
-- Recovery from an INVALID index: DROP INDEX CONCURRENTLY
-- ticket_comments_one_ai_note_per_run_purpose_uq, then let autoMigrate re-run
-- this file. The old index is still in place in that state.
--
-- Tenancy: indexes only (ticket_comments has no org_id). No row is written,
-- so no system-scope election (precedent
-- 2027-02-05-100100-ticket-comments-source-draft-uq.sql).

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ticket_comments_one_ai_note_per_run_purpose_uq
  ON public.ticket_comments (agent_run_id, (COALESCE(ai_note_purpose, 'triage')))
  WHERE agent_run_id IS NOT NULL AND origin_principal_kind = 'ai_agent';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ticket_comments'::regclass
       AND c.relname = 'ticket_comments_one_ai_note_per_run_purpose_uq'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ticket_comments_one_ai_note_per_run_purpose_uq build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.ticket_comments_one_ai_note_per_run_uq;
