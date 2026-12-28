-- One scheduled patch job per configuration-policy occurrence.
--
-- The patch scheduler reads for an existing job of a due occurrence and
-- inserts the new one in separate short transactions, so two scans in
-- different worker processes could both find none and both insert. The
-- occurrence key (org, policy, resolved timezone, occurrence) is now unique,
-- and the scheduler inserts with ON CONFLICT DO NOTHING.
--
-- The index covers only rows the scheduler marks with
-- `targets.scheduleOccurrenceUnique = true`, which it writes from this
-- release on. Earlier rows are left out, so an existing duplicate pair cannot
-- fail this migration, and no existing row is changed.
CREATE UNIQUE INDEX IF NOT EXISTS patch_jobs_schedule_occurrence_unique
  ON patch_jobs (
    org_id,
    config_policy_id,
    (targets->>'resolvedTimezone'),
    (targets->>'scheduleOccurrenceKey')
  )
  WHERE (targets->>'scheduleOccurrenceUnique') = 'true';
