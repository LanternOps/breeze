-- A device's own report of whether an update needs a restart and what the
-- update says about itself, kept on that device's row. The shared `patches`
-- row is one per (source, external_id) for every tenant, so agent reports no
-- longer write these two values there (routes/agents/patches.ts); readers take
-- the device's own value, and the shared value only for a row the device has
-- not reported since this change (services/patchReportedAttributes.ts).
-- Additive, nullable, no default: no row is rewritten.
ALTER TABLE device_patches
  ADD COLUMN IF NOT EXISTS reported_requires_reboot boolean;
ALTER TABLE device_patches
  ADD COLUMN IF NOT EXISTS reported_description text;
