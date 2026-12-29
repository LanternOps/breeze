-- Device groups gain a description and the user who created the group
-- (#13184 W1a, contract C1). Both nullable; no rows are written.
--
-- created_by follows the creator-reference convention: the group outlives the
-- user, so deleting a user clears the reference instead of the group.
-- device_groups is not covered by a partner-export material trigger, so the
-- ADD COLUMN takes no export lock. Both columns are `included` in
-- CORE_TENANT_EXPORT_POLICY (services/tenantExportPolicyRegistry.ts).

ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE device_groups ADD COLUMN IF NOT EXISTS created_by uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'device_groups_created_by_users_id_fk'
      AND conrelid = 'public.device_groups'::regclass
  ) THEN
    ALTER TABLE device_groups
      ADD CONSTRAINT device_groups_created_by_users_id_fk
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
END $$;
