-- EDR tenants the vendor lists as suspended or cancelled (#8164 W05.2 / #8169).
--
-- NULL = the vendor serves the tenant. Written by the inventory sync; such a
-- tenant is not synced and its stored endpoints and detections stay as they are.
-- edr_tenants keeps its existing RLS policies. This file writes no rows.

ALTER TABLE edr_tenants ADD COLUMN IF NOT EXISTS vendor_inactive_status varchar(20);

ALTER TABLE edr_tenants DROP CONSTRAINT IF EXISTS edr_tenants_inactive_status_chk;
ALTER TABLE edr_tenants ADD CONSTRAINT edr_tenants_inactive_status_chk
  CHECK (vendor_inactive_status IS NULL OR vendor_inactive_status IN ('suspended', 'cancelled'));
