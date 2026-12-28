-- A charge-now collection attempt records the staff user who started it. Scheduled
-- and client on-session attempts leave it null. A plain uuid, like the enrollment's
-- requested_by and paused_by: the attempt history outlives the user row.
ALTER TABLE invoice_collection_attempts ADD COLUMN IF NOT EXISTS initiated_by_user_id uuid;
