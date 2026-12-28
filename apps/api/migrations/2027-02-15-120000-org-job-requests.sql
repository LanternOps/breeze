-- Request records for organization erasure and organization merge jobs.
--
-- An erasure or merge is carried out by a background job. The job is no
-- longer its own authority: the request that asked for it is a row here,
-- written by the producer after its own checks passed (the admin erasure
-- route, the merge route, the merge job's hand-off of the merged-away
-- organization, and the offboarding sweeper for organizations whose database
-- state already calls for erasure). The job carries only the row's id. Before
-- any destructive step the worker claims the row in one UPDATE: unclaimed and
-- not expired (or claimed by this same job less than the claim window ago, so
-- a stalled job's re-run re-uses its claim), not closed, and for exactly the
-- organization (and, for a merge, the survivor and partner) the job names.
-- Anything else is refused. Every way the job ends after the claim closes the
-- row with an outcome; a closed row is never claimable, so asking again always
-- needs a new row written by a producer.
--
--   kind            'tenant_erasure' | 'org_merge'
--   subject_org_id  the organization erased, or merged away
--   survivor_org_id merge only: the organization that receives the data
--   subject_partner_id merge: the pair's partner (required)
--   requested_by    the user who asked; NULL for a system-initiated erasure
--   basis           why the request exists (platform_admin, org_merge,
--                   merge_shell, archive_purge, evidence_hold_release)
--   confirmation    what the requester confirmed (typed e-mail or name);
--                   cleared when the row closes
--   closed_at       when the job that claimed the row ended with it
--   outcome         completed | refused | failed
--   outcome_reason  short reason code (status_guard, legal_hold, ...)
--
-- Tenancy: platform record. Deliberately no org_id column and no foreign key
-- to organizations or partners: the row must outlive the organization it
-- names, because the erasure it authorizes deletes that organization. Same
-- shape as backup_erasure_manifests: no tenant axis, so no cascade / merge /
-- export registration; forced RLS with a single system-only policy. breeze_app
-- keeps SELECT/INSERT/UPDATE (the claim is an UPDATE); DELETE/TRUNCATE are
-- revoked here and re-revoked at boot by ensureAppRole.
--
-- Idempotent; no inner BEGIN/COMMIT; writes no rows.

CREATE TABLE IF NOT EXISTS org_job_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                text NOT NULL,
  subject_org_id      uuid NOT NULL,
  survivor_org_id     uuid,
  subject_partner_id  uuid,
  requested_by        uuid,
  basis               text NOT NULL,
  confirmation        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  claimed_at          timestamptz,
  claimed_by_job      text,
  closed_at           timestamptz,
  outcome             text,
  outcome_reason      text,
  CONSTRAINT org_job_requests_kind_chk
    CHECK (kind IN ('tenant_erasure', 'org_merge')),
  CONSTRAINT org_job_requests_basis_chk
    CHECK (basis IN ('platform_admin', 'org_merge', 'merge_shell', 'archive_purge', 'evidence_hold_release')),
  CONSTRAINT org_job_requests_merge_shape_chk
    CHECK (kind <> 'org_merge' OR (
      survivor_org_id IS NOT NULL
      AND subject_partner_id IS NOT NULL
      AND requested_by IS NOT NULL
      AND survivor_org_id <> subject_org_id
      AND basis = 'org_merge'
    )),
  CONSTRAINT org_job_requests_erasure_shape_chk
    CHECK (kind <> 'tenant_erasure' OR (
      survivor_org_id IS NULL
      AND (basis <> 'platform_admin' OR requested_by IS NOT NULL)
    )),
  CONSTRAINT org_job_requests_expiry_chk CHECK (expires_at > created_at),
  CONSTRAINT org_job_requests_claim_chk
    CHECK ((claimed_at IS NULL) = (claimed_by_job IS NULL)),
  CONSTRAINT org_job_requests_closed_chk
    CHECK ((closed_at IS NULL) = (outcome IS NULL)
      AND (closed_at IS NULL OR claimed_at IS NOT NULL)),
  CONSTRAINT org_job_requests_outcome_chk
    CHECK (outcome IS NULL OR outcome IN ('completed', 'refused', 'failed')),
  CONSTRAINT org_job_requests_outcome_reason_chk
    CHECK (outcome_reason IS NULL OR (closed_at IS NOT NULL AND length(outcome_reason) <= 64)),
  CONSTRAINT org_job_requests_closed_confirmation_chk
    CHECK (closed_at IS NULL OR confirmation IS NULL)
);

CREATE INDEX IF NOT EXISTS org_job_requests_subject_idx
  ON org_job_requests (subject_org_id, kind);

ALTER TABLE org_job_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_job_requests FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_job_requests_system_only ON org_job_requests;
CREATE POLICY org_job_requests_system_only
  ON org_job_requests
  FOR ALL
  USING      (current_setting('breeze.scope', true) = 'system')
  WITH CHECK (current_setting('breeze.scope', true) = 'system');
REVOKE DELETE, TRUNCATE ON org_job_requests FROM breeze_app;
GRANT SELECT, INSERT, UPDATE ON org_job_requests TO breeze_app;
