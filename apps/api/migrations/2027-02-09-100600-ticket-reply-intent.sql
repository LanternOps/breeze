-- AI-run helpdesk loop W06 (#4176, sub-issue #12389; W00 C8): a
-- customer-visible AI ticket comment exists only when it consumes a
-- single-use, human-approved, unexpired `ticket_ai_reply` intent for that
-- ticket, run and exact text, and a sent AI reply cannot change.
--
-- ticket_comments gains:
--   * reply_intent_id  the ticket_ai_reply intent the AI reply consumed.
--     A bare uuid with NO foreign key: action_intents stays with the source
--     org on a ticket move, ticket merge or org merge while the comment
--     follows its ticket, and erasure then deletes the intent. SET NULL would
--     break the CHECK below, RESTRICT would block erasure, and CASCADE would
--     delete a customer-visible reply. The guard checks existence at INSERT.
--   * ticket_comments_agent_public_needs_reply_intent_chk
--       origin_principal_kind <> 'ai_agent' OR is_public = false
--       OR reply_intent_id IS NOT NULL
--     the narrowed successor of ticket_comments_agent_note_private_chk
--     (2026-10-16-183100), which 2027-02-09-100620 drops once this one is
--     validated.
--   * ticket_comments_reply_intent_shape_chk
--       reply_intent_id IS NULL OR (origin_principal_kind = 'ai_agent' AND is_public = true)
--     the reference exists only on an AI-origin public row.
--   * trigger ticket_comments_ai_reply_guard (BEFORE INSERT OR UPDATE),
--     function ticket_comments_ai_reply_guard_fn(), described above it.
--
-- File layout (W01/W03 pattern for ticket_comments, a large, busy table):
--   * this file: the column, both CHECKs NOT VALID, the guard. One short
--     transaction that reads no existing row. A NOT VALID CHECK is enforced
--     for every row inserted or updated after this file.
--   * 2027-02-09-100610-ticket-comments-reply-intent-uq.sql: the partial
--     unique index, built CONCURRENTLY (single use; race-proof backstop).
--   * 2027-02-09-100620-ticket-reply-intent-validate.sql: validates both
--     CHECKs under SHARE UPDATE EXCLUSIVE, then drops the old CHECK. Until
--     then the old, validated CHECK still refuses every AI-origin public row,
--     so the backstop is narrowed, never absent.
--
-- No existing row can fail either CHECK: the old CHECK guarantees every
-- ai_agent row is private, and reply_intent_id is new (NULL on every row).
--
-- Tenancy: no new table and no policy change. ticket_comments has no org_id
-- and is in no cascade, merge or export registry (it follows tickets), so the
-- column needs no export classification. The guard is SECURITY INVOKER: it
-- reads tickets and action_intents under the caller's RLS, so an org-scoped
-- caller sees another org's intent as intent_not_found, and it compares the
-- orgs itself for callers that bypass RLS.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS, constraints added only when missing
-- (a re-run never turns a validated constraint back into a NOT VALID one),
-- CREATE OR REPLACE FUNCTION, DROP TRIGGER IF EXISTS then CREATE.
-- Writes no rows; elects system scope first anyway, per the migrations README.

SELECT set_config('breeze.scope', 'system', true);

ALTER TABLE public.ticket_comments ADD COLUMN IF NOT EXISTS reply_intent_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'ticket_comments_agent_public_needs_reply_intent_chk'
                    AND conrelid = 'public.ticket_comments'::regclass) THEN
    ALTER TABLE public.ticket_comments ADD CONSTRAINT ticket_comments_agent_public_needs_reply_intent_chk
      CHECK (origin_principal_kind <> 'ai_agent' OR is_public = false OR reply_intent_id IS NOT NULL) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'ticket_comments_reply_intent_shape_chk'
                    AND conrelid = 'public.ticket_comments'::regclass) THEN
    ALTER TABLE public.ticket_comments ADD CONSTRAINT ticket_comments_reply_intent_shape_chk
      CHECK (reply_intent_id IS NULL OR (origin_principal_kind = 'ai_agent' AND is_public = true)) NOT VALID;
  END IF;
END $$;

