-- #13899: when a device without any backup job was first seen with a backup schedule
-- and a destination that cover it. The backup monitor counts from there, because the
-- age of a policy says nothing about how long it has covered this device.
-- NULL = not covered, or it has run a backup, or not looked at yet.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS backup_covered_since timestamptz NULL;
