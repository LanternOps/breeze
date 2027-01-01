-- #15436: a person's "Remediate" order covers the titles that the person saw.
--
-- titles: what the order may remove from its device, as an array of
--   {name, vendor, version} taken from the device's findings at the moment of
--   the order. An empty array removes nothing. NULL = an order from before this
--   column existed; it covers every finding of the device, as it did then.
--
-- No rows are written. software_remediation_requests has forced row level
-- security already, and a new column needs no policy of its own.
ALTER TABLE software_remediation_requests ADD COLUMN IF NOT EXISTS titles jsonb;