-- ticket_comments_ai_reply_guard_fn: every refusal is
--   RAISE EXCEPTION 'ticket_comments_ai_reply_guard: <reason>'
--   USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard'
--
-- UPDATE (never re-validates the intent, which may since have completed,
-- moved or been erased):
--   * frozen: a row with reply_intent_id set may not change content,
--     is_public, reply_intent_id or origin_principal_kind. Everything else
--     stays writable: ticket merge repoints ticket_id and stamps
--     merged_from_ticket_id, the run movers null agent_run_id, soft delete
--     sets deleted_at.
--   * publish_on_update: an UPDATE may not turn a row into an AI-origin
--     public row. Publishing is INSERT-only.
--
-- INSERT of an AI-origin public row with a reference (every other shape is
-- decided by the two CHECKs, which run after BEFORE triggers), in order:
--   intent_not_found     no visible action_intents row with that id
--   intent_not_reply     not a ticket_ai_reply carrier minted by an agent
--                        for a ticket scope
--   intent_wrong_org     the intent's org is not the ticket's org
--   intent_wrong_ticket  scoped to, or arguments name, another ticket
--   intent_wrong_run     minted by another run or agent than the comment's
--   intent_not_approved  not approved/executing, or not decided by a person
--                        (decided_by_user_id set and decided_via one of the
--                        human deciders). W08 widens this with CREATE OR
--                        REPLACE for its graduated policy shape.
--   intent_expired       past COALESCE(release_by, expires_at), the deadline
--                        the expiry reaper applies to approved rows
--   intent_used          another comment already consumed it (the unique
--                        index ticket_comments_reply_intent_uq is the
--                        race-proof backstop and raises 23505)
--   digest_mismatch      the stored contentDigest is not the SHA-256 of the
--                        UTF-8 bytes of the inserted content (built-in
--                        sha256(); pgcrypto is not installed)
-- No row lock on the intent: single use rests on the unique index, the
-- release worker has already claimed the intent to 'executing', and taking a
-- lock here would add action_intents to the ticket lock order.
CREATE OR REPLACE FUNCTION public.ticket_comments_ai_reply_guard_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ticket_org uuid;
  i record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reply_intent_id IS NOT NULL
       AND (NEW.content IS DISTINCT FROM OLD.content
            OR NEW.is_public IS DISTINCT FROM OLD.is_public
            OR NEW.reply_intent_id IS DISTINCT FROM OLD.reply_intent_id
            OR NEW.origin_principal_kind IS DISTINCT FROM OLD.origin_principal_kind) THEN
      RAISE EXCEPTION 'ticket_comments_ai_reply_guard: frozen'
        USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
    END IF;
    IF NEW.origin_principal_kind = 'ai_agent' AND NEW.is_public
       AND NOT (OLD.origin_principal_kind = 'ai_agent' AND OLD.is_public) THEN
      RAISE EXCEPTION 'ticket_comments_ai_reply_guard: publish_on_update'
        USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (NEW.reply_intent_id IS NOT NULL AND NEW.origin_principal_kind = 'ai_agent' AND NEW.is_public) THEN
    RETURN NEW;
  END IF;

  SELECT t.org_id INTO v_ticket_org FROM public.tickets t WHERE t.id = NEW.ticket_id;

  SELECT a.org_id, a.action_name, a.source, a.origin_principal_kind, a.origin_principal_id,
         a.scope_kind, a.scope_ticket_id, a.requesting_agent_run_id, a.status,
         a.decided_by_user_id, a.decided_via, a.release_by, a.expires_at, a.arguments
    INTO i
    FROM public.action_intents a
   WHERE a.id = NEW.reply_intent_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_not_found'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF i.action_name IS DISTINCT FROM 'ticket_ai_reply' OR i.source IS DISTINCT FROM 'ai_agent'
     OR i.origin_principal_kind IS DISTINCT FROM 'ai_agent' OR i.scope_kind IS DISTINCT FROM 'ticket' THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_not_reply'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF v_ticket_org IS NULL OR i.org_id IS DISTINCT FROM v_ticket_org THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_wrong_org'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF i.scope_ticket_id IS DISTINCT FROM NEW.ticket_id
     OR (i.arguments->>'ticketId') IS DISTINCT FROM NEW.ticket_id::text THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_wrong_ticket'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF i.requesting_agent_run_id IS DISTINCT FROM NEW.agent_run_id
     OR i.origin_principal_id IS DISTINCT FROM NEW.origin_principal_id::text THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_wrong_run'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF i.status IS NULL OR i.status NOT IN ('approved', 'executing')
     OR i.decided_by_user_id IS NULL
     OR i.decided_via IS NULL
     OR i.decided_via NOT IN ('session_tap', 'webauthn_platform', 'mobile_hw_key') THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_not_approved'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF COALESCE(i.release_by, i.expires_at) IS NULL OR COALESCE(i.release_by, i.expires_at) <= clock_timestamp() THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_expired'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF EXISTS (SELECT 1 FROM public.ticket_comments c WHERE c.reply_intent_id = NEW.reply_intent_id) THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: intent_used'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;
  IF (i.arguments->>'contentDigest') IS DISTINCT FROM encode(sha256(convert_to(NEW.content, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'ticket_comments_ai_reply_guard: digest_mismatch'
      USING ERRCODE = '23514', CONSTRAINT = 'ticket_comments_ai_reply_guard';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ticket_comments_ai_reply_guard ON public.ticket_comments;
CREATE TRIGGER ticket_comments_ai_reply_guard
  BEFORE INSERT OR UPDATE ON public.ticket_comments
  FOR EACH ROW EXECUTE FUNCTION public.ticket_comments_ai_reply_guard_fn();
