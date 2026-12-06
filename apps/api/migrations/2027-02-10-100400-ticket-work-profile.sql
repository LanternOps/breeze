-- AI-run helpdesk loop W04 (#4176, sub-issue #12387): the `ticket_work` run
-- profile, and AI ticket notes keyed per (run, purpose).
--
-- 1. ai_agent_runs_profile_chk gains 'ticket_work'. The list matches
--    AI_AGENT_RUN_PROFILES (packages/shared/src/types/aiAgents.ts): the last
--    committed definition (2027-01-21-120000-ai-agent-kind-troubleshoot.sql)
--    plus the new value. Existing rows all carry a previously admitted value.
--    The live contract test is aiAgentsTicketWorkProfile.migration.test.ts.
--
-- 2. ticket_comments gains ai_note_purpose (W00 C7): what an AI-origin note is
--    for, 'triage' | 'findings' | 'result' (W07 widens the CHECK to add
--    'reply'). A ticket_work run writes a findings note and later a result
--    note beside the triage note its ticket already has, so one run may hold
--    one AI note per purpose. NULL on every existing row: a legacy AI note with
--    no purpose counts as 'triage' through the new index's COALESCE, so no
--    backfill is needed.
--
-- File layout. This file holds the column and a NOT VALID CHECK, so its
-- transaction reads no existing ticket_comments row (ticket_comments is
-- written by every reply, note, inbound email and import). The per-purpose
-- unique index is built CONCURRENTLY in
-- 2027-02-10-100410-ticket-comments-ai-note-purpose-uq.sql, which drops the
-- old one-note-per-run index only once the new index is valid, so there is no
-- window without a constraint. The CHECK is validated in
-- 2027-02-10-100420-ticket-comments-ai-note-purpose-validate.sql. A NOT VALID
-- CHECK is still enforced for every row inserted or updated after this file.
--
-- Tenancy: no new table and no policy change. ticket_comments has no org_id
-- and inherits its ticket's policies; it is in no cascade, merge or export
-- registry (it follows its ticket), so the new column needs no export
-- classification.
--
-- Idempotent (DROP/ADD for the profile CHECK, guarded ADD for the note CHECK);
-- no inner BEGIN/COMMIT. DDL only — it writes no rows, so it needs no
-- breeze.scope system election.

ALTER TABLE ai_agent_runs DROP CONSTRAINT IF EXISTS ai_agent_runs_profile_chk;
ALTER TABLE ai_agent_runs ADD CONSTRAINT ai_agent_runs_profile_chk
  CHECK (profile IN ('full', 'verdict', 'sweep', 'narrative', 'triage', 'design', 'patch', 'analysis', 'remediation_research', 'assessment', 'device_troubleshooting', 'ticket_work'));

ALTER TABLE public.ticket_comments ADD COLUMN IF NOT EXISTS ai_note_purpose text;

-- Guarded rather than DROP/ADD: a re-run must not turn a validated constraint
-- back into a NOT VALID one, and W07 replaces this definition in its own file.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ticket_comments_ai_note_purpose_chk'
       AND conrelid = 'public.ticket_comments'::regclass
  ) THEN
    ALTER TABLE public.ticket_comments ADD CONSTRAINT ticket_comments_ai_note_purpose_chk
      CHECK (ai_note_purpose IS NULL OR (ai_note_purpose IN ('triage', 'findings', 'result') AND origin_principal_kind = 'ai_agent')) NOT VALID;
  END IF;
END $$;
