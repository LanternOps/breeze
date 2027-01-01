-- #2291: marks a finding that the Windows OS pass reported, and the update that
-- fixes it. A missing software link does not prove an OS finding, and MSRC lists
-- the same CVE for Windows and for other products.
-- Metadata-only columns; the agents read and write both tables all the time.
SET LOCAL lock_timeout = '5s';
ALTER TABLE device_vulnerabilities ADD COLUMN IF NOT EXISTS os_component varchar(16) NULL;
ALTER TABLE device_vulnerabilities ADD COLUMN IF NOT EXISTS os_kb_article varchar(24) NULL;

-- The first Windows pass over a device finds its backlog, which publishes no events.
-- A fully patched device has no findings that would show that it was checked.
ALTER TABLE devices ADD COLUMN IF NOT EXISTS windows_cves_checked_at timestamptz NULL;

-- The first pass writes hundreds of rows per Windows device, and until the table is
-- analyzed the vulnerability pages take over a minute. breeze_app does not own the
-- table, so a plain ANALYZE from it is skipped. Same shape and rules as
-- breeze_analyze_backup_snapshot_files() (2027-01-22-210200): this one table only,
-- false when another maintenance command holds it.
CREATE OR REPLACE FUNCTION public.breeze_analyze_device_vulnerabilities()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
    WHERE c.oid = 'public.device_vulnerabilities'::regclass
      AND pg_has_role(current_user, c.relowner, 'USAGE')
  ) THEN
    RAISE EXCEPTION 'breeze_analyze_device_vulnerabilities: % does not own device_vulnerabilities', current_user
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    LOCK TABLE public.device_vulnerabilities IN SHARE UPDATE EXCLUSIVE MODE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RETURN FALSE;
  END;

  ANALYZE public.device_vulnerabilities;
  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.breeze_analyze_device_vulnerabilities() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
    GRANT EXECUTE ON FUNCTION public.breeze_analyze_device_vulnerabilities() TO breeze_app;
  END IF;
END $$;
