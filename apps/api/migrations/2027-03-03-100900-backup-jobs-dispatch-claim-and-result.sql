-- A backup is sent to its device once, and a finished backup is recorded once.
--
-- dispatch_claimed_at: when a worker took the dispatch of this job. Set in the
--   transaction that builds the command, before anything is sent, only on a
--   `pending` row that has none. A dispatch that is delivered a second time
--   finds it and stops, so it cannot replace the storage access of a backup
--   that is already running. NULL on every row from before this column.
-- received_result: the terminal result as the device sent it, stored before the
--   device is told that it arrived (the device then deletes its own copy).
--   Cleared when the result has been recorded. JSON kept as text: it is only
--   stored and handed on, and jsonb refuses characters that a result may hold.
-- result_received_at: when that was. Never cleared: a second copy of the same
--   result finds it and changes nothing.
-- result_tries, result_next_try_at: how often the stored result was handed to
--   the queue, and when that is looked at again. The waits grow, so a result
--   that cannot be recorded does not keep newer ones from their turn. The index
--   for that look is built in 2027-03-03-101600-backup-jobs-received-result-idx.sql.
--
-- All five are nullable with no default, so an API process of the version
-- before this one keeps working beside them: it neither reads nor writes them.
--
-- Tenancy: backup_jobs keeps its org_id policies; no row is written here.
-- Idempotent; no inner BEGIN/COMMIT.
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS dispatch_claimed_at timestamptz;
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS result_received_at timestamptz;
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS received_result text;
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS result_tries smallint;
ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS result_next_try_at timestamptz;
