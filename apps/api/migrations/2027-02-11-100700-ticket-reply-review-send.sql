-- AI-run helpdesk loop W07 (#4176, sub-issue #12390): reviewed AI replies.
--
-- 1. ticket_email_inbound.loop_headers jsonb: the normalized loop signals of
--    an inbound message ({v:1, autoSubmitted, precedence, xLoop, returnPath,
--    outboundMarker, messageId, from}), written at intake
--    (services/inboundEmail/loopFacts.ts). `raw` is provider-shaped, so the
--    loop rules cannot be re-run from it. NULL on every existing row, which an
--    AI reply reads as "unknown" and holds (reply_loop_suspected).
-- 2. ticket_drafts.edited_body text: the technician's edited text for a
--    review-mode send. The send is asynchronous (the release worker publishes
--    later), so the release and the mobile approval detail must digest-check
--    the exact edited bytes, and `content` must survive to measure the edit
--    (W00 C4).
-- 3. ticket_comments_ai_note_purpose_chk gains 'reply' (W00 C7), so an AI
--    reply takes its own per-run slot in
--    ticket_comments_one_ai_note_per_run_purpose_uq instead of its run's
--    triage slot. Re-added NOT VALID, so this transaction reads no existing
--    ticket_comments row; it is validated in
--    2027-02-11-100720-ticket-comments-ai-note-purpose-reply-validate.sql. A
--    NOT VALID CHECK is still enforced for every row written after this file.
--    Every existing row satisfies the wider CHECK (it admits a superset).
--
-- The index the release gate reads inbound mail by is built CONCURRENTLY in
-- 2027-02-11-100710-ticket-email-inbound-ticket-idx.sql.
--
-- Tenancy: no new table, no policy change.
--   * ticket_email_inbound is partner-axis (PARTNER_TENANT_TABLES) with no
--     org_id: it is in no cascade, merge or export registry.
--   * ticket_drafts is org-cascade; edited_body is classified `included` in
--     CORE_TENANT_EXPORT_POLICY (plain customer-facing text, like content).
--   * ticket_comments has no org_id and follows its ticket.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS; the CHECK is replaced only while its
-- definition lacks 'reply', so a re-run never turns the validated constraint
-- back into a NOT VALID one. No inner BEGIN/COMMIT. DDL only; system scope is
-- elected anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_email_inbound ADD COLUMN IF NOT EXISTS loop_headers jsonb;
COMMENT ON COLUMN public.ticket_email_inbound.loop_headers IS
  'W07 (#4176): normalized loop signals {v:1,...}; NULL = ingested before W07 (treated as unknown).';

ALTER TABLE public.ticket_drafts ADD COLUMN IF NOT EXISTS edited_body text;
COMMENT ON COLUMN public.ticket_drafts.edited_body IS
  'W07 (#4176): the technician''s edited text for a review-mode AI send; NULL = sent as drafted.';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'ticket_comments_ai_note_purpose_chk'
       AND conrelid = 'public.ticket_comments'::regclass
       AND pg_get_constraintdef(oid) LIKE '%''reply''%'
  ) THEN
    ALTER TABLE public.ticket_comments DROP CONSTRAINT IF EXISTS ticket_comments_ai_note_purpose_chk;
    ALTER TABLE public.ticket_comments ADD CONSTRAINT ticket_comments_ai_note_purpose_chk
      CHECK (ai_note_purpose IS NULL OR (ai_note_purpose IN ('triage', 'findings', 'result', 'reply') AND origin_principal_kind = 'ai_agent')) NOT VALID;
  END IF;
END $$;
