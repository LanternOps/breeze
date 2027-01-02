-- #2291: fixed builds of Windows itself, from the monthly MSRC documents.
-- macOS rows keep component 'os' and leave the other new columns NULL.
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS component varchar(16) NOT NULL DEFAULT 'os';
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS update_kind varchar(16) NULL;
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS kb_article varchar(24) NULL;
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS supersedes_kb varchar(24) NULL;
ALTER TABLE os_vulnerabilities ADD COLUMN IF NOT EXISTS product_name text NULL;

-- One row per CVE, Windows line and fixed build. Partial: the macOS feed has no
-- such guarantee and keeps its own check before each insert.
CREATE UNIQUE INDEX IF NOT EXISTS os_vuln_windows_fact_uq
  ON os_vulnerabilities (vulnerability_id, os_line, component, fixed_version)
  WHERE platform = 'windows';

-- Which revision of each monthly document the Windows rows were read from.
ALTER TABLE vulnerability_sources ADD COLUMN IF NOT EXISTS windows_fact_revisions jsonb NULL;
