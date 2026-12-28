-- #2291: marks a finding that the Windows OS pass reported, and the update that
-- fixes it. A missing software link does not prove an OS finding, and MSRC lists
-- the same CVE for Windows and for other products.
ALTER TABLE device_vulnerabilities ADD COLUMN IF NOT EXISTS os_component varchar(16) NULL;
ALTER TABLE device_vulnerabilities ADD COLUMN IF NOT EXISTS os_kb_article varchar(24) NULL;
