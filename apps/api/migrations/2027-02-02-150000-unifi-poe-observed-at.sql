-- UniFi per-port PoE freshness (#7271).
--
-- The collector reads per-port PoE from the controller's device-detail endpoint
-- in a bounded window that rotates across polls, and the ingest keeps a device's
-- stored poe_ports between visits. poe_observed_at records when those ports were
-- last read, so a kept value is never shown as current.
--
-- Adds one nullable column with no default to the EXISTING unifi_device_telemetry
-- table: tenancy, RLS, org cascade, org merge and export registration are already
-- in place for it (the column is classified `included` in the export policy).
-- No rows are written.

ALTER TABLE unifi_device_telemetry ADD COLUMN IF NOT EXISTS poe_observed_at timestamp;
