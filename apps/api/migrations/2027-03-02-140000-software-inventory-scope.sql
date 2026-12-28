-- #15396: the Windows agent also reports programs that one user installed for
-- themselves. The column records that, so software policies and uninstalls can
-- leave these programs alone.
--
-- 'user' = installed for one user of the device; which user is never sent.
-- NULL = machine-wide, or reported by an agent or platform without the field.
--
-- The check is NOT VALID: every new or changed row is checked, and the table is
-- not scanned under the lock. The rows from before have NULL.
ALTER TABLE software_inventory ADD COLUMN IF NOT EXISTS scope varchar(16);

DO $$ BEGIN
  ALTER TABLE software_inventory
    ADD CONSTRAINT software_inventory_scope_chk
    CHECK (scope IS NULL OR scope IN ('machine', 'user')) NOT VALID;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
