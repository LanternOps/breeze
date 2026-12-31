-- When the device first reported real-time protection off, with every report
-- since saying the same (#14505). An antivirus monitor that asks for "off for N
-- minutes" reads it. NULL: the last report said "on", or nothing. A device that
-- is off now gets its time with its next report; no rows are written here.
--
-- Nullable, no default: a metadata-only ADD COLUMN. lock_timeout bounds the wait;
-- on timeout the file rolls back and re-runs on the next start.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.security_status
  ADD COLUMN IF NOT EXISTS real_time_protection_off_since timestamptz;
