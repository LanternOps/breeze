-- @no-transaction
-- #13042: the Tool discovery report reads up to 31 days of one organization's AI
-- messages (services/aiToolDiscoveryInputs.ts readDiscoveryRows), twice, by
-- session and then by time. With an index on the session alone every message of
-- every session of the organization is read to find those of the window.
-- Index only: no data change, no tenancy change.
--
-- The new index starts with session_id, so it serves every read the old one
-- did (and the delete of a session). The old one is dropped last, after the
-- new one is known to be valid, so a write keeps as many indexes as before.
--
-- CONCURRENTLY (autoMigrate's @no-transaction lane): every chat turn writes
-- ai_messages, and a plain CREATE INDEX blocks every write for the whole build.
--
-- An interrupted build leaves an INVALID index that IF NOT EXISTS would accept,
-- so the next run's first statement drops it and the build starts again. DROP
-- INDEX CONCURRENTLY cannot run inside a DO block, so that drop is a plain one:
-- it holds ACCESS EXCLUSIVE only for the catalog change, and a 5 s lock_timeout
-- bounds the wait. If it keeps timing out behind long transactions: DROP INDEX
-- CONCURRENTLY public.ai_messages_session_created_idx by hand, then let
-- autoMigrate re-run this file.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ai_messages'::regclass
       AND c.relname = 'ai_messages_session_created_idx'
       AND NOT i.indisvalid
  ) THEN
    PERFORM set_config('lock_timeout', '5s', true);
    DROP INDEX public.ai_messages_session_created_idx;
    RAISE WARNING 'dropped INVALID ai_messages_session_created_idx left by an interrupted build; rebuilding';
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_messages_session_created_idx
  ON public.ai_messages (session_id, created_at);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.ai_messages'::regclass
       AND c.relname = 'ai_messages_session_created_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ai_messages_session_created_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS public.ai_messages_session_id_idx;
