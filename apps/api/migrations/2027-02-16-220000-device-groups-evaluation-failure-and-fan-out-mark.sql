-- Device groups record a failed evaluation and an owed fan-out (#13430).
-- Both nullable; no rows are written.
--
-- evaluation_failed_at: when an evaluation of an org group last failed. The
-- next evaluation that stamps the group clears it. The group routes return it
-- as `evaluation.failedAt`.
--
-- fan_out_owed_at: set in the transaction of a queued evaluation that changed
-- an org group's members, cleared once the groups whose rules reference it are
-- queued unless a later evaluation set a newer mark. The 15-minute
-- time-relative sweep queues a group whose mark is more than 5 minutes old,
-- so a fan-out lost to a failed job is retried.
--
-- device_groups is not covered by a partner-export material trigger, so the
-- ADD COLUMN takes no export lock. Both columns are `included` in
-- CORE_TENANT_EXPORT_POLICY (services/tenantExportPolicyRegistry.ts).

ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS evaluation_failed_at timestamp;
ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS fan_out_owed_at timestamp;
