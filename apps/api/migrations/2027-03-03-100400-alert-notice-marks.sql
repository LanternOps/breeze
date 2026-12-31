-- The notices of an alert are followed up until they have gone out.
--
--   alerts.notices_due_at        when the regular pass checks that the notices of
--                                this alert went out. Set by the transaction that
--                                creates the alert, moved to the next escalation
--                                step once the first notices are prepared, and
--                                cleared when nothing is left to follow up.
--   alerts.notified_at           when the first notices were prepared (the inbox
--                                notices and one alert_notifications row for each
--                                channel). Escalation steps count from here.
--   alert_notifications.due_at   when the pass queues this send again. Cleared
--                                when the send is settled: sent, or failed for good.
--
-- Rows from before stay as they are: NULL in all three means that nothing is
-- followed up, so an alert that is open during the upgrade is not sent again. The
-- previous version does not write the columns; alerts it creates are not followed
-- up either.
--
-- Idempotent; no inner BEGIN/COMMIT; writes no rows. Nullable columns without a
-- default do not rewrite the tables.

ALTER TABLE alerts
  ADD COLUMN IF NOT EXISTS notified_at timestamptz;
ALTER TABLE alerts
  ADD COLUMN IF NOT EXISTS notices_due_at timestamptz;

ALTER TABLE alert_notifications
  ADD COLUMN IF NOT EXISTS due_at timestamptz;
