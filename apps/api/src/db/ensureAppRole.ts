import postgres from 'postgres';
import { selectAppRolePassword } from './requestDatabaseConfig';

/**
 * Ensures a non-superuser, non-BYPASSRLS role `breeze_app` exists and has the
 * minimum privileges required to run the API. The main DATABASE_URL typically
 * points at a superuser (e.g. the Postgres image's POSTGRES_USER), which
 * bypasses every RLS policy. The API should connect as `breeze_app` instead so
 * that row-level security is actually enforced.
 *
 * This runs from autoMigrate (which connects as the admin) because that is the
 * one place at startup where we have an admin connection and can afford to do
 * DDL. It is idempotent and safe to re-run.
 *
 * Returns `true` if the role was created/updated, `false` if the call was
 * skipped because neither password env var is set. Callers that need
 * `breeze_app` to exist (e.g. autoMigrate, before applying RLS-policy
 * migrations) should check the return value and fail fast with a pointed
 * error rather than let Postgres surface an unrelated-looking
 * `role "breeze_app" does not exist` failure many files later.
 */
export async function ensureAppRole(): Promise<boolean> {
  const connectionString =
    process.env.DATABASE_URL || 'postgresql://breeze:breeze@localhost:5432/breeze';

  // The password the breeze_app role should be (re)set to. In dev we fall back
  // to POSTGRES_PASSWORD so the same password works for both admin and app.
  const password = selectAppRolePassword() ?? '';

  if (!password) {
    console.warn(
      '[ensure-app-role] Neither BREEZE_APP_DB_PASSWORD nor POSTGRES_PASSWORD is set — skipping breeze_app role setup. RLS will NOT be enforced against the admin connection.',
    );
    return false;
  }

  const client = postgres(connectionString, { max: 1 });

  try {
    // 1. Create the role if it doesn't exist. NOSUPERUSER + NOBYPASSRLS is the
    //    whole point — these flags are why RLS will actually apply.
    //
    //    If the role already exists we deliberately do NOT run
    //    `ALTER ROLE ... WITH NOSUPERUSER NOBYPASSRLS`, because on managed
    //    Postgres platforms (DigitalOcean, AWS RDS, etc.) the admin user is
    //    itself non-superuser and is blocked from altering the SUPERUSER
    //    attribute — even a no-op `NOSUPERUSER → NOSUPERUSER` call raises
    //    "ERROR: permission denied to alter role / Only roles with the
    //    SUPERUSER attribute may change the SUPERUSER attribute."
    //    The role was created with the right attributes on first run;
    //    there is nothing to reconcile on subsequent runs. Production startup
    //    enforcement probes the effective request pool role and hard-fails if
    //    rolsuper or rolbypassrls has drifted (see databaseStartup.ts).
    await client.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'breeze_app') THEN
          CREATE ROLE breeze_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT;
        END IF;
      END $$;
    `);

    // 2. Set the password. Postgres does not allow bind parameters in
    //    ALTER ROLE ... PASSWORD, and DO-block params can't be type-inferred
    //    inside EXECUTE, so we build the literal ourselves by doubling single
    //    quotes (the standard SQL string escape). Password comes from env vars
    //    (BREEZE_APP_DB_PASSWORD or POSTGRES_PASSWORD), not user input.
    const escapedPassword = password.replace(/'/g, "''");
    await client.unsafe(`ALTER ROLE breeze_app WITH PASSWORD '${escapedPassword}'`);

    // RLS predicates inflate plan costs past jit_above_cost, so short reads
    // pay more to compile than to run. Only a speed setting: never fail boot.
    await client
      .unsafe('ALTER ROLE breeze_app SET jit = off')
      .catch((err) => console.warn('[ensure-app-role] could not turn jit off for breeze_app:', err));

    // 3. Grant CONNECT on whichever database we are currently attached to
    //    (don't hardcode "breeze" — the compose file allows POSTGRES_DB to be
    //    overridden). TEMPORARY too, explicitly: the AI chargeback monthly
    //    close (services/aiChargeback/chargeRun.ts, #7608) freezes its
    //    candidate set in a CREATE TEMP TABLE, and PostgreSQL's default PUBLIC
    //    TEMP grant is commonly revoked by hardened or managed databases.
    const dbRow = await client`SELECT current_database() AS db`;
    const dbName = dbRow[0]?.db as string | undefined;
    if (dbName) {
      // Quote the identifier to be safe against unusual db names.
      const quoted = '"' + dbName.replace(/"/g, '""') + '"';
      await client.unsafe(`GRANT CONNECT ON DATABASE ${quoted} TO breeze_app`);
      await client.unsafe(`GRANT TEMPORARY ON DATABASE ${quoted} TO breeze_app`);
    }

    // 4. Table/sequence privileges + default privileges so future migrations
    //    that create new tables automatically grant access to breeze_app.
    await client.unsafe(`
      GRANT USAGE ON SCHEMA public TO breeze_app;
      GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON ALL TABLES IN SCHEMA public TO breeze_app;
      GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO breeze_app;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, REFERENCES ON TABLES TO breeze_app;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO breeze_app;
    `);

    // 5. Per-table privilege overrides that MUST survive the blanket GRANT above.
    //    The launch-readiness audit_logs append-only invariant (Task 1; migration
    //    `2026-05-25-a-audit-log-append-only.sql`) revokes UPDATE/DELETE on
    //    audit_logs from breeze_app. The blanket GRANT in step 4 silently
    //    re-permits those, so we must re-revoke here on every boot. The trigger
    //    in the migration is the last line of defense — but the GRANT half of
    //    the belt-and-suspenders pair has to actually stick to be worth shipping.
    //
    //    Wrapped in DO ... IF EXISTS because ensureAppRole runs both BEFORE and
    //    AFTER migrations (autoMigrate.ts:366 and :432). On a fresh DB the first
    //    call lands before the audit_logs table itself exists; without the
    //    existence check, startup would crash.
    await client.unsafe(`
      DO $$
      BEGIN
        IF to_regclass('public.org_autopay_consents') IS NOT NULL THEN
          REVOKE UPDATE,DELETE,TRUNCATE ON org_autopay_consents FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='audit_logs') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM breeze_app;
          -- The append-only trigger fires per-row on UPDATE/DELETE only;
          -- TRUNCATE is statement-level and bypasses the trigger entirely.
          -- Belt-and-suspenders: revoke TRUNCATE from PUBLIC too so a future
          -- engineer who adds TRUNCATE to a blanket GRANT (or grants it to a
          -- new role inheriting from breeze_app) doesn't silently open the
          -- bypass. Idempotent re-revoke is a no-op.
          REVOKE TRUNCATE ON TABLE audit_logs FROM PUBLIC;
        END IF;
        -- audit_log_chain is also append-only from breeze_app's perspective:
        -- the chain seal trigger + REVOKE in migration -g- together enforce
        -- immutability, but the blanket GRANT above re-permits UPDATE/DELETE.
        -- Re-revoke here so the privilege restriction actually sticks on boot.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='audit_log_chain') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log_chain FROM breeze_app;
          -- The blanket sequence GRANT in step 4 also re-permits UPDATE (setval)
          -- on chain_seq. setval() lets breeze_app rewind or jump the sequence,
          -- causing PK collisions and sealing failures — DoS-grade. Revoke UPDATE
          -- only; SELECT (currval) and USAGE (nextval via column DEFAULT) are safe
          -- and harmless to keep. The INSERT DEFAULT calls nextval as the table
          -- owner, so USAGE alone is sufficient for normal sealing.
          IF EXISTS (SELECT 1 FROM information_schema.sequences WHERE sequence_schema='public' AND sequence_name='audit_log_chain_chain_seq_seq') THEN
            REVOKE UPDATE ON SEQUENCE audit_log_chain_chain_seq_seq FROM breeze_app;
            GRANT USAGE ON SEQUENCE audit_log_chain_chain_seq_seq TO breeze_app;
          END IF;
        END IF;
        -- audit_chain_anchors (issue #916) is the external anchor — append-only
        -- from breeze_app's perspective in exactly the same way as
        -- audit_log_chain: the immutable trigger + REVOKE in migration -c-
        -- enforce it, but the blanket GRANT above re-permits UPDATE/DELETE.
        -- Re-revoke here so the restriction sticks on every boot.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='audit_chain_anchors') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_chain_anchors FROM breeze_app;
          -- The blanket sequence GRANT in step 4 re-permits UPDATE (setval) on
          -- the anchor's serial sequence. setval() lets breeze_app rewind/jump
          -- anchor_seq, breaking the monotonic anchor ordering the off-box
          -- verifier relies on — DoS-grade, identical to the chain_seq case
          -- above. Revoke UPDATE only; USAGE (nextval via INSERT DEFAULT) and
          -- SELECT (currval) stay.
          IF EXISTS (SELECT 1 FROM information_schema.sequences WHERE sequence_schema='public' AND sequence_name='audit_chain_anchors_anchor_seq_seq') THEN
            REVOKE UPDATE ON SEQUENCE audit_chain_anchors_anchor_seq_seq FROM breeze_app;
            GRANT USAGE ON SEQUENCE audit_chain_anchors_anchor_seq_seq TO breeze_app;
          END IF;
        END IF;
        -- Agent health evidence is append-only except for trusted tenant
        -- restamping during a device move. The migration trigger protects the
        -- evidence fields; this override keeps ordinary app-role UPDATE and
        -- TRUNCATE unavailable after the blanket grants above run at boot.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='agent_health_observations') THEN
          REVOKE UPDATE, TRUNCATE ON TABLE agent_health_observations FROM breeze_app;
          REVOKE TRUNCATE ON TABLE agent_health_observations FROM PUBLIC;
        END IF;
        -- Software inventory observations are retained evidence. The migration
        -- grants the app role only read/append/delete capabilities, but the
        -- blanket grant above runs at every boot, so re-revoke direct UPDATE
        -- and TRUNCATE here. The structural UPDATE RLS policy and immutable
        -- trigger remain in place for trusted tenant restamping.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='software_inventory_observations') THEN
          REVOKE UPDATE, TRUNCATE ON TABLE software_inventory_observations FROM breeze_app;
          REVOKE TRUNCATE ON TABLE software_inventory_observations FROM PUBLIC;
        END IF;
        -- Reconstruction material clocks are maintained only by trusted
        -- SECURITY DEFINER triggers. The API may read them for incremental
        -- exports, but direct writes could suppress or forge change signals.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='partner_export_device_material_state') THEN
          REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE partner_export_device_material_state FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='partner_export_site_material_state') THEN
          REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE partner_export_site_material_state FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='partner_export_configuration_org_state') THEN
          REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE partner_export_configuration_org_state FROM breeze_app;
        END IF;
        -- #3922: llm_egress_events records what an LLM egress attempt DID --
        -- which host, which resolved IP, allowed or blocked. Nothing in the API
        -- updates it (the recorder only INSERTs), and a tenant-reachable role
        -- that can rewrite the blocked flag after the fact turns the audit trail
        -- into a claim. The migration narrows the GRANT, but step 4's blanket
        -- GRANT ... UPDATE ... ON ALL TABLES re-permits it on the very next
        -- boot, so the narrowing only sticks if it is re-applied here.
        -- DELETE stays: the table is in CORE_ORG_CASCADE_DELETE_ORDER and org
        -- erasure has to be able to remove these rows.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='llm_egress_events') THEN
          REVOKE UPDATE, TRUNCATE ON TABLE llm_egress_events FROM breeze_app;
        END IF;
        -- Preview features per partner (#13604): a grant row is only inserted
        -- or deleted, in system scope (services/partnerFeaturePreviews.ts).
        -- No request path rewrites a stored reason or switch-on time.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='partner_feature_previews') THEN
          REVOKE UPDATE, TRUNCATE ON TABLE partner_feature_previews FROM breeze_app;
        END IF;
        -- #6605: breeze_version_history is platform bookkeeping written only
        -- at boot over the migration connection (upgradePreflightRunner.ts).
        -- The request role may read it (the admin deprecations view) but a
        -- request-path write could forge or erase what the next upgrade
        -- preflight believes this deployment ran.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='breeze_version_history') THEN
          REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE breeze_version_history FROM breeze_app;
        END IF;
        -- PAM ownership-epoch lineage (#8203, migrations/2026-12-17-130000):
        -- written ONLY by the SECURITY DEFINER devices triggers
        -- breeze_device_ownership_epoch_init/_advance. A direct app-role
        -- INSERT could forge an epoch and wedge the next move (PK clash) or,
        -- once the PAM chain anchors to epochs (W2), fake an ownership era.
        -- SELECT stays (RLS-filtered reads), DELETE stays (device permanent
        -- deletion + org erasure).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='device_ownership_epochs') THEN
          REVOKE INSERT, UPDATE, TRUNCATE ON TABLE device_ownership_epochs FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='device_ownership_epoch_closures') THEN
          REVOKE INSERT, UPDATE, TRUNCATE ON TABLE device_ownership_epoch_closures FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='pam_ledger_retirements') THEN
          REVOKE INSERT, UPDATE, TRUNCATE ON TABLE pam_ledger_retirements FROM breeze_app;
        END IF;
        -- PAM ownership-epoch transfer switch (#8208, migrations/2026-12-30-210000):
        -- the authority the device-move guard trusts over the forgeable
        -- breeze.* GUCs. The request role must hold NO privilege on it (it
        -- can claim system scope, so RLS alone would not stop it); it is read
        -- only through SECURITY DEFINER breeze_pam_epoch_transfer_enabled().
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='pam_epoch_transfer_config') THEN
          REVOKE ALL ON TABLE pam_epoch_transfer_config FROM breeze_app;
        END IF;
        -- Ledger of policy text changes (migrations/2027-02-18-130000-org-access-statement-predicate.sql):
        -- owner-only. The request role must hold NO privilege on it (it can
        -- claim system scope, so RLS alone would not stop it).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='breeze_policy_predicate_ledger') THEN
          REVOKE ALL ON TABLE breeze_policy_predicate_ledger FROM breeze_app;
        END IF;
        -- Backup snapshot id tombstones: ids that may never be issued again.
        -- Only ever appended (by triggers on backup_snapshot_id_reservations
        -- and by storage reclaim); nothing may rewrite or remove one, or an
        -- id could be handed out twice.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='backup_snapshot_id_tombstones') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE backup_snapshot_id_tombstones FROM breeze_app;
        END IF;
        -- Org-erasure backup fences: the record of what an erased org's backup
        -- storage was. Storage GC never reclaims a fenced prefix/key, so a
        -- rewrite or removal here would re-expose those objects to reclaim.
        -- Append-only for the app role (services/backupErasureFence.ts).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='backup_erasure_manifests') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE backup_erasure_manifests FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='backup_erasure_targets') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE backup_erasure_targets FROM breeze_app;
        END IF;
        -- Its referenced-key cache may be updated (retry state) but never
        -- deleted: removing a resolved row is harmless (GC re-reads), but the
        -- table is not the app's to prune.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='backup_erasure_fence_refs') THEN
          REVOKE DELETE, TRUNCATE ON TABLE backup_erasure_fence_refs FROM breeze_app;
        END IF;
        -- Erasure / merge request records: claimed and completed by UPDATE,
        -- never removed by the app (services/orgJobRequests.ts).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='org_job_requests') THEN
          REVOKE DELETE, TRUNCATE ON TABLE org_job_requests FROM breeze_app;
        END IF;
        -- #4371 — WRITER-PATH MATRIX for the six tables re-revoked below.
        --
        -- The original bug: pam_actuation_results shipped a migration REVOKE
        -- with no matching re-revoke here, so the blanket GRANT in step 4
        -- silently restored it every boot. Closing that gap is not enough on
        -- its own: every LEGITIMATE writer of these tables (device permanent-
        -- delete, device org-move, org merge, org erasure) also has to keep
        -- working under the now-real privilege wall, or the fix just trades
        -- one bug for a different one. Below is the audit — table, what
        -- breeze_app keeps vs loses, and how each writer path copes:
        --
        --  pam_actuation_results   UPDATE/DELETE/TRUNCATE all revoked (full
        --                          append-only). Device delete: DELETE
        --                          routes through breeze_audit_admin +
        --                          breeze.allow_audit_retention='1'
        --                          (DEVICE_CASCADE_AUDIT_ADMIN_TABLES,
        --                          deviceDeletion.ts). Device org-move:
        --                          N/A — a device with PAM history cannot
        --                          move orgs at all (devices_pam_history_
        --                          move_guard / PamDeviceMoveBlockedError;
        --                          also excluded from the generic org_id
        --                          cascade discovery, migrations/2026-09-17-
        --                          pam-device-move-guard.sql). Org merge:
        --                          'blocks-merge' (orgMergeRegistry.ts) — a
        --                          loser org holding any row refuses the
        --                          merge outright. Org erasure: breeze_
        --                          audit_admin (AUDIT_ADMIN_REQUIRED_TABLES,
        --                          tenantCascade.ts). No app path ever needs
        --                          breeze_app UPDATE/DELETE — full
        --                          privilege-wall protection.
        --
        --  agent_rollback_events   UPDATE/DELETE/TRUNCATE all revoked (full
        --                          append-only). Device delete: same
        --                          breeze_audit_admin escalation as above.
        --                          Device org-move: restamped by the
        --                          SECURITY DEFINER breeze_cascade_device_
        --                          org_id() trigger (migrations/2026-05-18-
        --                          device-child-orgid-cascade.sql), not an
        --                          app-role UPDATE — DEVICE_ORG_FK_CASCADE_
        --                          TABLES in routes/devices/core.ts skips
        --                          the redundant app-level statement. Org
        --                          merge: 'leave-for-erasure' (orgMerge
        --                          Registry.ts) — no role can ever UPDATE
        --                          it, so a repoint was never valid. Org
        --                          erasure: breeze_audit_admin. Full
        --                          privilege-wall protection.
        --
        --  ml_feedback_events      UPDATE/DELETE revoked (TRUNCATE too, as
        --                          defense-in-depth — see the audit_logs/
        --                          agent_health_observations pattern above).
        --                          No device_id column, so neither device
        --                          delete nor device org-move ever touch it.
        --                          Org merge: 'leave-for-erasure'. Org
        --                          erasure: breeze_audit_admin. Full
        --                          privilege-wall protection.
        --
        --  peripheral_policy_      UPDATE/DELETE/TRUNCATE all revoked (full
        --  delivery_events         append-only, #4806 fixup). Device
        --                          org-move: restamped by the SECURITY
        --                          DEFINER breeze_cascade_device_org_id()
        --                          trigger (migrations/2026-05-18-device-
        --                          child-orgid-cascade.sql), not an app-role
        --                          UPDATE — DEVICE_ORG_FK_CASCADE_TABLES in
        --                          routes/devices/core.ts skips the
        --                          redundant app-level statement, same as
        --                          agent_rollback_events above. Device
        --                          delete: DELETE routes through breeze_
        --                          audit_admin (same escalation set as
        --                          above). Org merge: 'leave-for-erasure'
        --                          (orgMergeRegistry.ts) — no role can ever
        --                          UPDATE it, so a repoint was never valid,
        --                          same reclassification as agent_rollback_
        --                          events. Org erasure: breeze_audit_admin.
        --                          Full privilege-wall protection — closes
        --                          the residual gap tracked as issue #4806.
        --
        --  automation_action_      Only TRUNCATE revoked; UPDATE/DELETE stay
        --  results                 granted. NOT an append-only table by
        --                          design (no append-only trigger exists for
        --                          it at all) — TRUNCATE-only was always a
        --                          defense-in-depth bulk-wipe guard, not part
        --                          of an append-only contract. No writer path
        --                          needs TRUNCATE (grep confirms no app code
        --                          issues one), so nothing to reconcile.
        --
        --  device_software_        Only TRUNCATE revoked; UPDATE/DELETE stay
        --  inventory_state         granted. Same as automation_action_results:
        --                          genuinely mutable current-device-state
        --                          (unlike its append-only sibling
        --                          software_inventory_observations above),
        --                          no append-only trigger, no writer path
        --                          needs TRUNCATE.
        --
        -- Verified against real Postgres: apps/api/src/__tests__/integration/
        -- ensureAppRoleAppendOnlyPrivileges.integration.test.ts (privilege
        -- shape) plus the specific writer-path suites (pamActuationLifecycle,
        -- quickSupportChain, deviceDeleteDiscoveredAssetLink, agentRunMove
        -- Semantics, deviceMoveOrgCurrency, orgMergeRegistry, ticketDraftsRls,
        -- inboundEmailContactRequester).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ml_feedback_events') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE ml_feedback_events FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='peripheral_policy_delivery_events') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE peripheral_policy_delivery_events FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='agent_rollback_events') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE agent_rollback_events FROM breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='pam_actuation_results') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE pam_actuation_results FROM breeze_app;
        END IF;
        -- script_proposal_reviews (AI script authoring, 2026-10-16-100100):
        -- append-only review evidence. Org erasure deletes it as
        -- breeze_audit_admin with breeze.allow_audit_retention='1'
        -- (AUDIT_ADMIN_REQUIRED_TABLES); org merge leaves it in place.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='script_proposal_reviews') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE script_proposal_reviews FROM breeze_app;
        END IF;
        -- ai_operator_task_events (AI Operator recipe library E2,
        -- 2026-10-26-160000): append-only task timeline. Org erasure deletes
        -- it as breeze_audit_admin with breeze.allow_audit_retention='1'
        -- (AUDIT_ADMIN_REQUIRED_TABLES); org merge leaves it in place.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ai_operator_task_events') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE ai_operator_task_events FROM breeze_app;
        END IF;
        -- ai_operator_plan_approval_effects (Recipe Library E4, #6169,
        -- 2026-12-23-190000): an approved effect set is evidence of what a
        -- human authorized. UPDATE only — DELETE stays so the task cascade
        -- and org erasure can reap it without an admin connection; a BEFORE
        -- UPDATE trigger backs this up for every role.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ai_operator_plan_approval_effects') THEN
          REVOKE UPDATE ON TABLE ai_operator_plan_approval_effects FROM breeze_app;
        END IF;
        -- contract_documents (signed agreements, #9075 W4b, 2027-01-06-150000):
        -- append-only evidence. Table-level UPDATE/DELETE/TRUNCATE revoked;
        -- the column-level UPDATE (contract_id, org_id) that link-later,
        -- contract adopt and the org-merge re-point write is re-granted right
        -- after (a table-level REVOKE also drops column grants). The
        -- contract_documents_append_only trigger limits org_id to the merge.
        -- Org erasure deletes as breeze_audit_admin with
        -- breeze.allow_audit_retention='1' (AUDIT_ADMIN_REQUIRED_TABLES).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='contract_documents') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE contract_documents FROM breeze_app;
          GRANT UPDATE (contract_id, org_id) ON TABLE contract_documents TO breeze_app;
        END IF;
        -- ai_invocations (AI model registry W02, #7600, 2026-11-14-100300):
        -- append-only invocation ledger. Org erasure and retention delete it as
        -- breeze_audit_admin with breeze.allow_audit_retention='1'. The
        -- table-level REVOKE also drops column privileges, so the column-level
        -- UPDATE (org_id) the org-merge repoint needs is re-granted right after.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ai_invocations') THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON TABLE ai_invocations FROM breeze_app;
          GRANT UPDATE (org_id) ON TABLE ai_invocations TO breeze_app;
        END IF;
        -- ai_usage_charge_claims (AI chargeback W10, #7608, 2026-11-26-100200):
        -- write-once claims. The blanket GRANT in step 4 re-permits table
        -- UPDATE; keep it column-scoped to org_id (the org-merge repoint).
        -- DELETE stays granted: org erasure deletes claims as breeze_app.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ai_usage_charge_claims') THEN
          REVOKE UPDATE ON TABLE ai_usage_charge_claims FROM breeze_app;
          GRANT UPDATE (org_id) ON TABLE ai_usage_charge_claims TO breeze_app;
        END IF;
        -- automation_occurrence_claims (Tool Catalog W06, #5221,
        -- 2027-01-09-100000): append-only cross-engine occurrence claims. The
        -- blanket GRANT in step 4 re-permits table UPDATE; keep it
        -- column-scoped to org_id (the org-merge repoint). DELETE stays
        -- granted: org erasure and the automation cascade delete claims as
        -- breeze_app. The append-only trigger backs this up for every role.
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='automation_occurrence_claims') THEN
          REVOKE UPDATE, TRUNCATE ON TABLE automation_occurrence_claims FROM breeze_app;
          GRANT UPDATE (org_id) ON TABLE automation_occurrence_claims TO breeze_app;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='automation_action_results') THEN
          REVOKE TRUNCATE ON TABLE automation_action_results FROM breeze_app;
          REVOKE TRUNCATE ON TABLE automation_action_results FROM PUBLIC;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='device_software_inventory_state') THEN
          REVOKE TRUNCATE ON TABLE device_software_inventory_state FROM breeze_app;
          REVOKE TRUNCATE ON TABLE device_software_inventory_state FROM PUBLIC;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ai_budget_reservations') THEN
          REVOKE TRUNCATE ON TABLE ai_budget_reservations FROM breeze_app;
          REVOKE TRUNCATE ON TABLE ai_budget_reservations FROM PUBLIC;
        END IF;
        -- ai_credit_debits (#9451, 2027-01-03-100000): the durable debit
        -- outbox. TRUNCATE would wipe owed debits with no per-row trace; the
        -- blanket GRANT in step 4 does not grant it, but re-revoke it on every
        -- boot like the other append-only tables (#4371).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='ai_credit_debits') THEN
          REVOKE TRUNCATE ON TABLE ai_credit_debits FROM breeze_app;
          REVOKE TRUNCATE ON TABLE ai_credit_debits FROM PUBLIC;
        END IF;
        -- security_scan_sweeps (#6263 W05, 2027-01-04-140000): IOC sweep
        -- execution records; the migration revokes TRUNCATE like the other
        -- tenant tables of its shape, so re-revoke it on every boot (#4371).
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='security_scan_sweeps') THEN
          REVOKE TRUNCATE ON TABLE security_scan_sweeps FROM breeze_app;
        END IF;
      END $$;
    `);

    console.log('[ensure-app-role] breeze_app role ensured (NOSUPERUSER, NOBYPASSRLS)');
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[ensure-app-role] failed: ${message}`);
    throw err;
  } finally {
    await client.end();
  }
}
