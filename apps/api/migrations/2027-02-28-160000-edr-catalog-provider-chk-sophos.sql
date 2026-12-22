-- Sophos Central adapter (#8164 W05.2 / #8169).
--
-- software_catalog.integration_provider admits every EDR provider key
-- (services/edrProviders/providerKeys.ts); 'sophos' joins the list. Values from
-- 2027-01-21-130000-edr-installer-dispatch.sql are all kept. Admission does not
-- mean the vendor has an installer. This file writes no rows.

ALTER TABLE software_catalog
  DROP CONSTRAINT IF EXISTS software_catalog_integration_provider_chk;
ALTER TABLE software_catalog
  ADD CONSTRAINT software_catalog_integration_provider_chk
  CHECK (integration_provider IS NULL OR integration_provider IN ('huntress', 'sentinelone', 'bitdefender', 'emsisoft', 'sophos'));
