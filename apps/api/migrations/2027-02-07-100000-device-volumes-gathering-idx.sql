-- Partial index for the storage runway's "still gathering history" count
-- (disk space over time W10, #13174, feature #13090).
--
-- listStorageRunway (services/storageRunway.ts) counts the volumes in the
-- caller's scope whose forecast_state is 'insufficient_history'. Its rows and
-- total already use device_volumes_org_projected_full_idx (partial on
-- 'growing'); the count had no index of its own, so the planner walked every
-- device of every org in scope and probed each device's volumes for the state.
-- The statement carries the state as a literal, so the planner can match this
-- predicate.
--
-- Locks: a plain CREATE INDEX inside the runner's per-file transaction, as the
-- forecast-columns migration (2027-02-06-100000) built its partial index. It
-- holds a SHARE lock on device_volumes for the build: reads continue, writes
-- (volume recording, the nightly forecast job) wait. The table holds one row
-- per device volume (at most 64 per device, typically 1 to 3), so the build is
-- one sequential scan of that many rows and takes well under a second.
--
-- DDL only. This file writes no rows, so no system-scope election is needed.

CREATE INDEX IF NOT EXISTS device_volumes_org_gathering_idx
  ON device_volumes (org_id)
  WHERE forecast_state = 'insufficient_history';
