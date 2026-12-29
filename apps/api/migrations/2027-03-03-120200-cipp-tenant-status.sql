-- Carry the CIPP ListTenants status onto each mapping row so the client
-- mapper's Status column shows real tenant data (delegated privilege type
-- and whether CIPP has the tenant excluded) instead of only Mapped/Unmapped.
-- Populated by the CIPP sync from /api/ListTenants; additive and idempotent.
ALTER TABLE cipp_tenant_mappings
  ADD COLUMN IF NOT EXISTS cipp_delegated_privilege_status text,
  ADD COLUMN IF NOT EXISTS cipp_excluded boolean NOT NULL DEFAULT false;
