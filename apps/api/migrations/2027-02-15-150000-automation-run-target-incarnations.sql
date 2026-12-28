-- The install incarnation of each device an automation run was created for.
--
-- target_device_incarnations is parallel to target_device_ids: element i is
-- devices.install_incarnation of target_device_ids[i], read by the same INSERT
-- that writes the run row. At execution the run sends nothing to a device
-- whose current incarnation differs from the one recorded (it was reinstalled
-- after the run was created). An integer comparison, so the decision does not
-- depend on the application's and the database's clocks agreeing.
--
-- NULL (the whole array, or one element) where nothing was recorded: rows
-- created before this column existed, runs with no stored target list, and a
-- target the inserting context could not read. The executor keeps the older
-- time comparison for those.
--
-- automation_runs has no org_id column and is not an org-cascade table, so no
-- export-policy classification applies. Idempotent; writes no rows.

ALTER TABLE automation_runs ADD COLUMN IF NOT EXISTS target_device_incarnations integer[];
