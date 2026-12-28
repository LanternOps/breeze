-- @no-transaction
-- ai_agent_fix_watches: the proof sweep's lookup (#12956 W03a, wave map C12;
-- columns from 2027-02-02-140100-ai-agent-fix-watches-wisp-proof.sql).
--
--   * ai_agent_fix_watches_wisp_proof_due_idx (evaluated_at) WHERE the watch
--     is held_qualified and has no proof reservation: the fix-watch worker's
--     recover sweep pages the held watches whose verdict is recent and whose
--     single proof read is not yet reserved. A reservation takes the row out
--     of the index, so it stays the size of the unread backlog.
--
-- The predicate's reservation column is new (NULL on every row), so the
-- build reads the held_qualified watches once.
--
-- CREATE INDEX CONCURRENTLY: ai_agent_fix_watches is written by every fix
-- watch's phases, and a plain CREATE INDEX would block those writes for the
-- whole build. IF NOT EXISTS keeps re-application a no-op, so an index built
-- by hand before deploy is accepted as is. No lock_timeout: a concurrent build
-- waits for older transactions without blocking writers, and cutting that
-- wait short would leave an INVALID index.
--
-- An interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS
-- would silently accept, so the DO block after the build fails loudly in that
-- state. Recovery: DROP INDEX CONCURRENTLY the named index, then let
-- autoMigrate re-run this file.
--
-- Tenancy: an index only, no column, policy or registration change. No row is
-- written, so no system-scope election (precedent
-- 2027-02-02-130200-action-intents-wisp-idx.sql).

CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_agent_fix_watches_wisp_proof_due_idx
  ON public.ai_agent_fix_watches (evaluated_at)
  WHERE state = 'held_qualified' AND wisp_proof_reserved_at IS NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ai_agent_fix_watches'::regclass
       AND c.relname = 'ai_agent_fix_watches_wisp_proof_due_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ai_agent_fix_watches_wisp_proof_due_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
