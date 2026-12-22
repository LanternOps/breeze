-- #11990 W01: Pause survives a restart.
--
-- ai_sessions.paused_at is set while a person has paused card-free approvals
-- in a chat, and NULL when the chat is not paused. Until now the pause lived
-- only in the memory of one API process and was lost when the in-memory
-- session was rebuilt.
--
-- DDL only: no row is written, so no scope is elected. The table's existing
-- org RLS policies cover the column. Existing chats start as not paused,
-- which is what a rebuilt session was until now.

ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS paused_at timestamptz;

COMMENT ON COLUMN ai_sessions.paused_at IS
  'Set while a person has paused card-free AI approvals in this chat; NULL = not paused.';
