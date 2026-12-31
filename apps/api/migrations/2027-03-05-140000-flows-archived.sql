-- Archive for flows (#14905). A flow is archived when archived_at is set; its
-- status keeps its four values, and its publications, runs and deliveries stay.
--
-- Only a flow that starts nothing can be archived, so the CHECK ties archived_at
-- to the two statuses without a live publication (flows_enabled_publication_chk).
-- Enabling an archived flow is therefore refused by the database too.
--
-- Neither column is exported by the Partner API (routes/partnerApi/configurationFlows.ts),
-- so the export triggers of 2027-02-28-180000 do not compare them. No rows are written.

-- flows and users are both busy tables: wait briefly for each lock, never queue behind a long writer.
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.flows
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE public.flows
  ADD COLUMN IF NOT EXISTS archived_by_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE public.flows DROP CONSTRAINT IF EXISTS flows_archived_chk;
ALTER TABLE public.flows ADD CONSTRAINT flows_archived_chk CHECK (
  (archived_at IS NULL AND archived_by_user_id IS NULL)
  OR (archived_at IS NOT NULL AND status IN ('draft', 'disabled'))
);
