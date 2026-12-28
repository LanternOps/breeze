-- #12956 / Wisp autonomy ladder W03b: the `action_report` thread post kind
-- (wave map C13; plan D12). One report per phase of an unattended attempt,
-- posted to the assessment's thread.
--
-- Widens the kind CHECK on wisp_thread_posts to match WISP_TIMELINE_POST_KINDS
-- (packages/shared/src/types/wispTimeline.ts): the list of the newest
-- definition (2027-01-22-230500-wisp-thread-posts-nudge-resolved.sql) plus
-- the new value. Pinned by services/wisp/threadPostKinds.contract.test.ts and
-- the Drizzle CHECK in db/schema/wispThreadPosts.ts.
--
-- Only when the live CHECK lacks `action_report`: drop it and add the widened
-- one NOT VALID, so the swap holds its ACCESS EXCLUSIVE lock without scanning
-- the table. 2027-02-02-160300-validate-wisp-thread-posts-kind.sql validates
-- it. A re-run with the widened CHECK present does nothing, so it never turns
-- the validated constraint back into an unvalidated one. lock_timeout bounds
-- the lock wait: behind a long transaction this file fails after 5 s, rolls
-- back and re-runs on the next start.
--
-- Existing rows all carry a previously admitted kind. Writes no rows; elects
-- system scope first anyway, per the migrations README.
SELECT set_config('breeze.scope', 'system', true);
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'wisp_thread_posts_kind_chk'
       AND conrelid = 'public.wisp_thread_posts'::regclass
       AND position('''action_report''' IN pg_get_constraintdef(oid)) > 0
  ) THEN
    ALTER TABLE wisp_thread_posts DROP CONSTRAINT IF EXISTS wisp_thread_posts_kind_chk;
    ALTER TABLE wisp_thread_posts ADD CONSTRAINT wisp_thread_posts_kind_chk CHECK (kind IN ('brief','nudge','digest','check_in','specialist_result','first_look','nudge_resolved','action_report')) NOT VALID;
  END IF;
END $$;
