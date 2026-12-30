-- users.signed_out_auth_epoch: the newest sign-in this person ended themselves.
--
-- Holds a value of users.auth_epoch. A person who presses "Sign out" ends every
-- sign-in up to and including that one; remote_sessions.auth_epoch_snapshot
-- says which sign-in a desktop was opened from. The lease renewal of a direct
-- (WebRTC) desktop compares the two, so the desktop ends too, from Postgres
-- alone. A sign-out for inactivity advances auth_epoch without writing this
-- column, and the desktop goes on.
--
-- NULL: no sign-out of this kind is recorded.
--
-- Expansion only: one nullable column, no default, no rows written, no policy
-- change (users keeps its policies). The previous release neither reads nor
-- writes it.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS.

ALTER TABLE users ADD COLUMN IF NOT EXISTS signed_out_auth_epoch integer;
