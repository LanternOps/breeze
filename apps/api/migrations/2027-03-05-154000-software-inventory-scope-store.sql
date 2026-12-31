-- @no-transaction
-- #15369: the Windows agent also reports Store (MSIX) apps. 'store' marks them,
-- so that Breeze shows them and does nothing else with them.
--
-- The CHECK is swapped for a superset, NOT VALID (no scan under the exclusive
-- lock), and only when it lacks the value, so a re-run changes nothing. The
-- VALIDATE then scans under SHARE UPDATE EXCLUSIVE, so inventory reports keep
-- being stored meanwhile. lock_timeout bounds the wait for each lock.
SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'software_inventory'::regclass
      AND conname = 'software_inventory_scope_chk'
      AND pg_get_constraintdef(oid) LIKE '%store%'
  ) THEN
    ALTER TABLE software_inventory DROP CONSTRAINT IF EXISTS software_inventory_scope_chk;
    ALTER TABLE software_inventory
      ADD CONSTRAINT software_inventory_scope_chk
      CHECK (scope IS NULL OR scope IN ('machine', 'user', 'store')) NOT VALID;
  END IF;
END $$;

ALTER TABLE software_inventory VALIDATE CONSTRAINT software_inventory_scope_chk;

RESET lock_timeout;
