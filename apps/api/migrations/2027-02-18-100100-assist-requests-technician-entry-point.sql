-- Limit lock waits to 5s so a busy table cannot stall the migration.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.assist_requests
  DROP CONSTRAINT IF EXISTS assist_requests_entry_point_chk,
  ADD CONSTRAINT assist_requests_entry_point_chk CHECK (entry_point IN ('form', 'chat', 'technician'));
