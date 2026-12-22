-- The id of the one SNMP poll the server is waiting on for each device. The
-- poll worker writes it when it sends a poll; the result worker clears it with
-- a single conditional UPDATE and stores a result only when the ids match.
--
-- Expansion-only, nullable, no default and no backfill: a NULL means no poll
-- is outstanding, which is the correct state for every existing row (the next
-- scheduled poll sets it). No DML, so no breeze.scope election.

ALTER TABLE snmp_devices
  ADD COLUMN IF NOT EXISTS pending_poll_id TEXT;
