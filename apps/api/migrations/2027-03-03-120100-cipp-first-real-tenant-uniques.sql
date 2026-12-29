-- CIPP first real tenant mapping: make the sync upserts in
-- apps/api/src/services/cippSyncService.ts actually inferable.
-- The first migration created the deep tables (and cipp_integrations)
-- without unique constraints, so every `ON CONFLICT (org_id, tenant_id, X)`
-- in the sync raised "there is no unique or exclusion constraint matching
-- the ON CONFLICT specification", and the PUT /connection upsert's
-- `ON CONFLICT (partner_id)` had nothing to match either.
-- Also enforce one CIPP tenant per Breeze org (the client mapper's
-- one-org-to-one-tenant contract): a second tenant claiming an org is a
-- data problem a human must settle, not a silent duplicate.
-- Idempotent.

DROP INDEX IF EXISTS idx_cipp_integrations_partner_id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cipp_integrations_partner_id
  ON cipp_integrations (partner_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cipp_groups_org_tenant_group
  ON cipp_groups (org_id, tenant_id, group_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cipp_licenses_org_tenant_sku
  ON cipp_licenses (org_id, tenant_id, sku_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cipp_devices_org_tenant_device
  ON cipp_devices (org_id, tenant_id, device_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cipp_mfa_org_tenant_upn
  ON cipp_mfa (org_id, tenant_id, upn);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cipp_tenant_mappings_org
  ON cipp_tenant_mappings (integration_id, org_id) WHERE org_id IS NOT NULL;
