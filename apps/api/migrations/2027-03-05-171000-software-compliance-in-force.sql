-- #15435: the waiting time before an automatic uninstall starts again when a
-- software policy comes back into force on a device.
--
-- in_force_since: when the policy last came into force on the device. NULL = it
--   has been since before this column existed; that part is not counted.
-- out_of_force_at: when a compliance pass saw that the policy no longer decides
--   the device, or when the policy was switched off. NULL = in force.
--
-- No rows are written. software_compliance_status has forced row level security
-- already, and a new column needs no policy of its own.
ALTER TABLE software_compliance_status ADD COLUMN IF NOT EXISTS in_force_since timestamptz;
ALTER TABLE software_compliance_status ADD COLUMN IF NOT EXISTS out_of_force_at timestamptz;
