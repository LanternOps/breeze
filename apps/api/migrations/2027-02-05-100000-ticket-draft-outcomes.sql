-- AI-run helpdesk loop W01 (#4176, sub-issue #12384): draft outcomes, reply
-- class and the sent comment's source draft.
--
-- ticket_drafts gains how each AI draft ended (sent unedited, sent edited,
-- discarded, superseded; NULL = still pending), who decided and when, the
-- edit similarity for an edited send, and the reply class of a reply draft.
-- ticket_comments gains the draft a sent comment came from.
--
-- No new table and no RLS change: the new columns inherit the existing
-- ticket_drafts / ticket_comments policies. ticket_drafts is already in the
-- org cascade and merge registries; its new columns are classified in
-- CORE_TENANT_EXPORT_POLICY in the same PR. ticket_comments has no org_id.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, DROP CONSTRAINT IF EXISTS then ADD
-- (ticket_drafts CHECKs and self-FK), a guarded ADD of the ticket_comments FK,
-- CREATE INDEX IF NOT EXISTS, and a backfill that only touches rows whose
-- outcome is still NULL. The unique index on ticket_comments.source_draft_id
-- is in the next file (built CONCURRENTLY, outside a transaction), and the
-- ticket_comments FK is validated in the one after.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS reply_class text;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS outcome_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS outcome_at timestamptz;
ALTER TABLE ticket_drafts ADD COLUMN IF NOT EXISTS edit_similarity real;
ALTER TABLE ticket_comments ADD COLUMN IF NOT EXISTS source_draft_id uuid;

-- A new draft supersedes the active one by stamping superseded_by with the
-- new row's id BEFORE inserting that row (inserting first would put two
-- active rows against ticket_drafts_active_uq). The self-reference is
-- therefore checked at commit, as ai_alert_verdicts_superseded_by_fkey is
-- (2026-09-22-ai-alert-verdicts-live-unique.sql). ON DELETE SET NULL still
-- fires at once: Postgres never defers a referential action.
ALTER TABLE ticket_drafts DROP CONSTRAINT IF EXISTS ticket_drafts_superseded_by_fkey;
ALTER TABLE ticket_drafts ADD CONSTRAINT ticket_drafts_superseded_by_fkey
  FOREIGN KEY (superseded_by) REFERENCES ticket_drafts(id)
  ON DELETE SET NULL
  DEFERRABLE INITIALLY DEFERRED;

-- Reply class: the closed list (W00 C2), and only on a reply draft.
ALTER TABLE ticket_drafts DROP CONSTRAINT IF EXISTS ticket_drafts_reply_class_chk;
ALTER TABLE ticket_drafts ADD CONSTRAINT ticket_drafts_reply_class_chk CHECK (
  reply_class IS NULL
  OR (kind = 'reply'
      AND reply_class IN ('info_request', 'status_update', 'fix_confirmation', 'resolution_summary', 'other'))
);

ALTER TABLE ticket_drafts DROP CONSTRAINT IF EXISTS ticket_drafts_outcome_chk;
ALTER TABLE ticket_drafts ADD CONSTRAINT ticket_drafts_outcome_chk CHECK (
  outcome IS NULL OR outcome IN ('sent_unedited', 'sent_edited', 'discarded', 'superseded')
);

-- The outcome always agrees with the row's state.
ALTER TABLE ticket_drafts DROP CONSTRAINT IF EXISTS ticket_drafts_outcome_state_chk;
ALTER TABLE ticket_drafts ADD CONSTRAINT ticket_drafts_outcome_state_chk CHECK (
  outcome IS NULL
  OR (outcome IN ('sent_unedited', 'sent_edited') AND state = 'consumed')
  OR (outcome = 'discarded' AND state = 'discarded')
  OR (outcome = 'superseded' AND state = 'superseded')
);

-- outcome_at only with an outcome. The reverse is not required: a backfilled
-- discarded row has an outcome but no recorded time (W00 C4).
ALTER TABLE ticket_drafts DROP CONSTRAINT IF EXISTS ticket_drafts_outcome_at_chk;
ALTER TABLE ticket_drafts ADD CONSTRAINT ticket_drafts_outcome_at_chk CHECK (
  outcome_at IS NULL OR outcome IS NOT NULL
);

ALTER TABLE ticket_drafts DROP CONSTRAINT IF EXISTS ticket_drafts_edit_similarity_chk;
ALTER TABLE ticket_drafts ADD CONSTRAINT ticket_drafts_edit_similarity_chk CHECK (
  edit_similarity IS NULL
  OR (outcome = 'sent_edited' AND edit_similarity >= 0 AND edit_similarity <= 1)
);

-- A draft's sent comment. SET NULL: every path that deletes a draft (org
-- erasure, org merge, ticket merge, cross-org ticket move) leaves the comment
-- in place with no pointer.
--
-- NOT VALID: adding it reads no ticket_comments row, so this transaction does
-- not scan that table. The FK is validated by
-- 2027-02-05-100200-ticket-comments-source-draft-fk-validate.sql in its own
-- transaction, under locks that let writes continue. Added only when missing
-- (not DROP + ADD), so a re-run never turns the validated FK back into a NOT
-- VALID one. Single column to ticket_drafts(id), not deferrable:
-- ticket_comments has no org_id, so the composite org_id FK rule does not
-- apply, and a draft's id never changes.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ticket_comments_source_draft_fk'
       AND conrelid = 'public.ticket_comments'::regclass
  ) THEN
    ALTER TABLE public.ticket_comments
      ADD CONSTRAINT ticket_comments_source_draft_fk
      FOREIGN KEY (source_draft_id) REFERENCES public.ticket_drafts (id)
      ON DELETE SET NULL NOT VALID;
  END IF;
END $$;

-- One comment per draft (ticket_comments_source_draft_uq) is built
-- CONCURRENTLY in the next file, 2027-02-05-100100-ticket-comments-source-draft-uq.sql:
-- a plain CREATE INDEX here would block writes to ticket_comments for the
-- whole scan.

-- The helpdesk impact roll-up's scan (reply drafts with a class, by org and day).
CREATE INDEX IF NOT EXISTS ticket_drafts_org_created_reply_idx
  ON ticket_drafts (org_id, created_at) WHERE kind = 'reply' AND reply_class IS NOT NULL;

-- Backfill only what can be derived from existing rows (W00 C4):
--   discarded  -> outcome 'discarded', outcome_at NULL (never recorded)
--   superseded -> outcome 'superseded', outcome_at = the successor's created_at
--   consumed   -> left NULL (whether it was edited cannot be derived)
--   reply_class stays NULL on every existing row, which keeps them out of rates.
DO $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  UPDATE ticket_drafts
     SET outcome = 'discarded'
   WHERE state = 'discarded' AND outcome IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE NOTICE 'ticket_drafts: backfilled outcome discarded on % row(s)', n; END IF;

  UPDATE ticket_drafts d
     SET outcome = 'superseded',
         outcome_at = s.created_at
    FROM ticket_drafts s
   WHERE d.state = 'superseded' AND d.outcome IS NULL
     AND s.id = d.superseded_by;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE NOTICE 'ticket_drafts: backfilled outcome superseded (with successor time) on % row(s)', n; END IF;

  -- A superseded row whose successor is gone (superseded_by nulled by its
  -- delete) still ended superseded; its time is unknown.
  UPDATE ticket_drafts
     SET outcome = 'superseded'
   WHERE state = 'superseded' AND outcome IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE NOTICE 'ticket_drafts: backfilled outcome superseded (no successor) on % row(s)', n; END IF;
END $$;
