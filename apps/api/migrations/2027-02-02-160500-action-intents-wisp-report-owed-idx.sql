-- @no-transaction
-- action_intents: the unattended-report reconciler's page (#12956 W03b, plan
-- D12; columns from 2027-02-02-160000-action-intents-wisp-unattended.sql).
--
--   * action_intents_wisp_report_owed_idx (COALESCE(status_changed_at,
--     created_at), id) WHERE the row is a Wisp attempt authorised by policy:
--     the fix-watch `recover` tick pages these attempts in (status time, id)
--     keyset order and keeps the ones that still owe an attempt, final or
--     follow-up report (services/wisp/actionReports.ts owingIntentPage). The
--     key is the query's own ORDER BY expression, so the keyset is an index
--     range scan. The predicate is the population every branch of the page
--     shares; the per-branch owed tests (including the 30-day follow-up
--     window, which reads the clock and cannot sit in an index predicate) are
--     applied to the rows the scan returns. Without it the page walks every
--     Wisp proposal through action_intents_wisp_proposal_uq. Only
--     policy-authorised attempts enter it, a population capped per device per
--     day by the exposure allowance.
--
-- The predicate's reason column is new in W03b (NULL on every existing row),
-- so the build reads action_intents once and writes an empty index.
--
-- CREATE INDEX CONCURRENTLY: action_intents is written by every approval,
-- release and Wisp run, and a plain CREATE INDEX would block those writes for
-- the whole build. IF NOT EXISTS keeps re-application a no-op, so an index
-- built by hand before deploy is accepted as is. No lock_timeout: a
-- concurrent build waits for older transactions without blocking writers, and
-- cutting that wait short would leave an INVALID index.
--
-- An interrupted CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS
-- would silently accept, so the DO block after the build fails loudly in that
-- state. Recovery: DROP INDEX CONCURRENTLY the named index, then let
-- autoMigrate re-run this file.
--
-- Tenancy: an index only, no column, policy or registration change. No row is
-- written, so no system-scope election (precedent
-- 2027-02-02-130200-action-intents-wisp-idx.sql).

CREATE INDEX CONCURRENTLY IF NOT EXISTS action_intents_wisp_report_owed_idx
  ON public.action_intents ((COALESCE(status_changed_at, created_at)), id)
  WHERE trigger_kind = 'wisp_assessment'
    AND decided_via = 'policy'
    AND wisp_unattended_reason = 'authorized';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.action_intents'::regclass
       AND c.relname = 'action_intents_wisp_report_owed_idx'
       AND NOT i.indisvalid
  ) THEN
    RAISE EXCEPTION 'action_intents_wisp_report_owed_idx build left an INVALID index — DROP INDEX CONCURRENTLY it and re-apply this migration';
  END IF;
END $$;
