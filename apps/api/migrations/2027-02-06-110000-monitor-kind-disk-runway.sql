-- Disk space over time (#13090): monitor_kind gains `disk_runway`, a
-- server-evaluated subject monitor (one subject per volume) that reads the
-- stored nightly forecast on device_volumes. Opt-in: nothing creates a monitor
-- of this kind, so adding the value raises no alert.
--
-- ALTER TYPE ... ADD VALUE runs inside the transaction autoMigrate wraps each
-- file in; Postgres 12+ allows that as long as the new value is not consumed in
-- the same transaction, and nothing here uses it. One file is therefore enough.
-- Precedent: 2026-12-26-180000-container-image-currency-monitor.sql.
--
-- Idempotent; writes no rows (no breeze.scope preamble needed).

ALTER TYPE monitor_kind ADD VALUE IF NOT EXISTS 'disk_runway';
