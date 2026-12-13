ALTER TABLE public.assist_requests
  DROP CONSTRAINT IF EXISTS assist_requests_entry_point_chk,
  ADD CONSTRAINT assist_requests_entry_point_chk CHECK (entry_point IN ('form', 'chat', 'technician'));
