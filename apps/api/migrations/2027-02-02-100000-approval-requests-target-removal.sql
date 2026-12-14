-- An approval request whose target is removed is closed and marked.
--
-- approval_requests links to what it decides through one of four columns.
-- intent_id is ON DELETE CASCADE, so removing an action intent removes its
-- approval rows. The other three are ON DELETE SET NULL:
--   execution_id               -> ai_tool_executions
--   elevation_request_id       -> elevation_requests
--   diagnostic_access_grant_id -> diagnostic_access_grants
-- Removing one of those targets (device delete, site delete, org erasure,
-- retention) leaves the approval row with no link. This migration makes such
-- a row record that its target was removed:
--   target_removed_at    when the target was removed
--   removed_target_kind  which kind of target it was
-- and, when the row is still pending, ends its approval window at that
-- moment, so the existing expiry path closes it: every read that requires
-- `expires_at > now()` stops offering it at once, the decide CAS refuses it,
-- and the approval expiry reaper sets it to 'expired' and writes its usual
-- `security.approval.expired` audit event. Decided rows keep their status.
-- The API returns no marked row on any read route.
--
-- The marker is written by a BEFORE UPDATE OF <link columns> row trigger on
-- approval_requests. A foreign key's ON DELETE SET NULL action is an UPDATE of
-- the referencing row, so the trigger runs for every way a target can be
-- deleted, including ones added later, and under deferred constraints. The
-- referential action runs as the table owner and is not subject to row level
-- security. The function only assigns NEW: it runs no query, takes no lock,
-- and cannot recurse. It is not SECURITY DEFINER.
--
-- The BEFORE DELETE trigger on diagnostic_access_grants that set its pending
-- approval rows straight to 'expired' is replaced by this trigger, so a
-- removed grant's pending rows are closed the same way as the other kinds,
-- with the reaper's audit event.
--
-- Existing rows. A row that lost its target before this migration has no
-- link and no record of one. Rows are marked only when their insert shape
-- identifies the kind of target they were created with:
--   'uac_intercept' from 'Breeze Agent'                        -> elevation_request
--   'request_diagnostic_access' from 'Breeze AI' / 'Breeze MCP' -> diagnostic_access_grant
--   any other tool from 'Breeze AI' / 'Wisp', no OAuth client,
--     created after execution links existed (2026-05-13)        -> ai_tool_execution
-- Every product insert of those shapes sets the link, so a row of that shape
-- with no link has lost its target. A row of any other shape (dev seed, test
-- approval, MCP step-up) never had a target and is left as it is. No row is
-- deleted. Marked rows that are still pending get the same window end as the
-- trigger gives. A backfilled row's target_removed_at is the time this
-- migration ran, since the real removal time was not recorded.
--
-- Locks: the file runs in one transaction. It takes ACCESS EXCLUSIVE on
-- diagnostic_access_grants (drop trigger), then on approval_requests (add
-- column, add CHECK, create trigger), and holds both until commit, through
-- the CHECK's validation scan and the backfill's scan of approval_requests.
-- Reads and writes of both tables wait for that time. ADD COLUMN without a
-- default rewrites nothing.

SELECT set_config('breeze.scope', 'system', true);

-- First, so this file locks diagnostic_access_grants before approval_requests:
-- the order a grant delete takes them (grant row, then its approval rows).
DROP TRIGGER IF EXISTS diagnostic_access_grants_expire_pending_approvals ON public.diagnostic_access_grants;
DROP FUNCTION IF EXISTS public.diagnostic_access_grants_expire_pending_approvals();

ALTER TABLE public.approval_requests
  ADD COLUMN IF NOT EXISTS target_removed_at timestamptz;
ALTER TABLE public.approval_requests
  ADD COLUMN IF NOT EXISTS removed_target_kind text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.approval_requests'::regclass
       AND conname = 'approval_requests_removed_target_chk'
  ) THEN
    ALTER TABLE public.approval_requests
      ADD CONSTRAINT approval_requests_removed_target_chk CHECK (
        (target_removed_at IS NULL) = (removed_target_kind IS NULL)
        AND (
          removed_target_kind IS NULL
          OR removed_target_kind IN ('ai_tool_execution', 'elevation_request', 'diagnostic_access_grant')
        )
        AND (
          target_removed_at IS NULL
          OR (
            execution_id IS NULL
            AND elevation_request_id IS NULL
            AND diagnostic_access_grant_id IS NULL
            AND intent_id IS NULL
          )
        )
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.approval_requests_close_on_target_removal()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  _kind text;
BEGIN
  IF OLD.execution_id IS NOT NULL AND NEW.execution_id IS NULL THEN
    _kind := 'ai_tool_execution';
  ELSIF OLD.elevation_request_id IS NOT NULL AND NEW.elevation_request_id IS NULL THEN
    _kind := 'elevation_request';
  ELSIF OLD.diagnostic_access_grant_id IS NOT NULL AND NEW.diagnostic_access_grant_id IS NULL THEN
    _kind := 'diagnostic_access_grant';
  ELSE
    RETURN NEW;
  END IF;

  NEW.target_removed_at := COALESCE(NEW.target_removed_at, now());
  NEW.removed_target_kind := COALESCE(NEW.removed_target_kind, _kind);
  IF NEW.status = 'pending' THEN
    NEW.expires_at := LEAST(NEW.expires_at, now());
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS approval_requests_close_on_target_removal ON public.approval_requests;
CREATE TRIGGER approval_requests_close_on_target_removal
  BEFORE UPDATE OF execution_id, elevation_request_id, diagnostic_access_grant_id
  ON public.approval_requests
  FOR EACH ROW EXECUTE FUNCTION public.approval_requests_close_on_target_removal();

DO $$
DECLARE
  _n integer;
BEGIN
  PERFORM set_config('breeze.scope', 'system', true);

  UPDATE public.approval_requests
     SET target_removed_at = now(),
         removed_target_kind = CASE
           WHEN action_tool_name = 'uac_intercept' THEN 'elevation_request'
           WHEN action_tool_name = 'request_diagnostic_access' THEN 'diagnostic_access_grant'
           ELSE 'ai_tool_execution'
         END,
         expires_at = CASE WHEN status = 'pending' THEN LEAST(expires_at, now()) ELSE expires_at END
   WHERE target_removed_at IS NULL
     AND intent_id IS NULL
     AND execution_id IS NULL
     AND elevation_request_id IS NULL
     AND diagnostic_access_grant_id IS NULL
     AND (
       (action_tool_name = 'uac_intercept' AND requesting_client_label = 'Breeze Agent')
       OR (action_tool_name = 'request_diagnostic_access'
           AND requesting_client_label IN ('Breeze AI', 'Breeze MCP'))
       OR (action_tool_name NOT IN ('uac_intercept', 'request_diagnostic_access')
           AND requesting_client_label IN ('Breeze AI', 'Wisp')
           AND requesting_client_id IS NULL
           AND created_at >= TIMESTAMPTZ '2026-05-13 00:00:00+00')
     );
  GET DIAGNOSTICS _n = ROW_COUNT;
  IF _n > 0 THEN
    RAISE WARNING 'approval_requests: marked % row(s) whose target was removed before this migration', _n;
  END IF;
END $$;
