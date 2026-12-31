-- Lets an unchanged software report be confirmed on the per-device state row
-- instead of storing the whole list again. Observation rows are append-only, so
-- the confirmation time cannot live there. NULL (every existing row) means "write
-- the next report in full", so there is nothing to backfill.
ALTER TABLE public.device_software_inventory_state
  ADD COLUMN IF NOT EXISTS visible_digest varchar(64),
  ADD COLUMN IF NOT EXISTS confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS confirmed_report_digest varchar(64);
