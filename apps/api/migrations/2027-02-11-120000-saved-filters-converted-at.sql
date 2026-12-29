-- Saved filters record when the conversion job turned them into a device group
-- (#13184 W2a, contract C7). Nullable; no rows are written.
--
-- A row with converted_at set is served from its device group (same id) by the
-- /filters shim and is never converted again. The column is `included` in
-- CORE_TENANT_EXPORT_POLICY (services/tenantExportPolicyRegistry.ts).
-- saved_filters is not covered by a partner-export material trigger, so the
-- ADD COLUMN takes no export lock.

ALTER TABLE saved_filters ADD COLUMN IF NOT EXISTS converted_at timestamptz;
