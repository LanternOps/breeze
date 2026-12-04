-- Stored volume forecasts (disk space over time W03a, feature #13090, contract C4).
-- Spec: docs/superpowers/specs/monitoring/2026-12-03-disk-space-over-time-design.md
-- (sections 6.1, 8.4 and 9, "Forecast job").
--
-- Nine nullable columns on device_volumes, filled and cleared by the nightly
-- volumeForecast worker. A null forecast_state means the volume is not eligible
-- (section 8.4) or has not been computed yet. Every column is a plain scalar (a
-- closed state token, a pace, UTC days, a day count, a flag, byte counts), so all
-- nine classify `included` in CORE_TENANT_EXPORT_POLICY. No json/jsonb/bytea.
--
-- Locks: ADD COLUMN of a nullable column with no default changes the catalog only
-- (no table rewrite). The table holds one row per device volume, and the new index
-- is partial on a column that is null on every row when it is built, so the plain
-- CREATE INDEX holds its write lock for a moment.
--
-- This file writes no rows, so no system-scope election is needed.

ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS forecast_state varchar(32);
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS pace_bytes_per_day double precision;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS projected_full_on date;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS earliest_full_on date;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS forecast_basis_days integer;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS forecast_uses_estimated boolean;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS forecast_computed_for date;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS forecast_total_bytes bigint;
ALTER TABLE device_volumes ADD COLUMN IF NOT EXISTS forecast_free_bytes bigint;

-- Serves "this org's volumes by projected full date" (the runway list, the alert).
CREATE INDEX IF NOT EXISTS device_volumes_org_projected_full_idx
  ON device_volumes (org_id, projected_full_on)
  WHERE forecast_state = 'growing';
