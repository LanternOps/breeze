-- #15024: the session history shows the time a desktop session spent on VNC.
--
-- remote_session_id: the WebRTC desktop session a viewer switched to this VNC tunnel
--   from. NULL = opened on its own. No foreign key: the two tables are cleaned up
--   separately, and a tunnel whose session is gone is simply not shown.
-- end_reason: why it ended, a value of REMOTE_SESSION_END_REASONS. NULL = not recorded.
ALTER TABLE tunnel_sessions ADD COLUMN IF NOT EXISTS remote_session_id uuid;
ALTER TABLE tunnel_sessions ADD COLUMN IF NOT EXISTS end_reason text;
CREATE INDEX IF NOT EXISTS tunnel_sessions_remote_session_idx
  ON tunnel_sessions (remote_session_id) WHERE remote_session_id IS NOT NULL;
