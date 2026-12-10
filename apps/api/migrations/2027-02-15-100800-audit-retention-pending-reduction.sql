-- A shortened audit retention set by a partner- or system-scope caller waits
-- out a grace period before the prune worker applies it. `retention_days`
-- stays the window every reader enforces; the requested shorter window sits
-- in `pending_retention_days` until `pending_effective_at`, when the audit
-- retention job moves it into `retention_days`.
--
-- Schema only: no rows are written, so no scope election is needed.

ALTER TABLE public.audit_retention_policies
  ADD COLUMN IF NOT EXISTS pending_retention_days integer,
  ADD COLUMN IF NOT EXISTS pending_effective_at timestamptz;

ALTER TABLE public.audit_retention_policies
  DROP CONSTRAINT IF EXISTS audit_retention_policies_pending_pair_chk;
ALTER TABLE public.audit_retention_policies
  ADD CONSTRAINT audit_retention_policies_pending_pair_chk
  CHECK ((pending_retention_days IS NULL) = (pending_effective_at IS NULL));

ALTER TABLE public.audit_retention_policies
  DROP CONSTRAINT IF EXISTS audit_retention_policies_pending_days_chk;
ALTER TABLE public.audit_retention_policies
  ADD CONSTRAINT audit_retention_policies_pending_days_chk
  CHECK (pending_retention_days IS NULL OR pending_retention_days BETWEEN 1 AND 3650);

-- The job's promotion step looks up due rows on every pass.
CREATE INDEX IF NOT EXISTS audit_retention_policies_pending_effective_idx
  ON public.audit_retention_policies (pending_effective_at)
  WHERE pending_effective_at IS NOT NULL;
