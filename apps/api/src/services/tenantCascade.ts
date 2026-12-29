/**
 * Tenant Cascade Service (Task 30 — GDPR org-wide erasure)
 *
 * Provides the authoritative list of `org_id`-scoped public tables, plus
 * a `cascadeDeleteOrg(orgId, performedBy)` helper that walks every such
 * table and removes the org's rows in FK-safe order.
 *
 * The list is authoritative. A contract test
 * (`__tests__/integration/tenantCascade.integration.test.ts`) cross-
 * checks `getOrgCascadeDeleteOrder()` against `information_schema.columns`
 * and the documented `INTENTIONAL_UNSCOPED` allowlist mirror — a new
 * `org_id`-columned table that isn't in the cascade list will fail CI.
 *
 * FK-safe deletion strategy:
 *   We do NOT trust a hand-maintained topo order; FKs change.
 *   Instead, at delete time we query `pg_constraint` for the FK graph
 *   amongst the listed tables and topologically sort children-first.
 *   Tables outside the org-cascade set that hold FK references *into*
 *   the set (rare; e.g. `device_commands`) are handled by their own
 *   explicit pre-clear step in the same transaction.
 *
 * Auth/RLS:
 *   Cascade runs under `withSystemDbAccessContext`. The caller is
 *   already gated by platformAdmin + MFA at the route layer; the
 *   service does not re-check authorization — but it DOES require
 *   an explicit `performedBy` user id for the audit trail.
 *
 * audit_logs special-casing:
 *   - `audit_logs` is in the cascade list (it has an `org_id` column).
 *   - `breeze_app` cannot DELETE from `audit_logs` (Task 29 trigger);
 *     the cascade runs `SET LOCAL ROLE breeze_audit_admin` +
 *     `SET LOCAL breeze.allow_audit_retention = '1'` for that one table
 *     (and the other AUDIT_ADMIN_REQUIRED_TABLES), or, when
 *     AUDIT_ADMIN_DATABASE_URL is set, runs those steps on the dedicated
 *     breeze_audit_admin connection instead (#11929).
 *   - The `tenant.erasure` audit event itself is written with
 *     `org_id = NULL` BEFORE the cascade so it survives the cascade.
 *
 * The cascade is destructive and unrecoverable beyond Postgres PITR.
 */

import { sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { extractRowCount } from '../db/rowCount';
import { hasDedicatedAuditAdminPool, withAuditAdminTransaction } from '../db/auditAdminPool';
import { withExtensionOrgCascade } from '../extensions/tenancyRegistry';
import { createAuditLog } from './auditService';
import { assertNoUnresolvedIsolation, findUnresolvedIsolations, NetworkIsolationUnresolvedError } from './networkIsolation/lifecycle';
// Self-import so cascadeDeletePartner calls cascadeDeleteOrg /
// topologicalCascadeOrder through the module namespace. This keeps those
// internal calls interceptable by `vi.spyOn(mod, ...)` (an ESM live-binding
// reference, which bare in-module calls bypass).
import * as self from './tenantCascade';
import { pgErrorCode, retryOnTransientLockError } from '../utils/pgErrors';
import { deleteObjectKeys } from './ticketAttachmentStorage';
import { getBlobStorage } from './artifacts/blobStorage';
import { deleteObjects } from './s3Storage';
import { releaseSendingDomainsForPartner } from './emailDomains/domainRelease';
import { deleteOriginDeviceTopologyAlerts } from './siteOwnedAlerts';
import { ErasureClaimLostError } from './orgJobRequests';
import { captureMessage } from './sentry';
import {
  EVIDENCE_HOLD_LINEAGE_DEPTH_CAP,
  EVIDENCE_HOLD_RELEASED_ACTION,
  EVIDENCE_HOLD_RETAINED_TABLES,
  EVIDENCE_HOLD_SCOPED_ERASURE_KEY,
  EVIDENCE_HOLD_SCRUBBED_ORG_COLUMNS,
  deleteEvidenceHold,
  findEvidenceHold,
  listHeldLineage,
  listHoldsBySurvivor,
} from './orgEvidenceHold';
import { removeScreenshotFiles } from './screenshotFiles';
import { ORG_LIFECYCLE_INTERNAL_SETTINGS_KEYS } from './orgSettingsInternalKeys';
import { removePatchReportFiles } from './patchReportFiles';
import { deleteTicketMail, isTicketMailStep, type TicketMailStep } from './ticketMailErasure';
import { countOrgSandboxesPendingDestroy, destroyOrgLiveSandboxes } from './workspace/orgSandboxTeardown';
import { advanceUserEpochs, revokeAllRefreshFamilies, runPostCommitCleanup } from './authLifecycle';
import {
  captureBackupErasureFence,
  setBackupErasureContext,
  type BackupErasureFenceCounts,
} from './backupErasureFence';
import {
  findActiveBackupLegalHold,
  findPolicyBackupLegalHoldInContext,
  type BackupLegalHoldSource,
} from './erasureBackupLegalHold';

type StorageKeyRow = { storageKey: string | null };
type CountRow = { count: number | string };

function rowsFromExecute<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? rows as T[] : [];
}

/** Opens the transaction of one erasure step. */
type StepTransaction = <T>(fn: () => Promise<T>, label?: string) => Promise<T>;
const plainStep: StepTransaction = (fn, label) => dbModule.withSystemDbAccessContext(fn, label);

async function deleteSoftwareCatalogsAndObjects(
  owner: { orgId: string } | { partnerId: string },
  inStep: StepTransaction = plainStep,
): Promise<{ catalogs: number; versions: number }> {
  return inStep(async () => {
    // Hold every parent until its catalog row is deleted. Upload paths take
    // KEY SHARE on this row before writing bytes, so an upload already in
    // flight either commits before the inventory below or fails after this
    // transaction removes the parent.
    await dbModule.db.execute('orgId' in owner
      ? sql`
          SELECT id FROM software_catalog
          WHERE org_id = ${owner.orgId}::uuid
          ORDER BY id FOR UPDATE
        `
      : sql`
          SELECT id FROM software_catalog
          WHERE partner_id = ${owner.partnerId}::uuid
          ORDER BY id FOR UPDATE
        `);
    const selected = 'orgId' in owner
      ? await dbModule.db.execute(sql`
          SELECT v.s3_key AS "storageKey"
          FROM software_versions v
          WHERE v.catalog_id IN (
            SELECT id FROM software_catalog WHERE org_id = ${owner.orgId}::uuid
          )
          ORDER BY v.catalog_id, v.id FOR UPDATE
        `)
      : await dbModule.db.execute(sql`
          SELECT v.s3_key AS "storageKey"
          FROM software_versions v
          WHERE v.catalog_id IN (
            SELECT id FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid
          )
          ORDER BY v.catalog_id, v.id FOR UPDATE
        `);
    // Deployment rows can target either a stored version or a package-manager
    // install method. Lock both child families in the same order used by the
    // direct delete path so neither FK can be inserted after the inventory.
    await dbModule.db.execute('orgId' in owner
      ? sql`
          SELECT m.id FROM software_install_methods m
          WHERE m.catalog_id IN (
            SELECT id FROM software_catalog WHERE org_id = ${owner.orgId}::uuid
          )
          ORDER BY m.catalog_id, m.id FOR UPDATE
        `
      : sql`
          SELECT m.id FROM software_install_methods m
          WHERE m.catalog_id IN (
            SELECT id FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid
          )
          ORDER BY m.catalog_id, m.id FOR UPDATE
        `);
    const keys = [...new Set(rowsFromExecute<StorageKeyRow>(selected)
      .map((row) => row.storageKey)
      .filter((key): key is string => Boolean(key)))];

    // deployment_results/software_deployments were cleared earlier in the
    // cascade, but a writer can commit a new deployment in that interval. The
    // child FOR UPDATE locks above fence both deployment target arms. The
    // catalog lock also fences new software_inventory references. Recheck all
    // stable non-cascading FKs after the locks and before irreversible storage.
    const deploymentRefs = 'orgId' in owner
      ? await dbModule.db.execute(sql`
          SELECT count(*)::int AS count
          FROM software_deployments d
          WHERE d.software_version_id IN (
                  SELECT v.id FROM software_versions v
                  WHERE v.catalog_id IN (
                    SELECT id FROM software_catalog WHERE org_id = ${owner.orgId}::uuid
                  )
                )
             OR d.install_method_id IN (
                  SELECT m.id FROM software_install_methods m
                  WHERE m.catalog_id IN (
                    SELECT id FROM software_catalog WHERE org_id = ${owner.orgId}::uuid
                  )
                )
        `)
      : await dbModule.db.execute(sql`
          SELECT count(*)::int AS count
          FROM software_deployments d
          WHERE d.software_version_id IN (
                  SELECT v.id FROM software_versions v
                  WHERE v.catalog_id IN (
                    SELECT id FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid
                  )
                )
             OR d.install_method_id IN (
                  SELECT m.id FROM software_install_methods m
                  WHERE m.catalog_id IN (
                    SELECT id FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid
                  )
                )
        `);
    const deploymentCount = Number(rowsFromExecute<CountRow>(deploymentRefs)[0]?.count ?? 0);
    const inventoryRefs = 'orgId' in owner
      ? await dbModule.db.execute(sql`
          SELECT count(*)::int AS count FROM software_inventory i
          WHERE i.catalog_id IN (
            SELECT id FROM software_catalog WHERE org_id = ${owner.orgId}::uuid
          )
        `)
      : await dbModule.db.execute(sql`
          SELECT count(*)::int AS count FROM software_inventory i
          WHERE i.catalog_id IN (
            SELECT id FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid
          )
        `);
    const inventoryCount = Number(rowsFromExecute<CountRow>(inventoryRefs)[0]?.count ?? 0);
    if (deploymentCount > 0 || inventoryCount > 0) {
      throw new Error(
        `software catalog deletion blocked by ${deploymentCount} concurrent deployment reference${deploymentCount === 1 ? '' : 's'} and ${inventoryCount} inventory reference${inventoryCount === 1 ? '' : 's'}; retry tenant erasure`,
      );
    }

    // deleteObjects itself no-ops on an empty array (s3Storage.ts: "never
    // send a zero-key delete"), but skip the call outright here too -- most
    // orgs/partners never uploaded a software artifact, and a mocked
    // deleteObjects in a caller's test (it is a shared module-level spy) has
    // no way to apply that same guard, so an unconditional call here shows up
    // as a spurious extra invocation in unrelated erasure-order assertions
    // (e.g. ticketAttachmentsRls.integration.test.ts's "s3 objects before
    // rows" test, which asserts deleteObjects was called exactly once for
    // ticket attachments).
    if (keys.length > 0) await deleteObjects(keys);

    const deletedVersions = 'orgId' in owner
      ? await dbModule.db.execute(sql`
          DELETE FROM software_versions
          WHERE catalog_id IN (SELECT id FROM software_catalog WHERE org_id = ${owner.orgId}::uuid)
        `)
      : await dbModule.db.execute(sql`
          DELETE FROM software_versions
          WHERE catalog_id IN (SELECT id FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid)
        `);
    const deletedCatalogs = 'orgId' in owner
      ? await dbModule.db.execute(sql`
          DELETE FROM software_catalog WHERE org_id = ${owner.orgId}::uuid
        `)
      : await dbModule.db.execute(sql`
          DELETE FROM software_catalog WHERE partner_id = ${owner.partnerId}::uuid
        `);
    return {
      catalogs: extractRowCount(deletedCatalogs),
      versions: extractRowCount(deletedVersions),
    };
  }, 'tenantCascade.softwareVersionObjects');
}

/**
 * Authoritative list of `org_id`-scoped public tables that participate
 * in the GDPR cascade. Order is alphabetical for determinism — the
 * actual DELETE order is computed at runtime from the FK graph.
 *
 * Discovery query used to generate this list:
 *   SELECT DISTINCT table_name
 *   FROM information_schema.columns
 *   WHERE table_schema = 'public' AND column_name = 'org_id'
 *
 * Plus `organizations` itself (id-keyed, no `org_id` column).
 *
 * The contract test (`tenantCascade.integration.test.ts`) verifies this
 * list is the complete set — any new `org_id` table breaks CI.
 */
const CORE_ORG_CASCADE_DELETE_ORDER: ReadonlyArray<string> = Object.freeze([
  'access_reviews',
  'account_deletion_requests',
  'action_intents',
  'agent_health_observations',
  'agent_logs',
  // agreement_request_recipients / agreement_requests (#8865 W1b): children
  // before parent (recipients → requests is a composite ON DELETE CASCADE FK).
  // contract_documents.agreement_request_id → agreement_requests is ON DELETE
  // SET NULL, so a list position ahead of contract_documents is safe;
  // topologicalCascadeOrder() deletes contract_documents first regardless.
  'agreement_request_recipients',
  'agreement_requests',
  'ai_action_plans',
  'ai_action_reviews',
  // ai_agent_circuit_state / ai_agent_fix_watches (Wave 6 PR 2, #3828): sort
  // here alphabetically (before ai_agent_runs) even though
  // ai_agent_fix_watches FK-references ai_agent_runs/ai_agents, which sort
  // AFTER it — position-independent because every FK on both tables carries
  // an explicit ON DELETE, so topologicalCascadeOrder()'s runtime
  // pg_constraint read is what actually orders the DELETE, not this list's
  // alphabetization (same reasoning as ai_unattended_exposure below).
  'ai_agent_circuit_state',
  'ai_agent_fix_watches',
  // ai_agent_graduation (P2-5, #4192): both FKs carry an explicit ON
  // DELETE (agent_id CASCADE, promoted_intent_id/org_id composite SET
  // NULL) so position relative to ai_agents/action_intents is cosmetic —
  // topologicalCascadeOrder()'s runtime pg_constraint read orders the
  // actual DELETE, not this list's alphabetization.
  'ai_agent_graduation',
  // ai_agent_impact_daily (P2-6, #4193): derived daily rollup. Its ONLY FK
  // is org_id -> organizations ON DELETE CASCADE, so it has no
  // child-before-parent constraint of its own and
  // topologicalCascadeOrder()'s runtime pg_constraint read orders the real
  // DELETE.
  'ai_agent_impact_daily',
  // ai_agent_op_evidence (P2-5, #4192): both FKs carry an explicit ON
  // DELETE (agent_id CASCADE, run_id/org_id composite SET NULL) — same
  // position-independence reasoning as ai_agent_graduation above.
  'ai_agent_op_evidence',
  'ai_agent_runs',
  // ai_agent_schedules (P2-2, #4189): dual-owner config. org override rows
  // cascade with the org; partner rows have org_id NULL and are untouched by
  // an org erasure. FK to ai_agents is ON DELETE CASCADE and ai_agent_runs →
  // schedule_id is SET NULL, so relative position is cosmetic (topological
  // order decides the real DELETE order).
  'ai_agent_schedules',
  'ai_agents',
  // ai_alert_verdicts (Phase 2 wave P2-1, #4187): references ai_agent_runs
  // (ON DELETE CASCADE) and action_intents (SET NULL). Both carry an
  // explicit ON DELETE, so position relative to them does not matter for FK
  // direction — topologicalCascadeOrder()'s runtime pg_constraint read
  // orders the actual DELETE, not this list's alphabetization (same
  // reasoning as ai_unattended_exposure above).
  'ai_alert_verdicts',
  // ai_budget_alert_events (#4388, W01): durable outbox row, FK org_id ON
  // DELETE CASCADE. No cross-references to ai_budgets, so its position is
  // pure alphabetization ('_' sorts before letters under localeCompare).
  'ai_budget_alert_events',
  // ai_budget_reservations: durable pre-dispatch spend fence,
  // Shape 1 with NOT NULL org_id ON DELETE CASCADE. It also carries a
  // composite (session_id, org_id) FK to ai_sessions with a column-scoped
  // ON DELETE SET NULL (session_id) — that FK has an explicit ON DELETE, so
  // like the neighbours above the real DELETE order comes from
  // topologicalCascadeOrder()'s runtime pg_constraint read, not this array.
  // The alphabetical position happens to be children-before-parents anyway
  // ('ai_budget_reservations' < 'ai_sessions').
  'ai_budget_reservations',
  'ai_budgets',
  'ai_cost_usage',
  // ai_credit_debits (#9451): keyed credit debit outbox, shape 1, NOT NULL
  // org_id ON DELETE CASCADE. Leaf: no FKs in, and source_id deliberately has
  // no FK (ai_agent_runs / ai_invocations), so its position is alphabetical.
  'ai_credit_debits',
  // AI device file read policy: only the org override row cascades; the
  // partner default has org_id NULL and never participates.
  'ai_data_policies',
  // ai_invocations (AI model registry W02, #7600): shape 1, APPEND-ONLY
  // (REVOKE UPDATE/DELETE from breeze_app + ai_invocations_append_only), so it
  // is ALSO in AUDIT_ADMIN_REQUIRED_TABLES. Leaf: FK out to organizations only,
  // no FKs in (provenance ids are snapshots).
  'ai_invocations',
  // ai_model_assignments (AI model registry W02, #7600): org_id XOR partner_id.
  // Only ORG override rows are cascade participants; partner-wide rows have
  // org_id NULL and go with the partner. FKs out only: organizations
  // (cascade + a deferrable composite), partner_ai_models (partner axis, not in
  // this list), partners. Nothing references it.
  'ai_model_assignments',
  // AI model registry W08b (#7606): snapshot of the dropped legacy AI model
  // config. Partner axis (shape 3) like legacy_labour_pricing_archive; org_id
  // is metadata on org-level rows. Its composite (org_id, partner_id) FK to
  // organizations is also ON DELETE CASCADE (W08 D12: the previous release's
  // cascade list does not know the table, so a rollback must not abort an
  // erasure on it). Nothing references it.
  'ai_model_registry_legacy_archive',
  // AI Operator thin slice (#5205 W03, #5208). All three are Shape 1 with a
  // NOT NULL org_id, so all three are required here.
  //   - ai_operator_operations references action_intents and ai_agent_runs,
  //     both of which sort EARLIER in this alphabetical list. That is fine:
  //     both FKs are ON DELETE SET NULL (restricted to the referencing column
  //     so org_id survives), and topologicalCascadeOrder()'s runtime
  //     pg_constraint read — not this list — decides the real DELETE order.
  //   - ai_operator_task_outbox carries org_id of its own, unlike
  //     intent_outbox (which is INTENTIONAL_UNSCOPED and rides its parent's
  //     ON DELETE CASCADE), so it needs its own entry here.
  //   - ai_operator_tasks references ai_agents ON DELETE RESTRICT, so tasks
  //     MUST be deleted before agents. That too is the runtime topological
  //     sort's job, not this array's — the alphabetical position is cosmetic
  //     here exactly as it is for the two entries above. Stated only so a
  //     reader knows the RESTRICT edge exists and is load-bearing somewhere.
  // #9981: per-provider-account reservations. Shape 1, NOT NULL org_id; a
  // composite (task_id, org_id) FK to ai_operator_tasks ON DELETE CASCADE.
  'ai_operator_account_reservations',
  'ai_operator_operations',
  'ai_operator_plan_approval_effects',
  'ai_operator_plan_approvals',
  // Recipe Library wave E2 (#6167). All four are Shape 1 with a NOT NULL
  // org_id, so all four are required here. localeCompare puts '_' ahead of
  // letters, which is why …_task_target_accounts precedes …_task_targets and
  // both precede …_tasks. topologicalCascadeOrder()'s runtime pg_constraint
  // read is what actually orders the DELETEs (children first); the
  // alphabetical position here is what tenantCascade.test.ts asserts.
  //
  // ai_operator_task_events is APPEND-ONLY (REVOKE DELETE from breeze_app plus
  // an immutability trigger), so it is ALSO in AUDIT_ADMIN_REQUIRED_TABLES
  // below. Membership here without membership there is a runtime
  // `permission denied` in the middle of a GDPR erasure.
  'ai_operator_task_events',
  'ai_operator_task_outbox',
  'ai_operator_task_steps',
  'ai_operator_task_target_accounts',
  'ai_operator_task_targets',
  'ai_operator_tasks',
  // Execution plane W01 (spec §6.1): artifact rows. Child of ai_agent_runs via
  // the composite (run_id, org_id) FK, ON DELETE CASCADE — topologicalCascadeOrder()
  // reads that edge from pg_constraint and deletes these before the runs. Blob
  // bytes are pre-cleared in cascadeDeleteOrg step 1a-bis BEFORE any row goes,
  // because the row is the only index to the key.
  'ai_run_artifacts',
  // Execution plane W02 (#5713): one row per sandbox instance, Shape 1 with a
  // NOT NULL org_id, so an entry here is mandatory. Its only outbound FK is
  // the composite (run_id, org_id) -> ai_agent_runs ON DELETE CASCADE, and
  // ai_agent_runs sorts EARLIER in this alphabetical list — harmless, because
  // the FK carries an explicit ON DELETE and topologicalCascadeOrder()'s
  // runtime pg_constraint read, not this array, decides the real DELETE order.
  'ai_run_workspaces',
  'ai_screenshots',
  // AI script authoring W04 (#5612). ai_script_lane_state is per-org circuit
  // state (PK org_id); ai_script_policies is dual-owner config whose PARTNER
  // rows have org_id NULL and are therefore never cascade participants —
  // only the org GRANT row is deleted here.
  'ai_script_lane_state',
  'ai_script_policies',
  'ai_sessions',
  // ai_unattended_exposure (Wave 5 Part A, #3827): blast-cap ledger. Sorts
  // here alphabetically (after ai_sessions, before alert_correlation_groups)
  // even though it FK-references ai_agents/ai_agent_runs, which sort BEFORE
  // it — position-independent because every FK on this table carries an
  // explicit ON DELETE (CASCADE for agent_id/run_id/the org composite, SET
  // NULL for intent_id), so topologicalCascadeOrder()'s runtime pg_constraint
  // read is what actually orders the DELETE, not this list's alphabetization.
  'ai_unattended_exposure',
  // ai_usage_charge_* (AI chargeback W10, #7608): shape 1. claims → charges is
  // the only FK between them (claims first; NO ACTION, so the order matters);
  // run_id is a snapshot id (no FK). Neither is append-only, so neither is in
  // AUDIT_ADMIN_REQUIRED_TABLES.
  'ai_usage_charge_claims',
  'ai_usage_charge_runs',
  'ai_usage_charges',
  'alert_correlation_groups',
  'alert_correlation_members',
  // Principal-namespaced external ticket refs cascade with their alert/org.
  'alert_external_refs',
  'alert_rules',
  'alert_templates',
  'alerts',
  'analytics_dashboards',
  'api_keys',
  'asset_checkouts',
  'asset_physical_placements',
  'assist_requests',
  'audit_baseline_apply_approvals',
  'audit_baseline_results',
  'audit_baselines',
  'audit_chain_anchors',
  'audit_log_chain',
  'audit_logs',
  'audit_policy_states',
  'audit_retention_policies',
  'automation_action_results',
  // Tool Catalog W06 (#5221, 2027-01-09-100000): automation-wide occurrence
  // claims; org XOR partner (partner-wide rows, org_id NULL, are untouched by
  // an org erasure). automation_id -> automations is ON DELETE CASCADE.
  'automation_occurrence_claims',
  'automation_policies',
  'automation_resource_bindings',
  'automation_run_device_results',
  'automations',
  'autopay_setup_attempts',
  'backup_chains',
  'backup_configs',
  'backup_jobs',
  'backup_policies',
  'backup_profiles',
  // Backup Provider Integration W01 (#6008). Three org_id tables; the fourth
  // (backup_provider_connections) is partner-axis with no org_id and is erased
  // by cascadeDeletePartner's information_schema partner_id sweep instead.
  // Alphabetical by localeCompare puts device_history before devices ('_' <
  // 's'), which also happens to be children-before-parents — but the real
  // DELETE order comes from topologicalCascadeOrder()'s live pg_constraint
  // read, and every FK among these three carries an explicit ON DELETE
  // CASCADE, so position here is determinism, not correctness.
  'backup_provider_customers',
  'backup_provider_device_history',
  'backup_provider_devices',
  // Restore authorizations: org_id denormalised from the restore target
  // device; every FK except organizations (snapshot, device, token,
  // recovery: CASCADE; user: SET NULL), so position is determinism, not
  // correctness.
  'backup_restore_authorizations',
  'backup_seed_series',
  'backup_sla_configs',
  'backup_sla_events',
  // Snapshot attestations: org_id denormalised from the device; every FK
  // except organizations (snapshot, job, device) is ON DELETE CASCADE, so
  // position is determinism, not correctness.
  'backup_snapshot_attestations',
  // Snapshot id ownership: org_id with device_id; every FK is CASCADE or SET
  // NULL. Deleting a row tombstones its id (trigger), so erasure never frees
  // an id for reuse.
  'backup_snapshot_id_reservations',
  'backup_snapshot_retirements',
  'backup_snapshots',
  // Storage key history: config_id and verified_by_user_id are SET NULL, so
  // position is determinism, not correctness.
  'backup_storage_credential_history',
  // Multipart uploads of write-scoped storage sessions (FKs CASCADE).
  'backup_storage_session_uploads',
  // Brokered storage sessions: org_id denormalised from the executing device;
  // every FK (command, both devices, snapshot, config) is ON DELETE CASCADE,
  // so position is determinism, not correctness.
  'backup_storage_sessions',
  'backup_tree_checkpoints',
  'backup_verifications',
  'bare_metal_recoveries',
  'billing_link_tokens',
  'billing_notice_outbox',
  'billing_payment_settings',
  'brain_device_context',
  'browser_extensions',
  'browser_policies',
  'browser_policy_violations',
  // Business-hours calendars (#8973 W4, 2027-01-03-160000): org_id XOR
  // partner_id config tables; the three children copy the owner pair. Every
  // child FK is ON DELETE CASCADE to its parent, and the children sort before
  // the parent under localeCompare ('business_calendar_…' < 'business_calendars').
  // tickets.sla_calendar_revision_id and org_ticket_settings.business_calendar_id
  // are ON DELETE SET NULL back-edges that close no cycle, so the topological
  // order already deletes those referencing rows first and no
  // CASCADE_ORDER_SET_NULL_EDGE_BREAKS entry is needed.
  'business_calendar_holidays',
  'business_calendar_intervals',
  'business_calendar_revisions',
  'business_calendars',
  'c2c_backup_configs',
  'c2c_backup_items',
  'c2c_backup_jobs',
  'c2c_connections',
  'c2c_consent_sessions',
  'caller_verification_destinations',
  'caller_verification_policies',
  'caller_verification_subject_bindings',
  'caller_verifications',
  'capacity_predictions',
  'capacity_thresholds',
  'catalog_item_org_pricing',
  'circuit_served_sites',
  'circuit_terminations',
  'circuits',
  'cis_baseline_results',
  'cis_baselines',
  'cis_remediation_actions',
  'client_ai_org_policies',
  'client_ai_prompt_templates',
  'client_ai_tenant_mappings',
  'client_ai_usage',
  'cipp_devices',
  'cipp_groups',
  'cipp_licenses',
  'cipp_mfa',
  'cipp_sync_runs',
  'cipp_tech_commands',
  'cipp_tenant_mappings',
  'config_policy_backup_settings',
  'config_policy_onedrive_libraries',
  'config_policy_onedrive_settings',
  'configuration_policies',
  'connection_health_incidents',
  // contact_custom_field_values is a leaf of contacts (ON DELETE CASCADE) and
  // carries org_id; deleted before contacts during tenant erasure.
  'contact_custom_field_values',
  // NB: 'contact_external_links' sorts BEFORE 'contacts' — localeCompare puts
  // the '_' in 'contact_' ahead of the 's' in 'contacts' (the same
  // prefix-extension trap noted below for custom_field_definitions).
  'contact_external_links',
  // contact_roles is a child of contacts/sites/device_groups and must be
  // deleted before any of those parents during tenant erasure.
  'contact_roles',
  'contacts',
  // localeCompare puts the '_' in 'contract_billing_period_outcomes' ahead of
  // the 's' in 'contract_billing_periods' — the same prefix-extension trap
  // documented above for contact_external_links/contacts. Verify with
  // `node --eval "console.log('contract_billing_period_outcomes'.localeCompare('contract_billing_periods'))"`
  // (-1) before moving either line.
  'contract_billing_period_outcomes',
  'contract_billing_periods',
  'contract_documents',
  'contract_hour_periods',
  'contract_lines',
  'contract_renewal_notices',
  'contract_skipped_billing_periods',
  // contract_template_versions sorts before contract_templates: localeCompare
  // puts '_' (versions) before 's' (templates) at the diverging character —
  // same prefix-extension trap as custom_field_definitions/customer_email_domains
  // above. FK-safe order is verified at runtime by topologicalCascadeOrder(),
  // not by this hand order, but membership must include both.
  'contract_template_versions',
  'contract_templates',
  'contracts',
  'custom_field_definitions',
  // NB: sorts AFTER custom_field_definitions — localeCompare puts the '_' in
  // 'custom_field' before the 'e' in 'customer' (the prefix-extension trap).
  'customer_email_domains',
  'delegant_m365_connections',
  // Items before sets — children before parents (both branch FKs are
  // ON DELETE CASCADE, but the cascade list deletes explicitly).
  // localeCompare already orders them that way ('i' < 's'); both sort after
  // 'delegant_m365_connections' ('e' < 'i') and before 'deployment_invites'
  // ('l' < 'p'). Partner-wide rows carry org_id NULL, so an org erasure never
  // touches them — only org-owned sets and their items.
  'deliverable_template_items',
  'deliverable_template_sets',
  'deployment_invites',
  'deployments',
  'device_agent_health_latest',
  'device_boot_metrics',
  // Third-party patch outcomes (#14129): current broken-install records. Their
  // (opened_outcome_id, org_id) key names patch_install_outcomes with NO ACTION on
  // delete, so this entry must stay before patch_install_outcomes.
  'device_broken_installs',
  'device_change_log',
  'device_config_state',
  'device_connections',
  // Leaf table (#3257 W05): ON DELETE CASCADE FKs to both devices and
  // custom_field_definitions, so no children of its own to order against.
  'device_custom_field_values',
  'device_disks',
  'device_event_logs',
  'device_external_links',
  'device_filesystem_cleanup_runs',
  'device_filesystem_scan_state',
  'device_filesystem_snapshots',
  // Leaf table (Fleet Designer W02, #5652): composite FK to devices ON DELETE
  // CASCADE, run FK ON DELETE SET NULL (run_id); no children of its own.
  'device_function_assessments',
  // #13824: group FK ON DELETE CASCADE; composite device FK (NO ACTION), so
  // deleted before devices, as memberships are.
  'device_group_admissions',
  'device_group_memberships',
  'device_groups',
  'device_hardware',
  'device_hardware_components',
  'device_hardware_events',
  'device_hardware_health',
  'device_ip_history',
  // #2138 — linked multi-boot profiles. The topo-sort deletes `devices` before
  // this (devices carries the FK to device_link_groups), so members are cleared
  // first and the group rows delete cleanly.
  'device_link_groups',
  // #5351 — per-slot memory inventory. Composite FK (device_id, org_id) ->
  // devices(id, org_id) ON DELETE CASCADE; leaf table, no children.
  'device_memory_modules',
  'device_metrics',
  // device_mtls_certificates (Wave 5 Task 2, security remediation): composite
  // FK (device_id, org_id) -> devices(id, org_id) ON UPDATE CASCADE ON DELETE
  // CASCADE DEFERRABLE INITIALLY DEFERRED, so it must be a child of devices in
  // the topological FK-safe order — this alphabetical slot (before
  // 'device_network') already satisfies that; topologicalCascadeOrder()
  // verifies it against pg_constraint at runtime regardless.
  'device_mtls_certificates',
  'device_network',
  // Network-isolation episodes (#10089, feature #10088). Composite FKs to
  // devices (ON DELETE CASCADE), incidents and incident_actions (ON DELETE
  // SET NULL (col)), all DEFERRABLE INITIALLY IMMEDIATE; this alphabetical
  // slot already precedes all three parents. Erasure while an episode is
  // unresolved is refused upstream (W1c, spec §3.6 item 6).
  'device_network_isolations',
  // Vendor update policy side (#11242): composite FK onto devices, leaf table.
  'device_oem_policy_side',
  // Vendor update status (#11068): composite FK onto devices, leaf table.
  'device_oem_update_status',
  // PAM ownership-epoch lineage (#8203). Closures FK -> epochs
  // (device_id, org_id, epoch) ON DELETE CASCADE, so closures sort (and
  // delete) first. Epochs carry no FK to devices (spec §4.4).
  'device_ownership_epoch_closures',
  'device_ownership_epochs',
  'device_patches',
  'device_process_samples',
  'device_recovery_keys',
  'device_registry_state',
  'device_reliability',
  'device_reliability_baselines',
  'device_reliability_history',
  'device_restore_point_attempts',
  'device_sessions',
  'device_software_inventory_state',
  'device_time_daily',
  'device_time_status',
  // Per-volume disk history (#13090). Alphabetical position; it also puts the
  // history (FK (volume_id, device_id) -> device_volumes(id, device_id) ON
  // DELETE CASCADE) before its catalog. Both carry a composite FK onto devices.
  'device_volume_usage_daily',
  'device_volumes',
  'device_vulnerabilities',
  'device_wake_attempts',
  'device_wake_status',
  'device_warranty',
  // #3834 — workload host inventory. Composite FK (device_id, org_id) ->
  // devices(id, org_id) ON DELETE CASCADE; leaf tables, no children.
  'device_workload_runtimes',
  'device_workloads',
  'devices',
  'diagnostic_access_grants',
  'discovered_assets',
  'discovery_jobs',
  // Learned networks (#12369 W01a): grants cascade from the profile and the fingerprint.
  'discovery_profile_snmp_grants',
  'discovery_profiles',
  'dns_event_aggregations',
  'dns_filter_integrations',
  'dns_policies',
  'dns_security_events',
  // Documentation (Weavestream) client mappings: partner-axis rows carrying a
  // nullable org_id (the mapped Breeze client). Deleted with the org.
  'documentation_company_mappings',
  'dr_executions',
  'dr_plan_groups',
  'dr_plans',
  // EDR provider framework W01 (#8164 / #8165). Four org_id tables; the fifth
  // (edr_connections) is partner-axis with no org_id and is erased by
  // cascadeDeletePartner's information_schema partner_id sweep instead.
  // edr_tenants is partner-axis too but carries the nullable org_id MAPPING
  // target, so an erased org's tenant rows go with it. Alphabetical happens to
  // be children-before-parents (actions -> detections -> endpoints -> tenants);
  // every FK among them is ON DELETE CASCADE or SET NULL (col), so position is
  // determinism — topologicalCascadeOrder()'s live pg_constraint read is the
  // real DELETE order.
  'edr_actions',
  'edr_detections',
  'edr_endpoints',
  'edr_tenants',
  'elevation_audit',
  'elevation_requests',
  // Endpoint live chat (#8743 W03). messages -> conversations (conversation_id,
  // org_id) FK is ON DELETE CASCADE; both also cascade from devices.
  'endpoint_conversation_messages',
  'endpoint_conversations',
  // Endpoint messaging (#8742 W02). receipts -> deliveries -> endpoint_messages
  // FKs are all ON DELETE CASCADE; topologicalCascadeOrder() orders the live
  // FK graph regardless of position.
  'endpoint_message_deliveries',
  'endpoint_message_receipts',
  'endpoint_messages',
  'enrollment_keys',
  'escalation_policies',
  'event_delivery_receipts',
  'executive_summaries',
  // ai_memory_blocks: deliberately absent — no `org_id` column (owner_org_id); owner rows cascade by FK; see migration 2027-01-04-110100-ai-memory-blocks.sql header (Wisp W03, w00 A9).
  // AI Suggested Fixes W1: fix_memory is dual-owner (org_id XOR partner_id).
  // Org rows cascade with the org; partner rows (org_id NULL) are untouched by
  // an org erasure and are rebuilt by jobs/tenantErasure.ts afterwards. FKs out
  // only (scripts/script_versions/playbooks CASCADE, users SET NULL).
  'fix_memory',
  // fix_outcomes: one row per attempt, leaf table (FKs out only, all with an
  // explicit ON DELETE). Cascades after nothing that references it.
  'fix_outcomes',
  // Fleet Designer W03 (#5653): apply ledger. report_run_id FK is ON DELETE
  // CASCADE (report_runs is in this list too, #4247), org_id reached here too —
  // either order is a no-op for the other. Leaf table, no children.
  'fleet_design_applied_items',
  'fleet_finding_devices',
  'fleet_findings',
  'fleet_remediation_run_targets',
  'fleet_remediation_runs',
  // Tool Catalog W04 (#5219, 2027-01-06-130000-flow-runs.sql). flow_run_steps
  // -> flow_runs (run_id, org_id) and flow_runs -> flow_versions are ON DELETE
  // CASCADE; action_intents(requesting_flow_run_id, org_id) -> flow_runs is
  // ON DELETE RESTRICT, so topologicalCascadeOrder() (live pg_constraint)
  // deletes action_intents before flow_runs whatever the position here.
  // flow_versions is org XOR partner like flows: partner-wide publications
  // (org_id NULL) are untouched by an org erasure.
  // Tool Catalog W5 (#5220, 2027-01-06-160000): flow_usage_counters and
  // flow_webhook_deliveries both cascade from flows and carry org_id (nullable:
  // partner-wide flows). flow_webhook_deliveries(run_id, org_id) -> flow_runs is
  // a composite FK; the runtime order is computed topologically.
  // Tool Catalog W06 (#5221, 2027-01-09-100000): the conversion ledger, org XOR
  // partner; automation_id -> automations and flow_id -> flows are ON DELETE
  // CASCADE, so the runtime order is computed topologically.
  'flow_automation_conversions',
  'flow_run_steps',
  'flow_runs',
  'flow_usage_counters',
  'flow_versions',
  'flow_webhook_deliveries',
  // Tool Catalog W03 (#5218): org XOR partner flow documents. Its FKs to
  // ai_sessions / ai_agents / users are ON DELETE SET NULL, so it imposes no
  // child-before-parent constraint of its own.
  'flows',
  'google_workspace_connections',
  'group_membership_log',
  // W03 Task 12 (#6859): org-scoped, no device_id — the retirement recovery
  // outbox survives device-delete cascades by design; see hardwareHealth/retirementOutbox.ts.
  'hardware_alert_retirement_outbox',
  'helper_principal_tokens',
  'huntress_agents',
  'huntress_incidents',
  'huntress_integrations',
  'huntress_org_mappings',
  'hyperv_vms',
  'incident_actions',
  'incident_evidence',
  'incidents',
  'installer_bootstrap_tokens',
  'invoice_autopay_schedules',
  'invoice_collection_attempts',
  'invoice_documents',
  // Same '_' < 's' prefix-extension trap: invoice_line_devices sorts BEFORE
  // invoice_lines. It is also the FK child, so children-before-parents and
  // alphabetical order agree here — but the runtime topological sort
  // (topologicalCascadeOrder) is what actually orders the DELETEs.
  'invoice_line_devices',
  'invoice_lines',
  'invoice_payments',
  // #3792: refund history; FK child of invoices and invoice_stripe_payments.
  'invoice_refunds',
  'invoice_stripe_payments',
  'invoices',
  // Learned networks (#12369 W01a): children cascade from learned_networks; discovery_profiles' NO ACTION
  // network_id FK is satisfied because discovery_profiles is deleted first (topological order).
  'learned_network_devices',
  'learned_network_gateways',
  'learned_network_wan_addresses',
  'learned_networks',
  // #4628 W04b: snapshot of the dropped labour-pricing columns (org rows carry org_id).
  'legacy_labour_pricing_archive',
  'llm_egress_daily_rollups',
  'llm_egress_events',
  'local_vaults',
  'log_correlation_rules',
  'log_correlations',
  // One row per organization that forwards its event logs (2027-03-03-100600).
  'log_forwarding_cursors',
  'log_search_queries',
  // M365 tenant sync snapshots (spec §3). Alphabetical placement is the whole
  // contract for this array: tenantCascade.integration.test.ts asserts
  // localeCompare order, while FK-children-before-parents is asserted against
  // topologicalCascadeOrder()'s RUNTIME pg_constraint read — so
  // m365_sync_state sorting after m365_connections here is harmless even
  // though it FK-references it. None of these is append-only and none carries
  // an immutability trigger, so no AUDIT_ADMIN_REQUIRED_TABLES entry.
  'm365_ca_policies',
  'm365_connections',
  'm365_consent_sessions',
  'm365_intune_devices',
  'm365_license_skus',
  'm365_posture_rollups',
  'm365_secure_score_snapshots',
  // #5784 W05. Append-only interactive sign-in events. Its only FK is
  // org_id -> organizations, which is last in this array, so the
  // children-before-parents property holds. DELETE is granted (the retention
  // worker purges it), so no AUDIT_ADMIN_REQUIRED_TABLES entry either.
  'm365_signin_events',
  'm365_sync_state',
  'm365_users',
  'maintenance_windows',
  // #4622 — org-scoped hand-entered inventory. Not append-only and carrying no
  // immutability trigger, so no AUDIT_ADMIN_REQUIRED_TABLES entry.
  'manual_assets',
  'metric_anomalies',
  'metric_anomaly_candidates',
  // Episodes W01. FK children first is computed by topologicalCascadeOrder():
  // metric_anomalies.episode_id -> this table is ON DELETE SET NULL, and this
  // table -> alerts/users is ON DELETE SET NULL. No cycle.
  'metric_anomaly_episodes',
  'metric_anomaly_incidents',
  'metric_rollups',
  'metric_rollups_default',
  // migration_window_orgs (#8313, 2026-12-25-120000): partner-axis, but its
  // org_id names an org a migration window may import into, so erasing the
  // org drops it from every window. It references organizations (deleted
  // last) and migration_windows (a partner table, not in this list).
  'migration_window_orgs',
  'ml_feedback_events',
  // #5289. Deleting a definition cascades to its compiled alert template /
  // rule / automation rows and to every config_policy_monitors attachment, all
  // of which are listed earlier or reached by FK, so alphabetical order is also
  // a safe delete order here (asserted by tenantCascade.integration.test.ts).
  // W05c1 conversion ledger. outputs → conversions (ON DELETE CASCADE) and
  // conversions.policy_id → configuration_policies (SET NULL), outputs.monitor_id
  // → monitor_definitions (SET NULL): alphabetical order is also child-before-
  // parent here.
  'monitor_conversion_outputs',
  'monitor_conversions',
  'monitor_definitions',
  // #5290 — device-scoped operational rows. Both FK to monitor_definitions with
  // ON DELETE CASCADE, and monitor_device_state.current_episode_id FKs to
  // monitor_episodes with ON DELETE SET NULL, so neither ordering can raise an
  // FK violation and pure alphabetical order satisfies the children-before-
  // parents property too.
  'monitor_device_state',
  'monitor_episodes',
  'network_baselines',
  'network_change_events',
  // #5291 W04 - gained a denormalized org_id so a partner-wide parent's
  // results still reach a tenant. Sorts before 'network_monitors' under
  // localeCompare AND is its FK child, so child-before-parent holds.
  'network_monitor_results',
  'network_monitors',
  // #13018 printer supplies: children of snmp_devices through the composite
  // (snmp_device_id, org_id) FK (ON DELETE CASCADE), so they sort before it.
  'network_printer_daily_readings',
  'network_printer_supplies',
  'network_printer_supply_daily_readings',
  'network_printers',
  'network_topology',
  'notification_channels',
  'notification_routing_rules',
  'oauth_authorization_codes',
  'oauth_client_blocks',
  'oauth_grants',
  'oauth_refresh_tokens',
  'onedrive_device_state',
  'org_autopay_consents',
  'org_autopay_enrollments',
  'org_billing_profile_assignments',
  // org_custom_field_values is a leaf of organizations (ON DELETE CASCADE) and
  // carries org_id; deleted before organizations during tenant erasure.
  'org_custom_field_values',
  // org_documents (service deliverables W03). Alphabetical slot only: the list
  // is STATIC and alphabetised (the contract test asserts exactly that), while
  // the real delete order comes from topologicalCascadeOrder(), which reads FK
  // edges from pg_catalog at run time. service_deliverable_evidence is an FK
  // CHILD of org_documents (sd_evidence_document_org_fk), so the topological
  // pass necessarily emits it FIRST — verified by the "topological order has all
  // FK children appearing before their parents" case in
  // tenantCascade.integration.test.ts. The self-FK on supersedes_document_id is
  // ignored by that sort by design (one DELETE clears the whole org's rows).
  'org_documents',
  'org_payment_methods',
  'org_ticket_settings',
  // organization_external_links (#3242): external-system linkage rows. The
  // composite FK to organizations (id, partner_id) carries ON DELETE CASCADE,
  // but the table is enumerated here per the cascade contract test's
  // requirement that every org_id-columned table be listed for auditability.
  'organization_external_links',
  'organization_key_dates',
  'organization_users',
  'agent_rollback_events',
  'agent_rollback_directives',
  'pam_actuation_results',
  'pam_actuations',
  'pam_org_config',
  'pam_rules',
  'pam_signer_groups',
  // partner_api_idempotency_keys (2026-12-18, partner-api-tickets wave 3):
  // X-Idempotency-Key claims for Partner API ticket writes, bound to the
  // ticket they guard (ticket_id FK ON DELETE CASCADE — alphabetically before
  // 'tickets', so children-first holds) with a denormalized org_id (FK ON
  // DELETE CASCADE). Also on both org movers; enumerated per the contract.
  'partner_api_idempotency_keys',
  // partner_enrollment_key_idempotency (2026-08-09, partner-api-enrollment-keys):
  // Idempotency claim store for Partner API enrollment-key minting. org_id is a
  // direct FK to organizations (ON DELETE CASCADE already clears rows on org
  // delete; listed here anyway per the cascade contract test's requirement that
  // every org_id-columned public table be enumerated for auditability).
  'partner_enrollment_key_idempotency',
  'patch_compliance_reports',
  // Third-party patch outcomes (#14129): append-only install-outcome history. Parent of
  // device_broken_installs (deleted earlier); no device key.
  'patch_install_outcomes',
  'patch_jobs',
  'pax8_company_mappings',
  'pax8_contract_line_links',
  'pax8_order_lines',
  'pax8_orders',
  'pax8_subscription_snapshots',
  'peripheral_events',
  'peripheral_policies',
  'peripheral_policy_delivery_events',
  'peripheral_policy_device_states',
  'playbook_definitions',
  'playbook_executions',
  'plugin_installations',
  'plugin_instances',
  'plugins',
  // portal_access_requests (W3 #11380): shape 1; its (portal_user_id, org_id) FK
  // to portal_users is ON DELETE CASCADE, so it goes before its parent
  // 'portal_users' (child before parent). localeCompare: 'portal_access_policies'
  // < 'portal_access_requests' < 'portal_branding'.
  // portal_access_policies (W3 #11380): dual-axis sign-in policy (org XOR
  // partner). Only org-override rows carry org_id; partner-default rows are
  // swept by cascadeDeletePartner's partner_id pass. Cascade leaf.
  'portal_access_policies',
  'portal_access_requests',
  'portal_branding',
  // portal_directory_actions / portal_directory_runs (W8 #11385): shape 1.
  // Actions carry composite (x, org_id) FKs to runs, portal_user_identities and
  // portal_users (all ON DELETE CASCADE), so they go before every parent; runs
  // go before nothing they reference. localeCompare: 'portal_branding' <
  // 'portal_directory_actions' < 'portal_directory_runs' < 'portal_user_identities'.
  'portal_directory_actions',
  'portal_directory_runs',
  // portal_scim_tokens (W9 #11386): shape 1, a cascade leaf (references only
  // organizations and users). localeCompare: 'portal_directory_runs' <
  // 'portal_scim_tokens' < 'portal_user_identities'.
  'portal_scim_tokens',
  // Child of portal_users (composite FK, ON DELETE CASCADE) — before its parent.
  'portal_user_identities',
  'portal_users',
  'provision_credential_handles',
  'psa_connections',
  'quote_acceptances',
  'quote_blocks',
  'quote_images',
  'quote_lines',
  'quote_order_lines',
  'quote_orders',
  'quote_recipients',
  'quotes',
  'recovery_boot_media_artifacts',
  'recovery_key_access_events',
  'recovery_media_artifacts',
  'recovery_readiness',
  'recovery_tokens',
  'remediation_suggestions',
  'remote_sessions',
  // #4247: org_id XOR partner_id, pinned to the parent report's owner by
  // composite FKs. Sorts before `reports` (its parent). Partner-owned runs
  // (org_id NULL) go with the partner sweep's automatic partner_id discovery.
  // Inbound FKs (ai_agent_runs / device_function_assessments SET NULL;
  // fleet_design_applied_items / report_run_deliveries /
  // service_deliverable_evidence CASCADE) never block this delete.
  'report_runs',
  'report_schedule_recipients',
  // Multi-org report series W02: shape-1 target rows. FK to organizations is
  // NO ACTION (organizations is last); its series_id parent (report_series) is
  // partner-axis and outside this set. report_series itself goes with the
  // partner sweep (partner_id column).
  'report_series_org_targets',
  'reports',
  // BitLocker restart event receipts (#12321): device FK ON DELETE CASCADE.
  'restart_bitlocker_event_receipts',
  'restore_jobs',
  'roles',
  's1_actions',
  's1_agents',
  's1_integrations',
  's1_org_mappings',
  // s1_site_mappings is the legacy org-keyed mapping table retained as a
  // forensic record post-migration (see 2026-06-27-a-sentinelone-partner-mapping.sql).
  // It still carries org_id, so it must remain in the cascade list until dropped.
  's1_site_mappings',
  's1_threats',
  'saved_filters',
  'saved_queries',
  'script_categories',
  'script_execution_batches',
  'script_executions',
  'script_proposal_reviews',
  'script_proposals',
  'script_tags',
  'scripts',
  // #6960 W03: per-(device, vendor) security-agent coverage. Composite
  // (device_id, org_id) FK -> devices ON DELETE CASCADE; policy_id -> software_policies
  // ON DELETE SET NULL. Topological order handles the FKs at runtime.
  'security_agent_device_status',
  'security_policies',
  'security_posture_org_snapshots',
  'security_posture_snapshots',
  'security_scan_sweeps',
  'security_scans',
  'security_status',
  'security_threats',
  'sensitive_data_findings',
  'sensitive_data_policies',
  'sensitive_data_scans',
  // service_deliverable_* : evidence -> occurrences -> deliverables (children first);
  // localeCompare puts '_e' < '_o' < 's', so alphabetical order IS FK order here.
  'service_catalog_items',
  'service_catalogs',
  'service_deliverable_evidence',
  'service_deliverable_occurrences',
  'service_deliverables',
  'service_principals',
  'service_process_check_results',
  'sites',
  'sla_compliance',
  'sla_definitions',
  'snmp_devices',
  'snmp_metrics',
  'snmp_templates',
  'software_catalog',
  'software_deployments',
  'software_inventory',
  'software_inventory_observations',
  'software_policies',
  'software_policy_audit',
  'software_remediation_requests',
  // #8959 W3a removal runs. The target's composite (run_id, org_id) FK to the
  // run is ON DELETE CASCADE and the target sorts first anyway (children
  // before parents), the fleet remediation tables' situation.
  'software_removal_run_targets',
  'software_removal_runs',
  'software_upload_sessions',
  'sql_instances',
  'sso_providers',
  'sso_verified_domains',
  'storage_encryption_keys',
  // support_sessions (Quick Support): rows live in the partner's hidden
  // 'quick_support' org. enrollment_keys carries an ON DELETE CASCADE FK to
  // this table and sorts before it alphabetically, so the child is already
  // deleted first — no manual reordering needed.
  'support_sessions',
  // tenant_variables (#3409): dual-axis (org_id XOR partner_id). Only the
  // org-owned rows are reachable by the org cascade; partner-wide rows have
  // org_id NULL and are cleared by cascadeDeletePartner's dynamic partner_id
  // sweep instead. Cascade leaf — nothing FK-references it — so its position
  // only has to satisfy alphabetization ('support_sessions' <
  // 'tenant_variables' < 'ticket_alert_links' by localeCompare).
  'tenant_variables',
  'ticket_alert_links',
  // ticket_approval_requests (#4617): customer approval requests for held
  // ticket work. Shape 1 (direct org_id). Its (ticket_id, org_id) FK to tickets
  // is ON DELETE CASCADE, and time_entries_approval_request_fk points AT it with
  // ON DELETE SET NULL (approval_request_id) — so deleting it before
  // 'time_entries' only nulls the link ('tic' < 'tim'), never blocks.
  'ticket_approval_requests',
  // ticket_approval_settings (#4617): dual-axis approval policy (org XOR
  // partner). Only org-override rows carry org_id; partner-default rows are
  // swept by cascadeDeletePartner's partner_id pass. Cascade leaf.
  'ticket_approval_settings',
  // ticket_attachments (W08 #3902): comment photo/PDF attachments. Shape 1
  // (direct org_id, denormalised from tickets.org_id). ticket_id / comment_id
  // FKs are ON DELETE CASCADE; uploaded_by_user_id is ON DELETE SET NULL.
  // Cascade leaf — nothing FK-references it. localeCompare:
  // 'ticket_alert_links' < 'ticket_attachments' < 'ticket_email_links'
  // ('al' < 'at' < 'em'), and it precedes its FK parent 'tickets'.
  // S3 objects are cleared BEFORE this DELETE by the pre-step in
  // cascadeDeleteOrg — the rows are the only index to the object keys.
  'ticket_attachments',
  // ticket_checklist_items (#5783 W01): one tickable step on a ticket. Shape 1
  // (direct org_id, denormalised from tickets.org_id). The composite
  // (ticket_id, org_id) FK is ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE;
  // done_by_user_id / created_by are ON DELETE SET NULL. Cascade leaf — nothing
  // FK-references it. localeCompare: 'ticket_attachments' <
  // 'ticket_checklist_items' < 'ticket_drafts' ('at' < 'ch' < 'dr'), and it
  // precedes its FK parent 'tickets'. The FK would take the rows anyway, but
  // the cascade walks this array explicitly and an unlisted org_id table fails
  // tenantCascade.integration.test.ts.
  'ticket_checklist_items',
  // ticket_checklist_template_items before ticket_checklist_templates —
  // children before parents. Both branch FKs (template_id, org_id) and
  // (template_id, partner_id) are ON DELETE CASCADE, but the cascade list
  // deletes explicitly, so the child must still come first. localeCompare
  // already orders them that way ('_' < 's' at the diverging character, the
  // same prefix-extension trap as contract_template_versions /
  // contract_templates); verified with
  // `node --eval "console.log('ticket_checklist_template_items'.localeCompare('ticket_checklist_templates'))"`
  // => -1. Both sort after 'ticket_checklist_items' and before 'ticket_drafts'.
  // Partner-wide rows carry org_id NULL, so an org erasure never touches them —
  // only org-owned templates and their items.
  'ticket_checklist_template_items',
  'ticket_checklist_templates',
  // ticket_drafts (P2-4, #4191): the reply/resolution-note an agent proposes
  // for a ticket. Composite FKs to tickets(id, org_id) (ON DELETE CASCADE —
  // this row dies with its ticket) and to ai_agent_runs/action_intents(id,
  // org_id) (ON DELETE RESTRICT, mirroring action_intents' own
  // requestingAgentRunOrgFk) are all explicit-ON-DELETE, so position
  // relative to them is cosmetic — topologicalCascadeOrder()'s runtime
  // pg_constraint read orders the actual DELETE. localeCompare sorts this
  // BEFORE 'ticket_email_links' ('d' < 'e').
  'ticket_drafts',
  // ticket_email_links (spec 2026-08-15, outlook-tech-addin): cross-channel
  // email<->ticket association + idempotency ledger. Shape 1 (direct org_id).
  // ticket_id FK is ON DELETE CASCADE (child of tickets, deleted well before
  // this table's own position anyway); comment_id/linked_by FKs are ON
  // DELETE SET NULL. localeCompare sorts this BEFORE 'ticket_form_org_links'
  // ('e' < 'f').
  'ticket_email_links',
  // ticket_external_refs (Partner API tickets): a ticket's id in
  // an external PSA/ITSM, per service principal. FK child of tickets
  // (ON DELETE CASCADE) with a denormalized org_id; also on both org movers.
  'ticket_external_refs',
  // ticket_form_org_links (spec 2026-07-11): org allowlist for partner-wide
  // ticket_forms. Own org_id column is a direct FK to organizations (ON
  // DELETE CASCADE already clears rows on org delete; listed here anyway per
  // the cascade contract test's requirement that every org_id-columned table
  // be enumerated for auditability). localeCompare sorts this BEFORE
  // 'ticket_forms' (underscore < 's'), not after — verified against the
  // alphabetization contract test in tenantCascade.integration.test.ts.
  'ticket_form_org_links',
  // ticket_forms (spec 2026-07-10): dual-axis (org_id XOR partner_id) —
  // partner-wide forms are cleared via cascadeDeletePartner's dynamic
  // partner_id sweep (information_schema-driven), not a static list; this
  // entry only covers the org-owned axis of the GDPR org cascade.
  'ticket_forms',
  // ticket_import_org_maps (#8313 W4, 2027-01-20-100000): partner-axis, but
  // its org_id is the Breeze org a source org imports into, so erasing the org
  // drops it from every source's map. It references organizations (deleted
  // last) and ticket_import_sources (a partner table, not in this list).
  // localeCompare: 'ticket_forms' < 'ticket_import_org_maps' < 'ticket_links'.
  'ticket_import_org_maps',
  // ticket_links (#7900 W02): typed ticket-to-ticket links, shape 1 (direct
  // org_id). Both legs are composite (ticket_id, org_id) FKs to
  // tickets(id, org_id) ON DELETE CASCADE, so it is a child of `tickets` and
  // must precede it: localeCompare 'ticket_forms' < 'ticket_links' <
  // 'ticket_mailbox_connections', and 'ticket_links' < 'tickets'.
  'ticket_links',
  // ticket_mailbox_connections: Gmail rows carry org_id (Microsoft rows are
  // partner-scoped, org_id NULL and not matched by the org cascade). In the org
  // cascade so a merge repoints the Gmail row (REPOINT_TABLES) instead of the FK
  // cascade-deleting it with the loser org (#6592). localeCompare: 'ticket_forms'
  // < 'ticket_mailbox_connections' < 'ticket_outbox' ('f' < 'm' < 'o'); it
  // precedes its FK parent 'organizations'.
  'ticket_mailbox_connections',
  // ticket_outbox (wave 6 PR 3, #3828): transactional outbox for ticket
  // lifecycle events. Shape 1 (direct org_id, RLS-scoped — unlike
  // intent_outbox, which is intentionally unscoped). ticket_id FK is ON
  // DELETE CASCADE (child of tickets, deleted well before this table's own
  // position anyway). localeCompare sorts this BEFORE 'ticket_parts'
  // ('o' < 'p').
  'ticket_outbox',
  'offline_transition_effects',
  'ticket_parts',
  // Ticket routing rules (#8883 W5, 2027-01-04-120000). Dual-axis XOR config
  // table plus its org-links FK child (whose org_id is the allowlisted org).
  // localeCompare: 'ticket_parts' < 'ticket_routing_rule_org_links' <
  // 'ticket_routing_rules' < 'tickets' ('p' < 'r'; 'rule_' < 'rules'), so the
  // child precedes its parent. tickets.routing_rule_id -> rules is ON DELETE
  // SET NULL and closes no FK cycle, so it needs no
  // CASCADE_ORDER_SET_NULL_EDGE_BREAKS entry (the delete order is topological).
  'ticket_routing_rule_org_links',
  'ticket_routing_rules',
  'tickets',
  'time_entries',
  'time_series_metrics',
  // Tool catalog (#5215 / #5216). Child before parent: tool_source_tools
  // references tool_sources, so it must be deleted first. localeCompare agrees
  // (verified: 'tool_source_tools'.localeCompare('tool_sources') === -1), so
  // the alphabetical and FK-order properties do not fight here.
  'tool_source_tools',
  'tool_sources',
  'topology_change_outbox',
  'topology_collection_runs',
  'topology_collection_sources',
  'topology_config_template_versions',
  'topology_config_templates',
  'topology_device_presence',
  'topology_device_presence_days',
  'topology_diagnostic_runs',
  'topology_diagnostic_steps',
  // M3 interface samples: partitioned (raw/5m/1h -> daily leaves); the parent
  // is registered once, leaves are runtime partitions (metric_rollups model).
  'topology_interface_samples',
  'topology_interfaces',
  'topology_layout',
  'topology_layouts',
  'topology_manual_nodes',
  'topology_monitor_bindings',
  'topology_monitoring_policies',
  'topology_node_bindings',
  'topology_node_positions',
  'topology_nodes',
  'topology_observations',
  'topology_org_presence_state',
  'topology_policy_targets',
  'topology_probe_targets',
  'topology_relationship_support',
  'topology_relationships',
  'topology_site_fingerprints',
  'topology_site_state',
  'topology_site_template_bindings',
  'topology_telemetry_arms',
  'topology_view_exclusions',
  // trust_page_* : children -> trust_pages (children first); access_tokens -> access_requests.
  // localeCompare puts '_' before 's', so alphabetical order IS FK order here (and the
  // runtime topological sort handles FK direction regardless).
  'trust_page_access_requests',
  'trust_page_access_tokens',
  'trust_page_declarations',
  'trust_page_documents',
  'trust_page_faq_items',
  'trust_page_snapshots',
  'trust_page_subprocessors',
  'trust_pages',
  'tunnel_allowlists',
  'tunnel_sessions',
  'unifi_clients',
  'unifi_collectors',
  'unifi_controller_sites',
  'unifi_device_telemetry',
  'unifi_devices',
  'unifi_site_mappings',
  'user_notifications',
  'user_risk_events',
  'user_risk_policies',
  'user_risk_scores',
  'users',
  'vault_snapshot_inventory',
  'webhook_deliveries',
  'webhooks',
  // Wisp W02 (#9908): org-scoped grants only (partner-wide grants have org_id
  // NULL and leave with the partner). ai_agent_runs / ai_operator_tasks pin a
  // grant with ON DELETE RESTRICT FKs, so they must (and do) precede it; the
  // revisions go with the grant via ON DELETE CASCADE.
  'wisp_grants',
  // Wisp W04 (#9910). wisp_thread_attachments is shape 1 (its artifact's org);
  // wisp_thread_sessions is partner-axis but carries the attached session's
  // org_id. Both reference ai_run_artifacts / ai_sessions / organizations with
  // ON DELETE CASCADE and wisp_threads (a partner table, not in this list);
  // topologicalCascadeOrder() puts them before their parents.
  // wisp_threads.focus_org_id needs no step: its FK is ON DELETE SET NULL
  // (focus_org_id).
  // Wisp W05a (#9911). All three are partner-anchored / org-optional
  // (DUAL_AXIS_TENANT_TABLES): this pass deletes their org rows only; a
  // partner-level row (org_id NULL) leaves with the partner. Recipients
  // reference wisp_concerns ON DELETE CASCADE, and recipients + watches
  // reference wisp_grants ON DELETE CASCADE; topologicalCascadeOrder() puts
  // them before their parents.
  // Wisp check-in timers W01 (#10992). wisp_check_ins is the same
  // partner-anchored / org-optional shape (DUAL_AXIS_TENANT_TABLES): this pass
  // deletes its org rows only; a check-in on a partner-level thread (org_id
  // NULL) leaves with its thread / grant / partner. It references
  // wisp_threads, wisp_grants, users and organizations ON DELETE CASCADE;
  // topologicalCascadeOrder() puts it before its parents.
  'wisp_check_ins',
  'wisp_concern_recipients',
  'wisp_concerns',
  // Wisp autonomy ladder W03a (#12956). Shape 1; its one FK is org_id ->
  // organizations ON DELETE CASCADE. Its guard lets only system scope delete,
  // which is how this pass runs.
  'wisp_operation_promotions',
  'wisp_thread_attachments',
  // Wisp W08a (#9914). Partner-anchored / org-optional like wisp_concerns
  // (DUAL_AXIS_TENANT_TABLES): this pass deletes its org rows only; a
  // partner-level link (org_id NULL) leaves with its thread / partner. It
  // references wisp_threads, users and organizations ON DELETE CASCADE and
  // wisp_grants ON DELETE SET NULL (added_by_grant_id).
  'wisp_thread_links',
  // Wisp companion W02a (#10212). Same partner-anchored / org-optional shape:
  // this pass deletes its org posts only; a partner-level post (brief, digest,
  // org-less concern) leaves with its thread / partner. It references
  // wisp_threads and wisp_grants ON DELETE CASCADE, and wisp_concerns and
  // user_notifications ON DELETE SET NULL; topologicalCascadeOrder() puts it
  // before its parents.
  'wisp_thread_posts',
  'wisp_thread_sessions',
  'wisp_watches',
  // #6263 W03a. yara_rules.rule_set_id -> yara_rule_sets ON DELETE CASCADE,
  // so deleting the parent first is FK-safe; built-in rows (org_id NULL) are
  // never matched by an org erasure.
  'yara_rule_sets',
  'yara_rules',
  // organizations is id-keyed (no org_id column). Cleared last.
  'organizations',
]);

export function getOrgCascadeDeleteOrder(): readonly string[] {
  return withExtensionOrgCascade(CORE_ORG_CASCADE_DELETE_ORDER);
}

/** @deprecated Static core-only snapshot retained for call sites that predate extensions. */
export const ORG_CASCADE_DELETE_ORDER = CORE_ORG_CASCADE_DELETE_ORDER;

/**
 * Tables outside the org-cascade set that must still be cleared for one org,
 * either because they hold FK references INTO the set (most entries — without
 * a pre-clear the cascade's DELETEs violate an FK) or because they carry the
 * org's identity in a POLYMORPHIC column the cascade can never discover
 * (`accounting_entity_mappings`, below). Both shapes are invisible to
 * `information_schema.columns WHERE column_name = 'org_id'`, which is what the
 * cascade contract test enumerates — so neither is caught by CI, and both are
 * GDPR erasure gaps if omitted.
 *
 * `device_commands.device_id → devices.id`: agent WS path; system-scoped
 * by design. We clear by joining through devices.
 */
const ASSOCIATED_SYSTEM_SCOPED_TABLES: ReadonlyArray<{
  table: string;
  /**
   * `'unwire'` marks an entry whose clearSql is an UPDATE that releases an FK
   * (nulls the referencing column) and removes NO rows from `table`. The
   * FK-on-delete ledger uses it to keep `table` out of the set of parents an
   * erasure deletes from; the entry still counts as a pre-clear step for the
   * FK it releases. Absent means the entry DELETEs from `table`.
   */
  kind?: 'unwire';
  clearSql: (orgId: string) => ReturnType<typeof sql>;
  /**
   * Rows this entry's `clearSql` DELIBERATELY leaves behind, counted so the
   * erasure log says how many and why. Only `accounting_entity_mappings` has
   * one: a mapping that still owes QuickBooks a payment delete.
   */
  retainedSql?: (orgId: string) => ReturnType<typeof sql>;
  retainedWarning?: (count: number, orgId: string) => string;
}> = [
  {
    table: 'device_commands',
    clearSql: (orgId) => sql`
      DELETE FROM device_commands
      WHERE device_id IN (SELECT id FROM devices WHERE org_id = ${orgId})
    `,
  },
  // SSO FK children with NO org_id/partner_id column (#2195): they hang off
  // sso_providers/users, so without a pre-clear the cascade's DELETEs on
  // those parents fail on FK for any org that ever exercised SSO.
  // user_sso_identities keys off BOTH parents (its provider may be
  // partner-axis while the user is org-bound, and vice versa).
  {
    table: 'user_sso_identities',
    clearSql: (orgId) => sql`
      DELETE FROM user_sso_identities
      WHERE provider_id IN (SELECT id FROM sso_providers WHERE org_id = ${orgId})
         OR user_id IN (SELECT id FROM users WHERE org_id = ${orgId})
    `,
  },
  // sso_sessions.link_user_id, .reauth_user_id and .test_user_id all cascade on user delete;
  // the provider FK does not — which is what this provider-keyed clear is for.
  {
    table: 'sso_sessions',
    clearSql: (orgId) => sql`
      DELETE FROM sso_sessions
      WHERE provider_id IN (SELECT id FROM sso_providers WHERE org_id = ${orgId})
    `,
  },
  // access_review_items has no org_id of its own (its tenancy is its review's,
  // which may be partner-wide), and its role_id FK deliberately has NO
  // ON DELETE action: outside erasure a completed review's items are evidence
  // and must survive a later role delete (routes/roles.ts answers 409). Org
  // erasure deletes the org's own roles, so it clears the items that name
  // them first -- including items for users who survive the erasure (e.g. a
  // detached partner tech reviewed against this org's custom role). Items
  // naming another org's or a partner role are untouched. Items for a user
  // erasure deletes also go by ON DELETE CASCADE on user_id.
  {
    table: 'access_review_items',
    clearSql: (orgId) => sql`
      DELETE FROM access_review_items
      WHERE role_id IN (SELECT id FROM roles WHERE org_id = ${orgId})
    `,
  },
  // config_policy_assignments is deliberately NOT a step-1b pre-clear: the
  // rows are the input of the configuration-policy legal-hold check, so they
  // must outlive the walk's backup_snapshots step. They are cleared per
  // target inside the walk instead (CONFIG_POLICY_ASSIGNMENT_TARGET_CLEARS).
  // psa_ticket_mappings has NO org_id/partner_id column, so neither the org
  // cascade list nor the partner-axis sweep reaches it — yet it holds THREE
  // FKs into the cascade set, every one of them declared without an explicit
  // ON DELETE (so NO ACTION): connection_id -> psa_connections (NOT NULL),
  // alert_id -> alerts, device_id -> devices. Without this pre-clear the org
  // erasure aborts with 23503 on whichever of those parents is deleted first
  // for any org that ever opened a PSA ticket. All three arms are required:
  // `alerts` and `devices` are deleted by the main cascade loop regardless of
  // which org owns the CONNECTION, so a mapping whose connection is
  // partner-owned (org_id NULL, epic #2135) still pins this org's alert and
  // device rows.
  {
    table: 'psa_ticket_mappings',
    clearSql: (orgId) => sql`
      DELETE FROM psa_ticket_mappings
      WHERE connection_id IN (SELECT id FROM psa_connections WHERE org_id = ${orgId})
         OR alert_id IN (SELECT id FROM alerts WHERE org_id = ${orgId})
         OR device_id IN (SELECT id FROM devices WHERE org_id = ${orgId})
    `,
  },
  // partners.service_management_psa_connection_id -> psa_connections.id is
  // ON DELETE RESTRICT (#5075 W04), and psa_connections IS in the org cascade
  // list, so an org that owns a bound connection would abort its own GDPR
  // erasure outright rather than merely stranding a row. `partners` has no
  // org_id, so neither the cascade list nor the export policy reaches it --
  // the migration's comment concluded from that that no registration applied,
  // which is true of the TABLE and false of this FK.
  //
  // In practice PATCH /orgs/partners/me only binds partner-wide connections
  // (`partner_id = caller AND org_id IS NULL`), which org erasure never
  // deletes, so this clear is expected to match zero rows today. It is kept
  // because that guarantee is app-layer only -- nothing in the schema stops an
  // org-owned connection being bound -- and this repo does not accept
  // app-layer-only tenancy guarantees.
  //
  // Both columns must move together: partners_service_management_connection_chk
  // is a biconditional, so nulling the id while leaving mode='external' fails
  // the CHECK (23514) and aborts the erasure just as surely as the FK did.
  // 'native' is the column default and the value getServiceManagementMode
  // already falls open to, so an un-wired partner lands on Breeze's own service
  // desk rather than losing ticketing entirely.
  //
  // Note this is the one entry whose clearSql UPDATEs rather than DELETEs, so
  // its row count lands in stats.tablesDeleted['partners'] as an un-wire count,
  // not a deletion. No partner row is ever removed by an org erasure.
  {
    table: 'partners',
    kind: 'unwire',
    clearSql: (orgId) => sql`
      UPDATE partners
      SET service_management_mode = 'native',
          service_management_psa_connection_id = NULL
      WHERE service_management_psa_connection_id IN (
        SELECT id FROM psa_connections WHERE org_id = ${orgId}
      )
    `,
  },
  // Software deployment chain. None of these three tables is reachable by the
  // main cascade loop's FK-safe ordering, because that toposort only sees FK
  // edges BETWEEN tables that are in the cascade list:
  //   - deployment_results has no org_id (so it is not in the list) yet holds
  //     NO ACTION FKs to software_deployments AND devices — both of which the
  //     main loop deletes;
  //   - software_versions has no org_id either, and its catalog_id FK to
  //     software_catalog is NO ACTION, so deleting the org's catalog rows
  //     raises 23503;
  //   - software_deployments IS in the list, but it must be emptied before
  //     deployment_results' parent devices are deleted, and (since Task 4)
  //     it also carries a NO ACTION install_method_id FK into
  //     software_install_methods, which itself cascades from software_catalog.
  // So org erasure aborted with 23503 for ANY org that ever uploaded a
  // software version or ran a deployment — pre-existing on main and widened
  // by install_method_id. Order below is load-bearing: results, then
  // deployments. Versions and their objects are deleted atomically with the
  // catalog parent when the FK-safe main loop reaches software_catalog. After
  // these pre-clears the main loop's software_deployments DELETE is a no-op.
  // software_install_methods needs no entry: its catalog_id FK is
  // ON DELETE CASCADE.
  // The integration fixture proving this lands in the erasure roundtrip suite
  // (Task 12).
  {
    table: 'deployment_results',
    clearSql: (orgId) => sql`
      DELETE FROM deployment_results
      WHERE deployment_id IN (SELECT id FROM software_deployments WHERE org_id = ${orgId})
    `,
  },
  {
    table: 'software_deployments',
    clearSql: (orgId) => sql`
      DELETE FROM software_deployments WHERE org_id = ${orgId}
    `,
  },
  // report_runs: no pre-clear since #4247. It has its own org_id (XOR
  // partner_id) and sits in CORE_ORG_CASCADE_DELETE_ORDER before `reports`;
  // the pre-clear that P2-3 (#4190) added for the old NO ACTION report_id FK
  // is gone with the FK-child shape.
  // accounting_entity_mappings (QuickBooks Phase B): the ONE entry here that is
  // not about an FK. Its tenancy axis is `partner_id`, and the Breeze side of a
  // mapping is a POLYMORPHIC (breeze_entity_type, breeze_entity_id) pair with
  // no FK and no org_id column — so the table is correctly absent from
  // CORE_ORG_CASCADE_DELETE_ORDER, no FK breaks without this, and nothing in CI
  // could ever have flagged it. What it strands is exactly what erasure exists
  // to remove: the erased org's UUID paired with the QuickBooks Customer id it
  // was billed under, retained indefinitely under the partner.
  //
  // It also poisons the live integration. `listMappingProposals` builds
  // `claimedRemoteIds` from every mapping row for the connection, so an orphan
  // row keeps a real QuickBooks Customer permanently filtered out of the
  // candidate pool for every surviving org, and a manual confirm of that
  // customer 409s forever on `accounting_entity_mappings_remote_uniq` — with
  // no UI anywhere that can show or clear the offending row, because its org
  // no longer exists.
  //
  // Only the 'org' rows are keyed by an organization id; 'catalog_item' rows
  // are partner-scoped and must survive. Phase C added 'invoice'/'payment'
  // rows, which are keyed by an invoice/invoice_payments row that DOES carry
  // org_id — but since accounting_entity_mappings itself has no org_id column
  // (and no FK), reaching them still needs an explicit join through those
  // tables, done here BEFORE the main cascade loop (this whole
  // ASSOCIATED_SYSTEM_SCOPED_TABLES pass runs in step 1b of cascadeDeleteOrg,
  // ahead of the CORE_ORG_CASCADE_DELETE_ORDER walk that deletes
  // invoices/invoice_payments themselves) so the subqueries below still see
  // the rows they need to join through.
  //
  // ONE EXCEPTION, and it is not a gap: a 'payment' row with
  // `pending_op = 'delete'` is the OUTBOX of a QuickBooks deletion Breeze still
  // owes (Phase D2). Breeze created that Payment in the partner's books and
  // deleting the mapping discards the debt silently, leaving real money
  // recorded against an org that no longer exists — and nothing can recreate
  // the row, because the `accounting_entity_mappings_entity_partner_guard`
  // trigger refuses an INSERT whose `invoice_payments` row is gone. The row is
  // retained instead, and the count is logged. It holds no org-scoped personal
  // data (a remote id, a SyncToken, a status) and it is bounded in time:
  // `deletePaymentInAccounting` deletes it once QuickBooks confirms, or drops
  // it loudly after PAYMENT_DELETE_UNRESOLVED_GRACE_MS.
  {
    table: 'accounting_entity_mappings',
    clearSql: (orgId) => sql`
      DELETE FROM accounting_entity_mappings m
      WHERE (m.breeze_entity_type = 'org' AND m.breeze_entity_id = ${orgId}::uuid)
         OR (m.breeze_entity_type = 'invoice' AND m.breeze_entity_id IN (
               SELECT id FROM invoices WHERE org_id = ${orgId}::uuid))
         OR (m.breeze_entity_type = 'payment' AND m.pending_op IS DISTINCT FROM 'delete'
             AND m.breeze_entity_id IN (
               SELECT p.id FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
                WHERE i.org_id = ${orgId}::uuid))
    `,
    retainedSql: (orgId) => sql`
      SELECT count(*)::int AS n FROM accounting_entity_mappings m
       WHERE m.breeze_entity_type = 'payment'
         AND m.pending_op = 'delete'
         AND m.breeze_entity_id IN (
               SELECT p.id FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
                WHERE i.org_id = ${orgId}::uuid)
    `,
    retainedWarning: (count, orgId) =>
      `[tenantCascade] org=${orgId}: kept ${count} accounting_entity_mappings row(s) that still owe `
      + 'QuickBooks a payment delete; the delete worker removes them once QuickBooks confirms',
  },
];

/**
 * Tables in the cascade set that require the `breeze_audit_admin` role
 * to DELETE. These are gated by append-only triggers plus per-role DELETE
 * grants so ordinary app paths can append/read but cannot mutate them.
 */
const AUDIT_ADMIN_REQUIRED_TABLES: ReadonlySet<string> = new Set<string>([
  'org_autopay_consents',
  'audit_logs',
  'audit_log_chain',
  'audit_chain_anchors',
  'ml_feedback_events',
  'peripheral_policy_delivery_events',
  'agent_rollback_events',
  'pam_actuation_results',
  // Append-only review evidence: REVOKE UPDATE/DELETE from breeze_app plus an
  // immutability trigger (2026-10-16-100100), so erasure has to run as
  // breeze_audit_admin with breeze.allow_audit_retention=1.
  'script_proposal_reviews',
  // Append-only AI Operator task timeline: REVOKE UPDATE/DELETE from
  // breeze_app plus ai_operator_task_events_append_only()
  // (2026-10-26-160000), so erasure has to run as breeze_audit_admin with
  // breeze.allow_audit_retention=1.
  'ai_operator_task_events',
  // Append-only AI invocation ledger: REVOKE UPDATE/DELETE from breeze_app plus
  // ai_invocations_append_only() (2026-11-14-100300, #7600 W02), so erasure has
  // to run as breeze_audit_admin with breeze.allow_audit_retention=1.
  'ai_invocations',
  // Signed agreements (#9075 W4b): REVOKE UPDATE/DELETE from breeze_app (only
  // column UPDATE on contract_id/org_id stays) plus
  // contract_documents_append_only() (2027-01-06-150000), so erasure has to
  // run as breeze_audit_admin with breeze.allow_audit_retention=1.
  'contract_documents',
]);

interface FkEdge {
  // SQL aliases are snake_case (postgres-js does not auto-camelCase).
  child_table: string;
  parent_table: string;
  conname: string;
  confdeltype: string;
}

/**
 * FK constraints the cascade toposort does NOT order on, by constraint name.
 * Each one closes an FK cycle between cascade tables, and each MUST be
 * `ON DELETE SET NULL` on a nullable column: deleting the referenced table
 * first is then safe — Postgres nulls the referencing column and that row is
 * deleted later, on its own org_id/partner_id. The break is honoured only
 * while the live constraint really is SET NULL (`confdeltype = 'n'`); if it is
 * ever changed, the edge is ordered again and the cycle error resurfaces
 * rather than an unsafe order shipping. tenantCascade.integration.test.ts
 * asserts every entry exists, is SET NULL, and is on nullable columns.
 *
 * - `report_runs_artifact_id_ai_run_artifacts_id_fk` (#4247): report_runs
 *   gained org_id, which closed ai_agent_runs.report_run_id → report_runs →
 *   (artifact_id) ai_run_artifacts → (run_id, org_id) ai_agent_runs. Either
 *   SET NULL edge would be safe; this one is broken so the null-out lands on
 *   report_runs (no UPDATE trigger) rather than on ai_agent_runs, whose
 *   leave-for-erasure history rows carry a BEFORE UPDATE immutability guard
 *   (it does not cover report_run_id today, but erasure should not depend on
 *   that staying true).
 */
export const CASCADE_ORDER_SET_NULL_EDGE_BREAKS: ReadonlySet<string> = new Set([
  // Delete snapshots first. Only the series' snapshot pointers are cleared.
  'backup_seed_series_base_snapshot_org_fk',
  'backup_seed_series_pending_snapshot_org_fk',
  'report_runs_artifact_id_ai_run_artifacts_id_fk',
  // Wisp W02: wisp_grants.current_revision_id -> wisp_grant_revisions is ON
  // DELETE SET NULL (current_revision_id); the reverse edge (revisions ->
  // grants, CASCADE) is the real ownership, so the partner-axis sweep deletes
  // revisions first and the grant's pointer falls to NULL.
  'wisp_grants_current_revision_fk',
  // Wisp W07: ai_operator_tasks.requested_by_run_id -> ai_agent_runs is ON
  // DELETE SET NULL (requested_by_run_id) — a lineage back-pointer. The
  // reverse edge (ai_agent_runs.task_id -> ai_operator_tasks) is the real
  // ordering, so runs go first and a specialist task's pointer falls to NULL.
  'ai_operator_tasks_requested_by_run_fk',
]);

/**
 * Tables whose rows are the only index to an S3 object key. The erasure
 * pre-clear reads them ONE AT A TIME (see the 1a. block in cascadeDeleteOrg).
 */
/**
 * Every tenant table whose rows are the ONLY index to blob-store objects
 * (services/blobStorage.ts). Each entry names the row's key and backend
 * columns: most byte tables use plain `storage_key`/`storage_backend`, while
 * `quote_acceptances` carries its optional on-behalf evidence file (#6633) in
 * `evidence_*` columns beside the acceptance record itself.
 */
const OBJECT_PRECLEAR_TABLES: ReadonlyArray<{ table: string; keyColumn: string; backendColumn: string }> = [
  { table: 'ticket_attachments', keyColumn: 'storage_key', backendColumn: 'storage_backend' },
  { table: 'org_documents', keyColumn: 'storage_key', backendColumn: 'storage_backend' },
  { table: 'quote_acceptances', keyColumn: 'evidence_storage_key', backendColumn: 'evidence_storage_backend' },
];

/**
 * Read foreign-key edges from pg_catalog and return a topological order
 * of `getOrgCascadeDeleteOrder()` where children come before parents.
 *
 * Tables not in `getOrgCascadeDeleteOrder()` are ignored — they're either
 * out-of-scope or handled by `ASSOCIATED_SYSTEM_SCOPED_TABLES`.
 *
 * Self-referential FKs (e.g. devices.parent_id → devices.id) are
 * ignored: deleting the table in one statement handles them under the
 * single org's row set.
 *
 * Cycles between distinct tables would be detected here; we throw a
 * loud error so the deploy fails rather than silently producing a
 * partial cascade. The only edges skipped are the ON DELETE SET NULL
 * cycle breaks in CASCADE_ORDER_SET_NULL_EDGE_BREAKS.
 */
export async function topologicalCascadeOrder(
  tables: Iterable<string> = getOrgCascadeDeleteOrder(),
): Promise<string[]> {
  const tableSet = new Set(tables);
  const edges = (await dbModule.db.execute(sql`
    SELECT
      tc.relname AS child_table,
      tp.relname AS parent_table,
      c.conname AS conname,
      c.confdeltype::text AS confdeltype
    FROM pg_constraint c
    JOIN pg_class tc ON tc.oid = c.conrelid
    JOIN pg_class tp ON tp.oid = c.confrelid
    JOIN pg_namespace nc ON nc.oid = tc.relnamespace
    JOIN pg_namespace np ON np.oid = tp.relnamespace
    WHERE c.contype = 'f'
      AND nc.nspname = 'public'
      AND np.nspname = 'public'
      AND tc.relname <> tp.relname;
  `)) as unknown as FkEdge[];

  // Build dependency graph: deletion of `parent` requires `child` already
  // gone, so children are visited first in DFS post-order.
  const childToParents = new Map<string, Set<string>>();
  for (const table of tableSet) {
    childToParents.set(table, new Set());
  }
  for (const edge of edges) {
    if (!tableSet.has(edge.child_table) || !tableSet.has(edge.parent_table)) continue;
    if (CASCADE_ORDER_SET_NULL_EDGE_BREAKS.has(edge.conname) && edge.confdeltype === 'n') continue;
    childToParents.get(edge.child_table)!.add(edge.parent_table);
  }

  // Topological sort: produce an order where each table appears BEFORE
  // every table it depends on. We use DFS post-order on the inverse
  // graph (children → parents).
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: string[] = [];

  function visit(table: string, stack: string[]): void {
    if (visited.has(table)) return;
    if (visiting.has(table)) {
      throw new Error(
        `[tenantCascade] FK cycle detected involving ${table} (path: ${stack.join(' → ')} → ${table})`,
      );
    }
    visiting.add(table);
    // Visit every table that depends on this one first (so they get
    // deleted before us). We invert the edge direction here: for
    // each (child→parent) edge, when we reach `parent` we recurse to
    // its children.
    //
    // Implementation: precompute parentToChildren once for efficiency.
    const dependants = parentToChildren.get(table) ?? new Set();
    for (const dep of dependants) {
      visit(dep, [...stack, table]);
    }
    visiting.delete(table);
    visited.add(table);
    ordered.push(table);
  }

  const parentToChildren = new Map<string, Set<string>>();
  for (const table of tableSet) parentToChildren.set(table, new Set());
  for (const [child, parents] of childToParents) {
    for (const parent of parents) {
      parentToChildren.get(parent)!.add(child);
    }
  }

  // Iterate alphabetically for deterministic output across runs.
  const startingPoints = [...tableSet].sort();
  for (const table of startingPoints) {
    visit(table, []);
  }

  return ordered;
}

export interface CascadeStats {
  orgId: string;
  performedBy: string;
  startedAt: string;
  durationMs: number;
  tablesDeleted: Record<string, number>;
  totalRowsDeleted: number;
  /**
   * Site-owned topology alerts OWNED BY ANOTHER ORG whose origin device was
   * one of this org's devices (step 1c). Also counted under
   * `tablesDeleted.alerts`; broken out because they are not this org's rows.
   */
  foreignTopologyAlertsDeleted: number;
  /**
   * Users whose home org was this org but who hold a partner membership that
   * still grants access without it, and were therefore detached to
   * partner-level staff (org_id -> NULL) instead of being deleted (step
   * 1a-ter, detachSharedIdentitiesFromOrg). Not counted in `totalRowsDeleted`.
   */
  usersDetached: number;
  /**
   * Set only when the org is a merged-away shell under an evidence hold
   * (PAM ownership epochs, #8746): everything was erased except its
   * `organizations` row and EVIDENCE_HOLD_RETAINED_TABLES, and the held shells
   * it is itself the survivor of were left alone.
   *
   * Retained rows can still be touched by ON DELETE SET NULL FKs when the walk
   * deletes a parent the shell owns (users, approval requests, ...). A real
   * Phase B repoints those parents to the survivor, so a held shell normally
   * owns none; if one does, the pointer is nulled like any erased reference.
   *
   * One retained reference is NO ACTION instead: `elevation_requests.site_id`
   * -> `sites` (event-time site, spec OD11). A held request whose site still
   * belongs to the shell would make the `sites` delete raise 23503 and fail
   * the scoped erasure (fail-fast, re-runnable, nothing retained is lost).
   * Phase B repoints every loser site to the survivor (`sites` is a plain
   * repoint), so in a real merge the held request's site is a survivor site
   * and the walk never deletes it; a site a shell still owns means the merge
   * walk did not complete.
   *
   * The kept `organizations` row is scrubbed in the same run: billing contact
   * and address, tax id and SSO configuration are nulled
   * (EVIDENCE_HOLD_SCRUBBED_ORG_COLUMNS) and `settings` is cut down to the
   * engine-owned lifecycle keys; name and slug stay.
   */
  evidenceHoldScoped?: true;
}

/**
 * Step 1a-ter of `cascadeDeleteOrg`: separate the partner's shared identities
 * from the org being erased, BEFORE anything keyed on a user is cleared.
 *
 * `users` is dual-axis (CLAUDE.md shape 4): `partner_id` is always set and
 * `org_id` names a home org for customer users and for the MSP's own
 * internal-org staff. The walk erases users by `org_id`, which is right for a
 * customer user and wrong for a user who is ALSO the partner's staff -- that
 * identity belongs to the partner (it signs in to manage the orgs its
 * membership grants), not to the erased org. Deleting it would take an MSP
 * technician's account, and through `partner_users ON DELETE CASCADE` their
 * partner access, down with one customer's erasure.
 *
 * A user is detached (kept, with `org_id` -> NULL, the shape of partner-level
 * staff -- see routes/users.ts invite tenancy) only when it holds a
 * membership in its OWN partner that still grants something once this org is
 * gone: `org_access` 'all' or 'none' (partner-level access), or 'selected'
 * naming at least one OTHER org. A membership whose only selected org is the
 * erased one (e.g. a co-managed customer contact) grants nothing afterwards,
 * so keeping the identity would only retain personal data with zero access;
 * such users, and users with no membership at all, are left for the walk to
 * delete, and their FK-only children (partner_users, mobile_devices,
 * push_notifications, mobile_sessions, sessions, ...) go with them by
 * ON DELETE CASCADE.
 *
 * For a detached user the org-bound rows still go -- the `organization_users`
 * row for this org and everything else keyed on `org_id` is erased by the
 * walk -- while the identity, its partner membership and its own mobile
 * registrations survive. Its home org changed, so it goes through the same
 * session cutoff as a membership removal (routes/users.ts
 * removeMembershipForScope): `auth_epoch` advances and every refresh family
 * is revoked in the detach transaction, then `runPostCommitCleanup` (Redis
 * token cutoff, permission-cache clear, MCP OAuth grant sweep) runs after the
 * commit, best-effort, exactly as that path does.
 *
 * The same transaction then drops this org from every `partner_users.org_ids`
 * selection that lists it, so no membership keeps naming a tenant that no
 * longer exists. Rows that do not list this org are not touched. The strip
 * runs AFTER the detach decision, which reads the selection.
 *
 * This step COMMITS before the walk starts (erasure is fail-fast and
 * re-runnable, not atomic -- see the step-2 catch in cascadeDeleteOrg). If
 * the walk later aborts, detached users stay detached and the stripped
 * selections stay stripped while the org still partly exists, until the
 * erasure is re-run. Both statements are idempotent, so a re-run is a no-op
 * here.
 */
async function detachSharedIdentitiesFromOrg(orgId: string, inStep: StepTransaction): Promise<string[]> {
  const detachedIds = await inStep(() =>
    dbModule.db.transaction(async (tx) => {
      const detached = rowsFromExecute<{ id: string }>(await tx.execute(sql`
        UPDATE users u
        SET org_id = NULL,
            updated_at = now()
        WHERE u.org_id = ${orgId}::uuid
          AND EXISTS (
            SELECT 1 FROM partner_users pu
            WHERE pu.user_id = u.id
              AND pu.partner_id = u.partner_id
              AND NOT (
                pu.org_access = 'selected'
                AND COALESCE(pu.org_ids, '{}'::uuid[]) <@ ARRAY[${orgId}::uuid]
              )
          )
        RETURNING u.id
      `));
      const ids = detached.map((row) => row.id).sort();
      for (const userId of ids) {
        await advanceUserEpochs(tx, userId, { auth: true });
        await revokeAllRefreshFamilies(tx, userId, 'home-org-erased');
      }
      await tx.execute(sql`
        UPDATE partner_users
        SET org_ids = array_remove(org_ids, ${orgId}::uuid)
        WHERE ${orgId}::uuid = ANY(org_ids)
      `);
      return ids;
    }),
  );
  for (const userId of detachedIds) {
    await runPostCommitCleanup(userId);
  }
  return detachedIds;
}

export type TenantCascadeRefusalCode = 'LEGAL_HOLD_ACTIVE' | 'isolation_unresolved' | 'sandbox_destroy_pending';

/**
 * Thrown by `cascadeDeleteOrg` when the erasure is refused before any row is
 * deleted. Distinct from a mid-cascade failure (which throws a plain `Error`
 * and is recorded as `tenant.erasure.failed`) so callers can tell "nothing
 * happened, fix the precondition and retry" apart from "something broke
 * partway through."
 */
/** What a walk had already committed when a refusal stopped it. */
export interface TenantCascadeRefusalProgress {
  tablesDeleted: Record<string, number>;
  totalRowsDeleted: number;
}

export class TenantCascadeRefusalError extends Error {
  constructor(
    public readonly code: TenantCascadeRefusalCode,
    message: string,
    /**
     * Null for a refusal before the walk deleted anything. Set when the walk
     * had already committed table steps: the org is then partly erased, and
     * the caller must report a partial failure, not a skip.
     */
    public readonly progress: TenantCascadeRefusalProgress | null = null,
  ) {
    super(message);
    this.name = 'TenantCascadeRefusalError';
  }
}

function sandboxPendingMessage(pending: number): string {
  return `${pending} AI sandbox(es) of this organization could not be destroyed yet; `
    + 'their rows are kept for retry. Request the erasure again to finish it.';
}

export const LEGAL_HOLD_ACTIVE_MESSAGE =
  'This organization\'s backups are under legal hold (on a backup snapshot, a backup policy or a '
  + 'configuration policy). Release the hold before erasing the organization.';

/**
 * True if any `backup_snapshots` row for this org still carries an active
 * legal hold. Deliberately checks `legal_hold` ONLY — an immutability window
 * (`is_immutable` / `immutable_until`) does not by itself block a full-tenant
 * erasure; only an operator-placed hold does, and it must be released first.
 */
export async function hasActiveLegalHoldSnapshots(orgId: string): Promise<boolean> {
  const result = await dbModule.withSystemDbAccessContext(() =>
    dbModule.db.execute(sql`
      SELECT id FROM backup_snapshots
       WHERE org_id = ${orgId}::uuid
         AND legal_hold = true
       LIMIT 1
    `),
  );
  return rowsFromExecute<{ id: string }>(result).length > 0;
}

/** Network recovery must remain possible until every episode is resolved. */
export async function hasUnresolvedNetworkIsolations(orgId: string): Promise<boolean> {
  return dbModule.withSystemDbAccessContext(async () =>
    (await findUnresolvedIsolations(dbModule.db, { orgId })).length > 0,
  );
}

/** Recheck inside each transaction that can erase recovery state. */
export async function assertIsolationErasureSafe(orgId: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await dbModule.withDbTransaction(async () => {
        // Device-first: let existing starts finish before taking the org FK fence.
        // NOWAIT avoids a cycle with a new device/start holding org KEY SHARE;
        // the second scan catches devices committed after the first scan. It must
        // not wait on a new start that now needs our org lock. A failed savepoint
        // releases ALL these locks before retry; success retains them until delete commits.
        await dbModule.db.execute(sql`SELECT id FROM devices WHERE org_id = ${orgId} ORDER BY id FOR NO KEY UPDATE`);
        await dbModule.db.execute(sql`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE NOWAIT`);
        await dbModule.db.execute(sql`SELECT id FROM devices WHERE org_id = ${orgId} ORDER BY id FOR NO KEY UPDATE NOWAIT`);
        await assertNoUnresolvedIsolation(dbModule.db, { orgId }, 'organization_erasure', { lockDevices: false });
      });
      return;
    } catch (error) {
      if (error instanceof NetworkIsolationUnresolvedError) {
        throw new TenantCascadeRefusalError(error.code, error.message);
      }
      // Bound contention retries: preserve the refusal/error and never delete
      // when the fence could not be established. Drizzle wraps SQLSTATE in cause.
      if (pgErrorCode(error) === '55P03' && attempt < 2) continue;
      throw error;
    }
  }
}

/**
 * `backup_snapshots`'s delete step in the main cascade walk (below).
 *
 * `hasActiveLegalHoldSnapshots` above is a check-then-act precondition run
 * once, before the walk starts; the walk itself can run for minutes on a
 * large tenant (each table is its own committed transaction), so a hold
 * placed after that entry check but before this specific step would
 * otherwise slip through. This closes that window by re-checking INSIDE the
 * same transaction that performs the delete: `SELECT ... FOR UPDATE` locks
 * every one of the org's snapshot rows first, which also blocks a concurrent
 * "set legal hold" `UPDATE` on any of those same rows until this transaction
 * commits or rolls back — so a hold cannot be inserted into the exact set of
 * rows we are about to check and delete while we hold the lock.
 */
export async function deleteBackupSnapshotsCascadeStep(orgId: string, inStep: StepTransaction = plainStep): Promise<number> {
  return inStep(async () => {
    const locked = await dbModule.db.execute(sql`
      SELECT id, legal_hold FROM backup_snapshots
       WHERE org_id = ${orgId}::uuid
       FOR UPDATE
    `);
    const rows = rowsFromExecute<{ id: string; legal_hold: boolean }>(locked);
    if (rows.some((row) => row.legal_hold === true)) {
      throw new TenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', LEGAL_HOLD_ACTIVE_MESSAGE);
    }
    // Policy-level holds (legacy backup policy, effective configuration
    // policy) are re-checked here too, under FOR SHARE locks on every row that
    // could carry one. Both policy kinds are still present at this point: the
    // walk deletes backup_snapshots before backup_jobs/backup_policies (FK
    // order) and before the configuration_policies family (pinned by
    // backupErasureFence.integration.test.ts). So are the
    // config_policy_assignments the configuration-policy hold resolves
    // through: they go only with their target rows, in walk steps that run
    // after this one (CONFIG_POLICY_ASSIGNMENT_TARGET_CLEARS, #12538).
    if (await findPolicyBackupLegalHoldInContext(orgId, { lockForShare: true })) {
      throw new TenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', LEGAL_HOLD_ACTIVE_MESSAGE);
    }
    // The on-delete fence trigger records any row the up-front capture did
    // not see (a backup that finished mid-erasure), in this transaction.
    await setBackupErasureContext(orgId);
    const result = await deleteOrgRows('backup_snapshots', orgId);
    return extractRowCount(result);
  });
}

/**
 * Walk step for `ai_screenshots` (#8117). The rows only index helper
 * screenshots; the images themselves are files under SCREENSHOT_STORAGE_DIR,
 * so deleting the rows alone left every captured screen on disk after an
 * erasure. The DELETE returns each row's `storage_key` (which, not the row's
 * org, is where the file lives — an org move does not relocate files), and the
 * files are unlinked only once that delete has COMMITTED. A filesystem fault
 * never fails or rolls back the erasure: `removeScreenshotFiles` logs it with
 * counts and reports it to Sentry, and the orphan sweep retries the leftovers.
 */
async function deleteAiScreenshotsCascadeStep(orgId: string, inStep: StepTransaction): Promise<number> {
  const { count, storageKeys } = await inStep(async () => {
    await setBackupErasureContext(orgId);
    const result = await dbModule.db.execute(
      sql`DELETE FROM ai_screenshots WHERE org_id = ${orgId} RETURNING storage_key`,
    );
    return {
      count: extractRowCount(result),
      storageKeys: rowsFromExecute<{ storage_key: string }>(result).map((row) => row.storage_key),
    };
  });
  if (storageKeys.length > 0) {
    await removeScreenshotFiles(storageKeys, `org erasure org=${orgId}`);
  }
  return count;
}

/**
 * Walk step for `patch_compliance_reports`. A completed report is a CSV under
 * PATCH_REPORT_STORAGE_PATH that the row only points at, so deleting the rows
 * alone left the org's report files on disk after an erasure. The DELETE
 * returns each row's `output_path`, and the files are unlinked only once that
 * delete has COMMITTED. A filesystem fault never fails or rolls back the
 * erasure: `removePatchReportFiles` logs it and reports it to Sentry, and the
 * report retention job's orphan sweep retries the leftovers.
 */
async function deletePatchComplianceReportsCascadeStep(orgId: string, inStep: StepTransaction): Promise<number> {
  const { count, reportFiles } = await inStep(async () => {
    await setBackupErasureContext(orgId);
    const result = await dbModule.db.execute(
      sql`DELETE FROM patch_compliance_reports WHERE org_id = ${orgId} RETURNING id, output_path`,
    );
    return {
      count: extractRowCount(result),
      reportFiles: rowsFromExecute<{ id: string; output_path: string | null }>(result)
        .filter((row) => row.output_path)
        .map((row) => ({ id: row.id, outputPath: row.output_path })),
    };
  });
  if (reportFiles.length > 0) {
    await removePatchReportFiles(reportFiles, `org erasure org=${orgId}`);
  }
  return count;
}

/**
 * Walk step for the tables whose rows link a stored message to the org
 * (ticketMailErasure.ts). The messages have no org_id and lose that link with
 * these rows, so both go in one transaction. Tried again when it loses a
 * deadlock: the mail worker writes the same rows.
 */
async function deleteTicketMailCascadeStep(
  table: TicketMailStep,
  orgId: string,
  inStep: StepTransaction,
): Promise<{ count: number; mail: Record<string, number> }> {
  return retryOnTransientLockError('tenantCascade.ticketMail', () => inStep(async () => {
    await setBackupErasureContext(orgId);
    const mail = await deleteTicketMail(dbModule.db, table, orgId);
    return { count: extractRowCount(await deleteOrgRows(table, orgId)), mail };
  }));
}

/**
 * Test seams for the erasure scenarios in backupErasureFence.integration.test.ts.
 * Never set in production code.
 */
export const __tenantCascadeTestHooks: {
  /** After a walk step for `table` has committed. */
  afterTableStep?: (table: string, orgId: string) => Promise<void>;
} = {};

/**
 * True if ANY backup legal hold applies to the org: a snapshot hold, a legacy
 * backup-policy hold, or a hold from a configuration policy effective for one
 * of its devices (see erasureBackupLegalHold.ts).
 */
export async function hasActiveBackupLegalHold(orgId: string): Promise<boolean> {
  return (await findActiveBackupLegalHold(orgId)) !== null;
}

export interface CascadeRunOptions {
  erasureJobId?: string | null;
  /**
   * Called before each step that deletes something, and never inside a
   * transaction. What it throws ends the erasure there, unchanged: the sign of
   * life of the run, and the proof that it may still delete (erasurePulse.ts).
   */
  beforeStep?: () => Promise<void>;
  /**
   * Called first in every transaction that deletes, or that lists what a step
   * then removes elsewhere. The run may have been paused since `beforeStep`:
   * this proves again that it may delete, and holds that until the transaction
   * ends (orgJobRequests.ts, holdErasureClaim).
   */
  holdClaim?: (tx: Pick<typeof dbModule.db, 'execute'>) => Promise<void>;
}

/**
 * Hard-deletes every row keyed on this org across the cascade set.
 *
 * `performedBy` is the platform-admin user id; embedded in the
 * `tenant.erasure` audit event written BEFORE the cascade runs (the
 * cascade itself will then drop the org's `audit_logs` rows; the
 * tenant.erasure event survives because it's written with org_id=NULL).
 *
 * Refuses (before any row is deleted, and before the `tenant.erasure.started`
 * audit row is even written) while any of the org's backup snapshots carry an
 * active legal hold. The operator must release the hold(s) first; the refusal
 * itself is audited so there's a forensic record of the attempt.
 *
 * A merged-away shell under an evidence hold (org_evidence_holds, PAM
 * ownership epochs) is erased SCOPED (#8746): every row is erased except its
 * `organizations` row and the PAM evidence the hold retains
 * (EVIDENCE_HOLD_RETAINED_TABLES); the shell's own held lineage is left
 * alone; on completion `settings.<EVIDENCE_HOLD_SCOPED_ERASURE_KEY>` is
 * stamped. The rest goes when the hold is released (survivor erasure, or
 * retention emptying the chain, after which the shell erases in full).
 *
 * Idempotent: re-running on an already-erased org matches zero rows.
 */
export async function cascadeDeleteOrg(
  orgId: string,
  performedBy: string,
  performedByEmail?: string,
  opts: CascadeRunOptions = {},
): Promise<CascadeStats> {
  return cascadeDeleteOrgInternal(orgId, performedBy, performedByEmail, opts, { releasingEvidenceHold: false, depth: 0 });
}

/**
 * Module-private so no caller outside the erasure path can pass
 * `releasingEvidenceHold`, i.e. request a FULL erasure of a held shell. That
 * happens only by erasing the survivor that holds it, or once retention has
 * emptied its chain and the sweeper has deleted the hold (after which the
 * shell erases like any other). Any direct call erases a held shell scoped.
 */
async function cascadeDeleteOrgInternal(
  orgId: string,
  performedBy: string,
  performedByEmail: string | undefined,
  opts: CascadeRunOptions,
  evidence: { releasingEvidenceHold: boolean; depth: number },
): Promise<CascadeStats> {
  const inStep: StepTransaction = (fn, label) => dbModule.withSystemDbAccessContext(async () => {
    await opts.holdClaim?.(dbModule.db);
    return fn();
  }, label);

  // PAM ownership epochs (W5 #8207, spec §7.1; scoped by W6-pre #8746): a
  // merged-away shell under an evidence hold keeps its PAM evidence and its
  // organizations row, and ONLY those — every other row it owns (audit logs,
  // AI operator rows, consents, ...) is erased like any org's. This is the one
  // gate every erasure path (merge Phase C, the offboarding sweeper, an
  // archive purge, an operator erasure) passes through. Erasing the SURVIVOR
  // is what releases the hold and erases the shell in full (below, with
  // releasingEvidenceHold = true).
  const scopedHold = evidence.releasingEvidenceHold
    ? null
    : await dbModule.withSystemDbAccessContext(() => findEvidenceHold(orgId));
  const retainedTables: ReadonlySet<string> = scopedHold
    ? new Set<string>([...EVIDENCE_HOLD_RETAINED_TABLES, 'organizations'])
    : new Set<string>();

  if (await hasUnresolvedNetworkIsolations(orgId)) {
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: performedBy,
      actorEmail: performedByEmail,
      action: 'tenant.erasure.refused_isolation',
      resourceType: 'organization',
      resourceId: orgId,
      details: { reason: 'isolation_unresolved' },
      result: 'failure',
      errorMessage: 'Release network isolation first',
    });
    throw new TenantCascadeRefusalError('isolation_unresolved', 'Release network isolation first');
  }

  const holdSource: BackupLegalHoldSource | null = await findActiveBackupLegalHold(orgId);
  if (holdSource) {
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: performedBy,
      actorEmail: performedByEmail,
      action: 'tenant.erasure.refused_legal_hold',
      resourceType: 'organization',
      resourceId: orgId,
      details: { reason: 'LEGAL_HOLD_ACTIVE', holdSource },
      result: 'failure',
      errorMessage: LEGAL_HOLD_ACTIVE_MESSAGE,
    });
    // A BullMQ job result of `{ skipped: true }` is a job SUCCESS, not a
    // failure, so nothing else here would otherwise raise an alert — the
    // audit row above is easy to miss unless someone goes looking for it.
    captureMessage(
      `[tenantCascade] erasure refused for org=${orgId}: active legal hold at entry`,
      { eventCode: 'tenant_erasure_refused_legal_hold', level: 'warning', tags: { stage: 'entry' } },
    );
    throw new TenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', LEGAL_HOLD_ACTIVE_MESSAGE);
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const stats: CascadeStats = {
    orgId,
    performedBy,
    startedAt,
    durationMs: 0,
    tablesDeleted: {},
    totalRowsDeleted: 0,
    foreignTopologyAlertsDeleted: 0,
    usersDetached: 0,
    ...(scopedHold ? { evidenceHoldScoped: true as const } : {}),
  };
  const scopedDetails = scopedHold
    ? {
      evidenceHoldScoped: true,
      // W6 (#8208): the run erased everything but the retained evidence and
      // the identity columns of the organizations row; an auditor filtering
      // tenant.erasure.completed must be able to tell it from a full erasure.
      scoped_hold: true,
      scrubbedOrganizationColumns: [...EVIDENCE_HOLD_SCRUBBED_ORG_COLUMNS],
      settingsReducedToEngineKeys: true,
      retainedTables: [...retainedTables],
      survivorOrgId: scopedHold.survivorOrgId,
      mergeEventId: scopedHold.mergeEventId,
      holdReason: scopedHold.reason,
    }
    : {};

  // Survivor erasure releases its evidence holds (spec §7.2): each held
  // shell is erased FIRST (recursively — a held shell may itself hold an
  // older one, A -> B -> C), and only then is its hold row deleted, so a
  // failure part-way leaves the shell still held rather than unheld and
  // sweepable. org_evidence_holds.survivor_org_id is ON DELETE RESTRICT, so
  // the survivor's own organizations row cannot go while any hold remains.
  //
  // Before anything is erased, the whole held lineage is checked for backup
  // legal holds: a hold on any shell refuses the survivor's erasure up front,
  // so it never erases one shell and then stops at the next.
  //
  // A held shell's own (scoped) erasure skips both steps: it is not releasing
  // anything, and erasing the shells it is the survivor of would destroy the
  // very evidence its own hold exists to keep (A -> B -> C: B's erasure must
  // leave A alone).
  if (evidence.depth === 0 && !scopedHold) {
    const lineage = await dbModule.withSystemDbAccessContext(() => listHeldLineage(orgId));
    for (const shellOrgId of lineage) {
      const shellHold = await findActiveBackupLegalHold(shellOrgId);
      if (!shellHold) continue;
      await createAuditLog({
        orgId: null,
        actorType: 'user',
        actorId: performedBy,
        actorEmail: performedByEmail,
        action: 'tenant.erasure.refused_legal_hold',
        resourceType: 'organization',
        resourceId: orgId,
        details: { reason: 'LEGAL_HOLD_ACTIVE', holdSource: shellHold, heldShellOrgId: shellOrgId },
        result: 'failure',
        errorMessage: LEGAL_HOLD_ACTIVE_MESSAGE,
      });
      captureMessage(
        `[tenantCascade] erasure refused for org=${orgId}: active legal hold on held shell ${shellOrgId}`,
        { eventCode: 'tenant_erasure_refused_legal_hold', level: 'warning', tags: { stage: 'held_shell' } },
      );
      throw new TenantCascadeRefusalError('LEGAL_HOLD_ACTIVE', LEGAL_HOLD_ACTIVE_MESSAGE);
    }
  }

  const heldShells = scopedHold
    ? []
    : await dbModule.withSystemDbAccessContext(() => listHoldsBySurvivor(orgId));
  for (const held of heldShells) {
    if (evidence.depth >= EVIDENCE_HOLD_LINEAGE_DEPTH_CAP) {
      throw new Error(
        `[tenantCascade] evidence-hold lineage under org=${orgId} is deeper than ${EVIDENCE_HOLD_LINEAGE_DEPTH_CAP}; refusing to recurse further`,
      );
    }
    try {
      await cascadeDeleteOrgInternal(held.loserOrgId, performedBy, performedByEmail, { beforeStep: opts.beforeStep, holdClaim: opts.holdClaim }, {
        releasingEvidenceHold: true,
        depth: evidence.depth + 1,
      });
    } catch (err) {
      // A refusal inside a held shell (the pre-check above makes this a race)
      // is NOT a clean "nothing happened" skip for the survivor: earlier
      // shells may already be gone. Surface it as a failure, never as a
      // TenantCascadeRefusalError the worker would record as a skip.
      if (err instanceof TenantCascadeRefusalError) {
        throw new Error(
          `[tenantCascade] erasure of org=${orgId} stopped: held shell ${held.loserOrgId} refused (${err.code}); earlier held shells may already be erased`,
        );
      }
      throw err;
    }
    // Audit first, then release: a failed delete leaves the hold (and a
    // duplicate audit on retry), never a released hold with no record.
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: performedBy,
      actorEmail: performedByEmail,
      action: EVIDENCE_HOLD_RELEASED_ACTION,
      resourceType: 'organization',
      resourceId: held.loserOrgId,
      details: {
        trigger: 'survivor_erasure',
        survivorOrgId: orgId,
        mergeEventId: held.mergeEventId,
        holdReason: held.reason,
      },
      result: 'success',
    });
    await inStep(() => deleteEvidenceHold(held.loserOrgId));
  }

  await opts.beforeStep?.();
  // Write the tenant.erasure audit row FIRST so it survives the cascade.
  // org_id=NULL → system-scope event, not subject to the org-axis delete
  // we're about to perform on audit_logs.
  await createAuditLog({
    orgId: null,
    actorType: 'user',
    actorId: performedBy,
    actorEmail: performedByEmail,
    action: 'tenant.erasure.started',
    resourceType: 'organization',
    resourceId: orgId,
    details: { startedAt, ...scopedDetails },
    result: 'success',
  });

  // Compute the FK-safe order from the actual catalog. If a cycle is
  // detected we throw and abort BEFORE deleting anything.
  const order = await topologicalCascadeOrder();
  assertHoldInputsFollowSnapshots(order);

  // 0. Fence the org's backup storage BEFORE the first destructive step.
  //    Erasure deletes backup rows but never backup OBJECTS — deleting backup
  //    data is a separate, explicit decision. Storage GC decides ownership of
  //    a (possibly shared) bucket from exactly the rows this cascade deletes,
  //    so the record of what the org owned must be durable first: one
  //    committed transaction, captured while every source row (snapshots,
  //    retirements, reservations, recovery media and boot media — the walk
  //    deletes the media children BEFORE their snapshots) and every
  //    destination still exists. Idempotent, so a re-run after a partial
  //    cascade keeps every earlier target. A failure aborts the erasure before
  //    anything is deleted; it is re-runnable.
  let fenceCounts: BackupErasureFenceCounts;
  try {
    fenceCounts = await inStep(() => captureBackupErasureFence(orgId, { erasureJobId: opts.erasureJobId ?? null }));
  } catch (err) {
    if (err instanceof ErasureClaimLostError) throw err;
    await writeErasureFailedAudit(orgId, performedBy, performedByEmail, 'backup_storage_fence', stats, err);
    throw new Error(
      `[tenantCascade] backup storage fence capture failed for org=${orgId}; this run was aborted before it deleted any row and is rerunnable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  await createAuditLog({
    orgId: null,
    actorType: 'user',
    actorId: performedBy,
    actorEmail: performedByEmail,
    action: 'tenant.erasure.backup_manifest_captured',
    resourceType: 'organization',
    resourceId: orgId,
    details: {
      // Erasure deletes the org's backup ROWS but keeps every backup OBJECT
      // (expired ones included) until an explicit deletion removes them.
      objectsRetained: true,
      snapshotPrefixes: fenceCounts.snapshotPrefixes,
      recoveryMediaKeys: fenceCounts.recoveryMediaKeys,
      unresolvedIdentity: fenceCounts.unresolvedIdentity,
    },
    result: 'success',
  });

  // 0b. Destroy the org's live AI workspace sandboxes while their
  //     ai_run_workspaces rows (the only handle the reaper has) still exist.
  //     The teardown deletes nothing: it only stops sandboxes and marks their
  //     rows. A destroy that fails keeps its row, marked for the reaper's
  //     retry, and the erasure is refused right here, before step 1a deletes
  //     any object or any row, so nothing is half-erased; a later request runs
  //     the whole erasure once the sandbox is gone. The walk keeps a second
  //     check at the ai_run_workspaces step for a sandbox created after this.
  await opts.beforeStep?.();
  const sandboxes = await destroyOrgLiveSandboxes(orgId, opts.holdClaim);
  if (sandboxes.destroyed > 0 || sandboxes.failed > 0) {
    console.log(
      `[tenantCascade] org=${orgId}: destroyed ${sandboxes.destroyed} live AI sandbox(es), ${sandboxes.failed} failed`,
    );
  }
  const sandboxesPending = await countOrgSandboxesPendingDestroy(orgId);
  if (sandboxesPending > 0) {
    const message = sandboxPendingMessage(sandboxesPending);
    try {
      await createAuditLog({
        orgId: null,
        actorType: 'user',
        actorId: performedBy,
        actorEmail: performedByEmail,
        action: 'tenant.erasure.refused_sandbox_pending',
        resourceType: 'organization',
        resourceId: orgId,
        details: {
          reason: 'sandbox_destroy_pending',
          tablesDeleted: { ...stats.tablesDeleted },
          totalRowsDeleted: stats.totalRowsDeleted,
          ...(heldShells.length > 0 ? { heldShellsErased: heldShells.length } : {}),
        },
        result: 'failure',
        errorMessage: message,
      });
    } catch (auditErr) {
      console.warn('[tenantCascade] refusal audit write failed:', auditErr);
    }
    captureMessage(`[tenantCascade] erasure stopped for org=${orgId}: an AI sandbox could not be destroyed`, {
      eventCode: 'tenant_erasure_refused_sandbox_pending', level: 'warning', tags: { stage: 'after_teardown' },
    });
    // Held shells erased above in this run are already gone, so this is not a
    // clean "nothing happened" refusal: report it as a failure instead.
    if (heldShells.length > 0) {
      throw new Error(
        `[tenantCascade] erasure of org=${orgId} stopped: ${message} `
          + `Its ${heldShells.length} held shell(s) were already erased in this run.`,
      );
    }
    throw new TenantCascadeRefusalError('sandbox_destroy_pending', message);
  }

  // 1a. Clear customer OBJECTS before ANY row is deleted anywhere (W08 #3902
  //     spec D9; widened to org_documents by service deliverables W03 spec
  //     #5573 §4.9). The rows are the ONLY index to the object keys — deleting
  //     them first would leave customer bytes in the bucket with nothing left
  //     to find them by, which is exactly the GDPR failure erasure exists to
  //     prevent. A storage fault therefore ABORTS the erasure before anything
  //     is removed, so the operator can re-run it once the bucket is back:
  //     the same keys are re-read and the job finishes. Best-effort deletion
  //     with a logged count is deliberately rejected.
  //
  //     One read PER byte table, deliberately NOT a UNION: the 42P01 tolerance
  //     below exists for partial-schema fixtures, and a union would let ONE
  //     missing table blind the read for the other — skipping the pre-clear for
  //     a table that does exist and orphaning its objects. The reads are still
  //     followed by a SINGLE deleteObjectKeys batch before the first DELETE, so
  //     "objects go before rows" remains one observable step.
  //
  //     db-backed rows carry their bytes in the row and need no pre-clear; a
  //     soft-deleted org_documents row has already had its object removed and
  //     its storage_key cleared, so the NOT NULL excludes it.
  const objectKeys: string[] = [];
  for (const { table, keyColumn, backendColumn } of OBJECT_PRECLEAR_TABLES) {
    try {
      const keys = await dbModule.withSystemDbAccessContext(async () => {
        const result = await dbModule.db.execute(sql`
          SELECT ${sql.raw(keyColumn)} AS storage_key
          FROM ${sql.raw(`"${table}"`)}
          WHERE org_id = ${orgId}::uuid
            AND ${sql.raw(backendColumn)} = 's3'
            AND ${sql.raw(keyColumn)} IS NOT NULL
        `);
        const rows = (result as unknown as { rows?: Array<{ storage_key: string }> }).rows
          ?? (result as unknown as Array<{ storage_key: string }>);
        return Array.isArray(rows) ? rows.map((r) => r.storage_key).filter(Boolean) : [];
      });
      objectKeys.push(...keys);
    } catch (err) {
      if (isUndefinedTable(err)) {
        // Tolerated for partial-schema fixtures only — say so, because in a real
        // deployment it means this table's objects were never cleared.
        console.warn(
          `[tenantCascade] object pre-clear skipped for missing table ${table} (org=${orgId}); ` +
          'any objects it holds are NOT cleared',
        );
        continue;
      }
      await writeErasureFailedAudit(
        orgId, performedBy, performedByEmail, 'tenant_object_preclear', stats, err,
      );
      throw new Error(
        `[tenantCascade] object pre-clear failed for org=${orgId} table=${table}; this run was aborted before it deleted any row and is rerunnable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  await opts.beforeStep?.();
  if (objectKeys.length > 0) {
    try {
      await deleteObjectKeys(objectKeys);
    } catch (err) {
      await writeErasureFailedAudit(
        orgId, performedBy, performedByEmail, 'tenant_object_preclear', stats, err,
      );
      throw new Error(
        `[tenantCascade] object pre-clear failed for org=${orgId}; this run was aborted before it deleted any row and is rerunnable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // 1a-bis. Clear AI ARTIFACT blobs, same rule and same reasoning as 1a
  //     (execution-plane spec §8: "erasure deletes blobs via the helper before
  //     the rows cascade"). `ai_run_artifacts.blob_key` is the only index to the
  //     object — the key deliberately carries no tenant id, so a bucket listing
  //     cannot reconstruct which objects belonged to this org once the rows are
  //     gone. A storage fault therefore ABORTS the erasure before anything is
  //     removed; the same keys are re-read on the re-run.
  //
  //     A separate block from 1a because the keys live in a different store
  //     (region-keyed artifact buckets, not the platform attachment bucket) and
  //     the helper deletes one key per request.
  await opts.beforeStep?.();
  try {
    const artifactKeys = await inStep(async () => {
      const result = await dbModule.db.execute(sql`
        SELECT blob_key
        FROM ai_run_artifacts
        WHERE org_id = ${orgId}::uuid
      `);
      const rows = (result as unknown as { rows?: Array<{ blob_key: string }> }).rows
        ?? (result as unknown as Array<{ blob_key: string }>);
      return Array.isArray(rows) ? rows.map((r) => r.blob_key).filter(Boolean) : [];
    });
    if (artifactKeys.length > 0) {
      const blobs = getBlobStorage();
      for (const [i, key] of artifactKeys.entries()) {
        if (i % 200 === 199) await opts.beforeStep?.();
        await blobs.delete(key);
      }
    }
  } catch (err) {
    if (err instanceof ErasureClaimLostError) throw err;
    if (!isUndefinedTable(err)) {
      await writeErasureFailedAudit(
        orgId, performedBy, performedByEmail, 'ai_run_artifacts_blobs', stats, err,
      );
      throw new Error(
        `[tenantCascade] artifact blob pre-clear failed for org=${orgId}; this run was aborted before it deleted any row and is rerunnable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    console.warn(
      `[tenantCascade] artifact blob pre-clear skipped for missing table ai_run_artifacts (org=${orgId})`,
    );
  }

  // 1a-ter. Detach shared identities (users of this org who also hold a
  //    partner membership) BEFORE step 1b, whose user_sso_identities clear
  //    keys off `users.org_id` and would otherwise strip a detached user's
  //    partner-level SSO links. See detachSharedIdentitiesFromOrg.
  await opts.beforeStep?.();
  try {
    stats.usersDetached = (await detachSharedIdentitiesFromOrg(orgId, inStep)).length;
    if (stats.usersDetached > 0) {
      console.warn(
        `[tenantCascade] org=${orgId}: detached ${stats.usersDetached} user(s) holding a partner `
        + 'membership to partner-level staff instead of deleting them',
      );
    }
  } catch (err) {
    if (err instanceof ErasureClaimLostError) throw err;
    await writeErasureFailedAudit(orgId, performedBy, performedByEmail, 'users (detach shared identities)', stats, err);
    throw new Error(
      `[tenantCascade] detaching shared identities failed for org=${orgId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  // 1b. Clear system-scoped associated tables (e.g. device_commands, the
  //    SSO FK children) that hold FKs into the cascade set. One system
  //    context per table so the audit write in the catch below never runs
  //    inside an open DB context (nesting poisons the pool).
  for (const assoc of ASSOCIATED_SYSTEM_SCOPED_TABLES) {
    await opts.beforeStep?.();
    try {
      // Retried when it loses a deadlock: each clear is a transaction of its own.
      // Deleting a command also locks the caller verification that refers to it,
      // which others lock first.
      const count = await retryOnTransientLockError('tenantCascade.preClear', () => inStep(async () => {
        await setBackupErasureContext(orgId);
        const result = await dbModule.db.execute(assoc.clearSql(orgId));
        return extractRowCount(result);
      }));
      stats.tablesDeleted[assoc.table] = (stats.tablesDeleted[assoc.table] ?? 0) + count;
      stats.totalRowsDeleted += count;
      // Rows this entry deliberately left behind. Counted AFTER the delete (so
      // the query cannot race it) and only ever logged: an erasure must not
      // fail because a QuickBooks delete is still owed.
      if (assoc.retainedSql && assoc.retainedWarning) {
        const retained = await dbModule.withSystemDbAccessContext(async () => {
          const rows = (await dbModule.db.execute(assoc.retainedSql!(orgId))) as unknown as Array<{ n: number | string }>;
          return Number(rows[0]?.n ?? 0);
        });
        if (retained > 0) console.warn(assoc.retainedWarning(retained, orgId));
      }
    } catch (err) {
      if (err instanceof ErasureClaimLostError) throw err;
      // Tolerate missing tables (e.g. a deployment that doesn't have
      // every optional table). Anything else aborts the erasure — record
      // it forensically first (#2195), same as the main loop below.
      if (!isUndefinedTable(err)) {
        await writeErasureFailedAudit(orgId, performedBy, performedByEmail, assoc.table, stats, err);
        throw new Error(
          `[tenantCascade] DELETE from "${assoc.table}" failed for org=${orgId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  // 1c. Site-owned topology alerts (M3-D6) whose ORIGIN device is one of this
  //     org's devices but whose owning site is in ANOTHER org — the shape a
  //     device move-org leaves behind (the ownership guard pins the alert's
  //     org_id to its site; device_id stays NO ACTION → the moved device).
  //     The walk deletes alerts by org_id only, so without this the `devices`
  //     DELETE aborts with 23503 and the erasure never completes (PR #7117
  //     re-review). A data-level cross-tenant edge the FK-on-delete ledger
  //     cannot see. Same rule as a permanent device delete: the alert goes
  //     with its origin device, with its NO ACTION children, in one
  //     transaction. This org's OWN site-owned alerts are left to the walk.
  await opts.beforeStep?.();
  try {
    // inStep runs its callback in ONE transaction, so the
    // children-then-alerts sequence is atomic.
    const removed = await inStep(() =>
      deleteOriginDeviceTopologyAlerts(
        dbModule.db,
        sql`SELECT id FROM devices WHERE org_id = ${orgId}::uuid`,
        { ownerOrgNot: orgId },
      ),
    );
    if (removed > 0) {
      stats.foreignTopologyAlertsDeleted = removed;
      stats.tablesDeleted.alerts = (stats.tablesDeleted.alerts ?? 0) + removed;
      stats.totalRowsDeleted += removed;
      console.warn(
        `[tenantCascade] org=${orgId}: deleted ${removed} site-owned topology alert(s) owned by another org `
        + 'whose origin device is being erased',
      );
    }
  } catch (err) {
    if (err instanceof ErasureClaimLostError) throw err;
    if (!isUndefinedTable(err)) {
      await writeErasureFailedAudit(orgId, performedBy, performedByEmail, 'alerts (foreign topology origin)', stats, err);
      throw new Error(
        `[tenantCascade] foreign site-owned topology alert delete failed for org=${orgId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // 2. Walk the cascade list in FK-safe order, each table in its OWN
  //    system-context transaction so a failure on one table aborts
  //    cleanly without poisoning the next statement.
  for (const table of order) {
    // Held shell: the evidence the hold retains, and the shell's own row.
    if (retainedTables.has(table)) continue;
    const assignmentClear = CONFIG_POLICY_ASSIGNMENT_TARGET_CLEARS[table];
    const linkClear = FEATURE_LINK_CLEARS[table];
    let assignmentsCleared = 0;
    let linksCleared = 0;
    await opts.beforeStep?.();
    try {
      if (table === 'ai_run_workspaces') {
        const pending = await countOrgSandboxesPendingDestroy(orgId);
        if (pending > 0) {
          // A sandbox created after the teardown at step 0b.
          throw new TenantCascadeRefusalError('sandbox_destroy_pending', sandboxPendingMessage(pending));
        }
      }
      const count = table === 'software_catalog'
        ? await deleteSoftwareCatalogsAndObjects({ orgId }, inStep).then((deleted) => {
            stats.tablesDeleted.software_versions =
              (stats.tablesDeleted.software_versions ?? 0) + deleted.versions;
            stats.totalRowsDeleted += deleted.versions;
            return deleted.catalogs;
          })
        : table === 'backup_snapshots'
        ? await deleteBackupSnapshotsCascadeStep(orgId, inStep)
        : table === 'ai_screenshots'
        ? await deleteAiScreenshotsCascadeStep(orgId, inStep)
        : table === 'patch_compliance_reports'
        ? await deletePatchComplianceReportsCascadeStep(orgId, inStep)
        : isTicketMailStep(table)
        ? await deleteTicketMailCascadeStep(table, orgId, inStep).then((deleted) => {
            for (const [mailTable, rows] of Object.entries(deleted.mail)) {
              if (rows === 0) continue;
              stats.tablesDeleted[mailTable] = (stats.tablesDeleted[mailTable] ?? 0) + rows;
              stats.totalRowsDeleted += rows;
            }
            return deleted.count;
          })
        : AUDIT_ADMIN_REQUIRED_TABLES.has(table) && hasDedicatedAuditAdminPool()
        // AUDIT_ADMIN_DATABASE_URL set: run this table's step on the dedicated
        // breeze_audit_admin login, which keeps working after breeze_app's
        // membership is revoked (#915, #11929). Same one-transaction-per-table
        // shape and the same erasure marker as the branch below.
        ? await withAuditAdminTransaction(async (adminTx) => {
            await opts.holdClaim?.(adminTx);
            await adminTx.execute(sql`SELECT set_config('breeze.backup_erasure_org', ${orgId}, true)`);
            return extractRowCount(await adminTx.execute(orgRowsDeleteSql(table, orgId)));
          })
        : await inStep(async () => {
            // Every walk transaction is marked as this org's erasure, so the
            // on-delete fence trigger records any backup source row deleted in
            // it — including through an ON DELETE CASCADE from this table.
            await setBackupErasureContext(orgId);
            if(table==='invoice_stripe_payments')await dbModule.db.execute(sql`SET LOCAL breeze.tenant_erasure = '1'`);
            const isAuditAdmin = AUDIT_ADMIN_REQUIRED_TABLES.has(table);
            if (isAuditAdmin) {
              // Two-layer bypass for audit_logs DELETE — same pattern as
              // auditRetention.ts. Both must be SET LOCAL so they revert
              // on commit/rollback automatically.
              await dbModule.db.execute(sql`SET LOCAL ROLE breeze_audit_admin`);
              await dbModule.db.execute(sql`SET LOCAL breeze.allow_audit_retention = '1'`);
            }

            // Same transaction as the target DELETE below, so the two commit
            // or roll back together (CONFIG_POLICY_ASSIGNMENT_TARGET_CLEARS);
            // an isolation refusal just below rolls this back too. Kept ahead
            // of the isolation fence so its locks stay adjacent to the DELETE.
            if (assignmentClear) {
              assignmentsCleared = extractRowCount(await dbModule.db.execute(assignmentClear(orgId)));
            }
            // Same rule: the links that name these rows go with them (FEATURE_LINK_CLEARS).
            if (linkClear) linksCleared = extractRowCount(await dbModule.db.execute(linkClear(orgId)));
            if (table === 'device_network_isolations' || table === 'devices' || table === 'organizations') {
              await assertIsolationErasureSafe(orgId);
            }
            const result = await deleteOrgRows(table, orgId);
            return extractRowCount(result);
          });
      stats.tablesDeleted[table] = (stats.tablesDeleted[table] ?? 0) + count;
      stats.totalRowsDeleted += count;
      if (assignmentsCleared > 0) {
        stats.tablesDeleted.config_policy_assignments =
          (stats.tablesDeleted.config_policy_assignments ?? 0) + assignmentsCleared;
        stats.totalRowsDeleted += assignmentsCleared;
      }
      if (linksCleared > 0) {
        stats.tablesDeleted.config_policy_feature_links =
          (stats.tablesDeleted.config_policy_feature_links ?? 0) + linksCleared;
        stats.totalRowsDeleted += linksCleared;
      }
      await __tenantCascadeTestHooks.afterTableStep?.(table, orgId);
    } catch (err) {
      if (err instanceof ErasureClaimLostError) throw err;
      // A precondition refusal found mid-walk (the `backup_snapshots`
      // re-check above found a hold that appeared after the entry check).
      // Unlike the entry-point refusal, the tables walked so far are already
      // committed, so the org is partly erased. Audit and alert it under its
      // own action/event code with the progress made so far, and re-throw it
      // as the same refusal carrying that progress, so the erasure job
      // reports a partial failure rather than a skip.
      if (err instanceof TenantCascadeRefusalError) {
        const isolationRefusal = err.code === 'isolation_unresolved';
        const sandboxRefusal = err.code === 'sandbox_destroy_pending';
        try {
          await createAuditLog({
            orgId: null,
            actorType: 'user',
            actorId: performedBy,
            actorEmail: performedByEmail,
            action: isolationRefusal
              ? 'tenant.erasure.refused_isolation'
              : sandboxRefusal ? 'tenant.erasure.refused_sandbox_pending' : 'tenant.erasure.refused_legal_hold',
            resourceType: 'organization',
            resourceId: orgId,
            details: {
              reason: err.code,
              tablesDeleted: stats.tablesDeleted,
              totalRowsDeleted: stats.totalRowsDeleted,
            },
            result: 'failure',
            errorMessage: err.message,
          });
        } catch (auditErr) {
          console.warn('[tenantCascade] refusal audit write failed:', auditErr);
        }
        if (isolationRefusal) {
          captureMessage(`[tenantCascade] erasure refused for org=${orgId}: network isolation appeared mid-cascade`, {
            eventCode: 'tenant_erasure_refused_isolation', level: 'warning', tags: { stage: 'mid_cascade' },
          });
        } else if (sandboxRefusal) {
          captureMessage(`[tenantCascade] erasure stopped for org=${orgId}: an AI sandbox could not be destroyed`, {
            eventCode: 'tenant_erasure_refused_sandbox_pending', level: 'warning', tags: { stage: 'mid_cascade' },
          });
        } else {
          captureMessage(`[tenantCascade] erasure refused for org=${orgId}: active legal hold appeared mid-cascade`, {
            eventCode: 'tenant_erasure_refused_legal_hold', level: 'warning', tags: { stage: 'mid_cascade' },
          });
        }
        throw new TenantCascadeRefusalError(err.code, err.message, {
          tablesDeleted: { ...stats.tablesDeleted },
          totalRowsDeleted: stats.totalRowsDeleted,
        });
      }
      // A single table failure aborts the WALK. It does NOT roll the erasure
      // back: each table above deletes inside its own
      // `withSystemDbAccessContext` transaction, so every table already
      // processed is committed by the time a later one raises. The contract is
      // therefore fail-fast + partial + re-runnable, not atomic — which is why
      // the forensic breadcrumb below matters (it is the only record of how far
      // the erasure got) and why the walk is idempotent (a re-run after the
      // fault is cleared finishes the job; already-erased tables match zero
      // rows). Pinned end-to-end by the "failure semantics" describe in
      // `__tests__/integration/tenantCascadeErasureBreadth.integration.test.ts`
      // (#3880). Best-effort forensic record (#2195 — mirrors the partner
      // purge's purge_failed breadcrumb), then re-throw with context.
      const failedStep = table === 'software_catalog' ? 'software_version_objects' : table;
      await writeErasureFailedAudit(orgId, performedBy, performedByEmail, failedStep, stats, err);
      throw new Error(
        `[tenantCascade] ${table === 'software_catalog' ? 'software package object/catalog delete' : `DELETE from "${table}"`} failed for org=${orgId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // A held shell's scoped erasure is complete: stamp it, so the offboarding
  // sweeper's merge-erasure retry stops handing the shell back to erasure.
  // Stamped only after the walk succeeded — a failed walk leaves no stamp and
  // the retry re-runs it (the walk is idempotent).
  //
  // The same statement erases what the kept `organizations` row still holds
  // beyond what the lineage needs (PAM ownership epochs W6, #8208): billing
  // contact, billing address, tax id, the SSO configuration (it can carry
  // client secrets), and every tenant key of `settings` — that blob holds
  // sealed credentials (log-forwarding / event-log API keys, launcher
  // passwords, webhooks; settingsSecretMasking.ts). Only the engine-owned
  // lifecycle keys (ORG_LIFECYCLE_INTERNAL_SETTINGS_KEYS) survive, plus this
  // stamp. `name` and `slug` stay — survivors render held history under the
  // shell's name. Re-running it is a no-op.
  if (scopedHold) {
    try {
      const engineKeys = sql`ARRAY[${sql.join(ORG_LIFECYCLE_INTERNAL_SETTINGS_KEYS.map((k) => sql`${k}`), sql`, `)}]::text[]`;
      await inStep(() => dbModule.db.execute(sql`
        UPDATE organizations
           SET settings = COALESCE(
                 CASE WHEN jsonb_typeof(settings) = 'object' THEN
                   (SELECT jsonb_object_agg(e.key, e.value)
                      FROM jsonb_each(settings) AS e
                     WHERE e.key = ANY(${engineKeys}))
                 END,
                 '{}'::jsonb)
                 || jsonb_build_object(${EVIDENCE_HOLD_SCOPED_ERASURE_KEY}::text, now()),
               ${sql.join(EVIDENCE_HOLD_SCRUBBED_ORG_COLUMNS.map((c) => sql`${sql.identifier(c)} = NULL`), sql`, `)}
         WHERE id = ${orgId}::uuid`));
    } catch (err) {
      if (err instanceof ErasureClaimLostError) throw err;
      await writeErasureFailedAudit(orgId, performedBy, performedByEmail, 'organizations (evidence-hold stamp)', stats, err);
      throw new Error(
        `[tenantCascade] stamping the scoped evidence-hold erasure failed for org=${orgId}; the erasure is rerunnable: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  stats.durationMs = Date.now() - startedAtMs;

  // Write a completion audit event capturing per-table row counts.
  await createAuditLog({
    orgId: null,
    actorType: 'user',
    actorId: performedBy,
    actorEmail: performedByEmail,
    action: 'tenant.erasure.completed',
    resourceType: 'organization',
    resourceId: orgId,
    details: {
      startedAt,
      durationMs: stats.durationMs,
      totalRowsDeleted: stats.totalRowsDeleted,
      tablesDeleted: stats.tablesDeleted,
      ...(stats.foreignTopologyAlertsDeleted > 0
        ? { foreignTopologyAlertsDeleted: stats.foreignTopologyAlertsDeleted }
        : {}),
      ...(stats.usersDetached > 0 ? { usersDetached: stats.usersDetached } : {}),
      ...scopedDetails,
    },
    result: 'success',
  });

  return stats;
}

/** Best-effort forensic breadcrumb when a tenant.erasure aborts mid-cascade
 * (#2195): records the failed table and per-table progress so a partial
 * erasure is reconstructable. org_id=NULL so the row survives regardless of
 * how far the cascade got. Never throws — the original error is what the
 * caller must see. */
async function writeErasureFailedAudit(
  orgId: string,
  performedBy: string,
  performedByEmail: string | undefined,
  failedTable: string,
  stats: CascadeStats,
  err: unknown,
): Promise<void> {
  try {
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: performedBy,
      actorEmail: performedByEmail,
      action: 'tenant.erasure.failed',
      resourceType: 'organization',
      resourceId: orgId,
      details: {
        failedTable,
        tablesDeleted: stats.tablesDeleted,
        totalRowsDeleted: stats.totalRowsDeleted,
        error: err instanceof Error ? err.message : String(err),
      },
      result: 'failure',
    });
  } catch (auditErr) {
    console.warn('[tenantCascade] erasure-failed audit write failed:', auditErr);
  }
}

/**
 * config_policy_assignments rows that name one of the org's own target rows,
 * keyed by the walk table whose DELETE removes that target (#12538).
 *
 * The table has no org_id (a polymorphic level/target_id pair, no FK). An
 * ORG-owned policy's assignments go with the policy at the
 * `configuration_policies` step (config_policy_id is ON DELETE CASCADE), but
 * a PARTNER-owned policy outlives the org, and so do its assignments here.
 * The owner-delete statement triggers on these four tables
 * (ab_config_policy_assignment_*_owner_delete) re-validate every assignment
 * of the matching level that still names a deleted row and raise 23503
 * config_policy_assignments_target_owner_fk, so each must be removed first.
 *
 * Each level is cleared in the SAME walk transaction as its target's DELETE,
 * never earlier:
 * - The assignments are the input of the configuration-policy legal-hold
 *   check (erasureBackupLegalHold.ts → resolveBackupProtectionForDevice),
 *   which runs at entry and again inside the backup_snapshots step. Every one
 *   of these steps runs after backup_snapshots; cascadeDeleteOrg refuses to
 *   walk an order where that is not so.
 * - If the target's DELETE fails, its assignments roll back with it, so an
 *   aborted run never leaves a surviving site, group, device or org with its
 *   policies silently unassigned.
 *
 * Scoped to targets inside this org: a partner-owned group (org_id NULL), a
 * partner-level assignment and other orgs' rows stay. The partner purge
 * clears its own groups' assignments in partnerAssociatedPreClears. A held
 * shell keeps its `organizations` row (retainedTables), so that step and its
 * clear are skipped and the shell's org-level assignments stay with it.
 */
const CONFIG_POLICY_ASSIGNMENT_TARGET_CLEARS: Readonly<Record<string, (orgId: string) => ReturnType<typeof sql>>> =
  Object.freeze({
    device_groups: (orgId: string) => sql`
      DELETE FROM config_policy_assignments
       WHERE level = 'device_group'
         AND target_id IN (SELECT id FROM device_groups WHERE org_id = ${orgId}::uuid)
    `,
    devices: (orgId: string) => sql`
      DELETE FROM config_policy_assignments
       WHERE level = 'device'
         AND target_id IN (SELECT id FROM devices WHERE org_id = ${orgId}::uuid)
    `,
    sites: (orgId: string) => sql`
      DELETE FROM config_policy_assignments
       WHERE level = 'site'
         AND target_id IN (SELECT id FROM sites WHERE org_id = ${orgId}::uuid)
    `,
    organizations: (orgId: string) => sql`
      DELETE FROM config_policy_assignments
       WHERE level = 'organization' AND target_id = ${orgId}::uuid
    `,
  });

/**
 * config_policy_feature_links rows that name what a walk step deletes, keyed
 * by that step's table.
 *
 * A link has no org_id: it goes with its policy at the `configuration_policies`
 * step (config_policy_id is ON DELETE CASCADE). Its `feature_policy_id` names a
 * library policy, a backup profile or (older links) a backup destination, with
 * no FK the walk order could follow, and triggers check that reference whenever
 * the named row goes (23503/23514). A table that the walk reaches before
 * `configuration_policies` therefore stopped the erasure, every time. Clearing
 * the links in the SAME transaction as the DELETE keeps every trigger as it is
 * and makes the walk independent of where such a table lands in the order.
 *
 * `config_policy_backup_settings` repeats what its backup link names, and the
 * two must agree at every commit, so that step takes every backup link of the
 * org's policies; the settings rows go with them (ON DELETE CASCADE).
 * `backup_profiles` and `backup_configs` come after it (FK order), so their
 * links are gone by then. The backup legal-hold check reads backup links: that
 * step runs after `backup_snapshots`, and cascadeDeleteOrg refuses to walk an
 * order where it does not. The library tables may run before
 * it; no backup link names them.
 *
 * Only links of this org's own policies are cleared. A link of anyone else's
 * policy that named one of these rows would be a cross-tenant reference: the
 * trigger still refuses that delete.
 */
/** Exported for the test that compares it with the live triggers. */
export const FEATURE_LINK_LIBRARY_TABLES = [
  'alert_rules', 'automation_policies', 'maintenance_windows', 'peripheral_policies',
  'security_policies', 'sensitive_data_policies', 'software_policies',
] as const;
const FEATURE_LINK_CLEARS: Readonly<Record<string, (orgId: string) => ReturnType<typeof sql>>> = Object.freeze({
  config_policy_backup_settings: (orgId: string) => sql`
    DELETE FROM config_policy_feature_links
     WHERE feature_type = 'backup'
       AND config_policy_id IN (SELECT id FROM configuration_policies WHERE org_id = ${orgId}::uuid)
  `,
  ...Object.fromEntries(FEATURE_LINK_LIBRARY_TABLES.map((table) => [table, (orgId: string) => sql`
    DELETE FROM config_policy_feature_links
     WHERE feature_policy_id IN (SELECT id FROM ${sql.identifier(table)} WHERE org_id = ${orgId}::uuid)
       AND config_policy_id IN (SELECT id FROM configuration_policies WHERE org_id = ${orgId}::uuid)
  `])),
});

/**
 * Fail closed if the computed walk order would delete an assignment target
 * (and so its assignments) or the backup settings (and so their links) before
 * `backup_snapshots`, where the legal-hold re-check runs. Checked before
 * anything is deleted.
 */
function assertHoldInputsFollowSnapshots(order: ReadonlyArray<string>): void {
  const snapshotsAt = order.indexOf('backup_snapshots');
  const early = [...Object.keys(CONFIG_POLICY_ASSIGNMENT_TARGET_CLEARS), 'config_policy_backup_settings']
    .filter((table) => order.includes(table) && (snapshotsAt < 0 || order.indexOf(table) < snapshotsAt));
  if (early.length > 0) {
    throw new Error(
      `[tenantCascade] cascade order deletes ${early.join(', ')} before backup_snapshots; `
      + 'their configuration policy rows feed the legal-hold re-check, refusing to erase',
    );
  }
}

function orgRowsDeleteSql(table: string, orgId: string) {
  // `organizations` is id-keyed (its own primary key IS the org id);
  // every other table in the list has an `org_id` column.
  if (table === 'organizations') {
    return sql`DELETE FROM organizations WHERE id = ${orgId}`;
  }
  return sql`DELETE FROM ${sql.raw(quoteIdent(table))} WHERE org_id = ${orgId}`;
}

function deleteOrgRows(
  table: string,
  orgId: string,
): ReturnType<typeof dbModule.db.execute> {
  return dbModule.db.execute(orgRowsDeleteSql(table, orgId));
}

function isUndefinedTable(err: unknown): boolean {
  // Postgres SQLSTATE 42P01 = undefined_table.
  //
  // Read through `pgErrorCode`, NOT off the top-level error. These errors come
  // from `db.execute(...)`, and `drizzle-orm/postgres-js` rethrows the
  // postgres-js `PostgresError` wrapped in a `DrizzleQueryError` whose own
  // `.code` is undefined — the SQLSTATE is on `.cause`. A top-level read
  // therefore returns false for a genuinely missing table, which inverts this
  // helper's whole purpose: both call sites use it to TOLERATE an optional
  // table that a deployment does not have, so a false here turns "skip it and
  // carry on" into "write a failed-erasure audit and abort", partway through a
  // GDPR erasure or a partner purge.
  return pgErrorCode(err) === '42P01';
}

/**
 * Quote an identifier safely. Only `[a-z0-9_]+` table names are
 * permitted (the cascade list is built from `information_schema`, but
 * defense in depth: reject anything else to keep `sql.raw` safe).
 */
function quoteIdent(table: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(table)) {
    throw new Error(`[tenantCascade] refusing to quote unsafe identifier: ${table}`);
  }
  return `"${table}"`;
}

/**
 * Tables with a `partner_id` column that the partner sweep in
 * cascadeDeletePartner must NOT delete from.
 *
 * - `audit_logs` (#7696): `partner_id` there is FK-less attribution on
 *   partner-scoped (org_id NULL) rows, not ownership. Those rows sit in the ONE
 *   shared NULL-org hash chain (audit_log_chain is keyed on org_id) alongside
 *   platform rows and every other partner's partner-level rows, so deleting a
 *   partner's slice would punch holes in a chain other tenants' evidence depends
 *   on. They also need the breeze_audit_admin path, not this breeze_app sweep.
 *   They are retained, exactly like the partner's purge_started/purged rows.
 *   The partner's child orgs' audit_logs are still erased by cascadeDeleteOrg.
 */
const PARTNER_SWEEP_RETAINED_TABLES: ReadonlySet<string> = new Set<string>(['audit_logs']);

export interface PartnerCascadeStats {
  orgsDeleted: number;
  tablesSwept: number;
  totalRowsDeleted: number;
  tablesDeleted: Record<string, number>;
}

/**
 * Hard-deletes a partner and ALL its data. Built for synthetic test-canary
 * cleanup (see routes/internal/synthetic.ts). The caller MUST have already
 * verified the partner is a disposable canary — this helper does not re-check.
 *
 * Strategy (mirrors cascadeDeleteOrg):
 *   1. For each child org -> cascadeDeleteOrg (also removes the organizations row).
 *   2. FK-safe sweep of every public table with a `partner_id` column, deleting
 *      this partner's rows children-first. One DELETE per call so a single FK
 *      failure cannot poison a shared transaction.
 *   3. Delete the partners row last.
 *
 * Returns the ACTUAL number of rows deleted per table (via `extractRowCount`),
 * not the count of tables attempted — so a purge that silently matched zero
 * rows (e.g. a future contextless-write regression under forced RLS, #1375)
 * is visible as `totalRowsDeleted === 0` rather than masquerading as success.
 *
 * Audit trail: a `purge_started` row is written BEFORE any delete (org_id=NULL,
 * so it survives the cascade); a `purged` completion row after. On a mid-sweep
 * failure a best-effort `purge_failed` row records how far the sweep got before
 * the error is rethrown — a destructive op must never abort without a forensic
 * record. Both the completion and failure audit writes are best-effort: the
 * partner is already (partly) deleted, so an audit hiccup must not change the
 * outcome the caller sees.
 *
 * Idempotent: re-running on an already-purged partner matches zero rows.
 */
export async function cascadeDeletePartner(
  partnerId: string,
  performedBy: string,
): Promise<PartnerCascadeStats> {
  const startedAt = new Date().toISOString();
  const tablesDeleted: Record<string, number> = {};
  let totalRowsDeleted = 0;

  // Forensic breadcrumb written first (org_id=NULL → survives the cascade).
  await createAuditLog({
    orgId: null,
    actorType: 'system',
    actorId: performedBy,
    action: 'test.synthetic_partner.purge_started',
    resourceType: 'partner',
    resourceId: partnerId,
    details: { partnerId, startedAt },
    result: 'success',
  });

  // Release provider-side sending domains BEFORE any delete (spec §3.5).
  // partner_sending_domains carries a BEFORE DELETE guard that raises while the
  // row still owns a provider_domain_id, so the partner-axis sweep below would
  // abort the purge without this. It writes an email_provider_domain_releases
  // row for every provider_managed domain — that table has no partner_id, so it
  // survives the sweep and the worker drains it afterwards — and never one for
  // a domain Breeze did not create. No provider call is made here.
  //
  // It runs after the forensic breadcrumb above on purpose: the purge_started
  // audit must exist even if this step throws. It opens its own system context,
  // like every other statement in this function (see the nesting warning below).
  await releaseSendingDomainsForPartner(partnerId);

  // Lookup child orgs under system context — organizations has partner-axis RLS;
  // bare breeze_app would silently return 0 rows.
  // Held shells (org_evidence_holds) are skipped: each is erased in full by
  // its survivor's cascadeDeleteOrg, which releases the hold first. Erasing
  // one directly would only be scoped (it keeps the PAM evidence and the
  // organizations row) and release nothing. Holds are partner-pinned, so the lineage's
  // root survivor (a live org) is always in this same list, and its cascade
  // reaches every shell behind it, transitively held ones included.
  const orgRows = (await dbModule.withSystemDbAccessContext(() =>
    dbModule.db.execute(
      sql`SELECT id FROM organizations o
           WHERE o.partner_id = ${partnerId}
             AND NOT EXISTS (SELECT 1 FROM org_evidence_holds h WHERE h.loser_org_id = o.id)`,
    ),
  )) as unknown as Array<{ id: string }>;

  // cascadeDeleteOrg manages its own per-statement withSystemDbAccessContext calls;
  // do NOT wrap these calls in an outer context (would nest transactions).
  // NB: org_id-direct tables (e.g. topology_layout, #1728) are purged here too,
  // since cascadeDeleteOrg walks the full getOrgCascadeDeleteOrder() result per child org.
  for (const row of orgRows) {
    const orgStats = await self.cascadeDeleteOrg(row.id, performedBy);
    totalRowsDeleted += orgStats.totalRowsDeleted;
  }

  // SSO FK children with NO partner_id column (#2195): the partner-axis sweep
  // below only reaches tables that HAVE a partner_id column, so a canary
  // partner that ever exercised SSO would fail the sweep on the
  // sso_providers/users DELETEs (FK violation) without this pre-clear.
  // Mirrors the ASSOCIATED_SYSTEM_SCOPED_TABLES step in cascadeDeleteOrg.
  const partnerAssociatedPreClears: ReadonlyArray<{ table: string; statsKey?: string; clearSql: ReturnType<typeof sql> }> = [
    // Service Management un-wire (#5075 W04). The partner's OWN row holds
    // partners.service_management_psa_connection_id -> psa_connections.id,
    // ON DELETE RESTRICT, and the partner-axis sweep below runs
    // `DELETE FROM psa_connections WHERE partner_id = ...` -- which is exactly
    // the partner-wide row PATCH /orgs/partners/me binds. Without this the
    // sweep aborts the purge with 23503 for every partner in external mode.
    // The org-axis twin in ASSOCIATED_SYSTEM_SCOPED_TABLES covers org-owned
    // connections; this one covers the live partner-wide case. Both columns
    // move together because partners_service_management_connection_chk is a
    // biconditional. It is an UPDATE, not a DELETE, and the final partners
    // DELETE below already owns tablesDeleted['partners'], so the un-wire
    // count is recorded under its own key rather than inflating that one.
    {
      table: 'partners',
      statsKey: 'partners.service_management_unwired',
      clearSql: sql`
        UPDATE partners
        SET service_management_mode = 'native',
            service_management_psa_connection_id = NULL
        WHERE id = ${partnerId}
          AND service_management_psa_connection_id IS NOT NULL
      `,
    },
    {
      table: 'user_sso_identities',
      clearSql: sql`
        DELETE FROM user_sso_identities
        WHERE provider_id IN (SELECT id FROM sso_providers WHERE partner_id = ${partnerId})
           OR user_id IN (SELECT id FROM users WHERE partner_id = ${partnerId})
      `,
    },
    {
      table: 'sso_sessions',
      clearSql: sql`
        DELETE FROM sso_sessions
        WHERE provider_id IN (SELECT id FROM sso_providers WHERE partner_id = ${partnerId})
      `,
    },
    // psa_ticket_mappings (epic #2135): same no-tenancy-column shape as the SSO
    // children above. psa_connections gained partner_id, so the partner-axis
    // sweep below now runs `DELETE FROM psa_connections WHERE partner_id = ...`
    // — which raises 23503 against the NO ACTION connection_id FK for any
    // mapping created under a partner-owned connection. Mappings under the
    // partner's CHILD orgs are already gone: cascadeDeleteOrg ran for each of
    // them above and its own psa_ticket_mappings pre-clear covers those.
    {
      table: 'psa_ticket_mappings',
      clearSql: sql`
        DELETE FROM psa_ticket_mappings
        WHERE connection_id IN (SELECT id FROM psa_connections WHERE partner_id = ${partnerId})
      `,
    },
    // Software deployment chain, partner axis (#3600). Mirrors the org-axis
    // entries in ASSOCIATED_SYSTEM_SCOPED_TABLES, keyed on
    // software_catalog.partner_id instead of org_id: `software_catalog` gained
    // partner ownership in 2026-06-26-a (epic #2135), so the partner sweep
    // below runs `DELETE FROM software_catalog WHERE partner_id = ...` — which
    // raises 23503 against the NO ACTION software_versions.catalog_id FK for
    // any partner whose built-in catalog item ever had a version row.
    // `software_versions` has no tenancy column at all, so neither the org
    // cascade list nor the partner sweep reaches it.
    //
    // The deployment arms are belt-and-braces: `software_deployments.org_id` is
    // NOT NULL, so every deployment is already gone via the per-child-org
    // cascadeDeleteOrg calls above. They stay because both FKs into the
    // partner-owned chain (software_version_id, install_method_id) are NO
    // ACTION, so ANY deployment row that outlives its org — now or after a
    // future tenancy change — would turn the object-aware catalog sweep below
    // into an aborted purge. Order is load-bearing: results, deployments, then
    // the later catalog sweep atomically removes objects, versions and parent.
    // software_install_methods needs no entry (catalog_id FK is ON DELETE CASCADE).
    {
      table: 'deployment_results',
      clearSql: sql`
        DELETE FROM deployment_results
        WHERE deployment_id IN (
          SELECT d.id FROM software_deployments d
          WHERE d.software_version_id IN (
                  SELECT v.id FROM software_versions v
                  JOIN software_catalog c ON c.id = v.catalog_id
                  WHERE c.partner_id = ${partnerId}
                )
             OR d.install_method_id IN (
                  SELECT m.id FROM software_install_methods m
                  JOIN software_catalog c ON c.id = m.catalog_id
                  WHERE c.partner_id = ${partnerId}
                )
        )
      `,
    },
    {
      table: 'software_deployments',
      clearSql: sql`
        DELETE FROM software_deployments d
        WHERE d.software_version_id IN (
                SELECT v.id FROM software_versions v
                JOIN software_catalog c ON c.id = v.catalog_id
                WHERE c.partner_id = ${partnerId}
              )
           OR d.install_method_id IN (
                SELECT m.id FROM software_install_methods m
                JOIN software_catalog c ON c.id = m.catalog_id
                WHERE c.partner_id = ${partnerId}
              )
      `,
    },
    // #10521 W1, plan D9: group_membership_log and device_group_memberships
    // reference device_groups without ON DELETE. Clear by group ownership so
    // rows outside the per-org cascade list (reparented orgs or held shells
    // skipped above) cannot block the partner's group deletion. A still-targeted
    // group also makes its delete statement trigger raise: assignments go first.
    {
      table: 'config_policy_assignments',
      clearSql: sql`
        DELETE FROM config_policy_assignments
        WHERE level = 'device_group'
          AND target_id IN (SELECT id FROM device_groups WHERE partner_id = ${partnerId})
      `,
    },
    // The partner's own policies: their links name rows the sweep deletes table
    // by table, and triggers refuse that while the link is there (the org-axis
    // twin is FEATURE_LINK_CLEARS). Partner-owned policies go below anyway.
    {
      table: 'config_policy_feature_links',
      clearSql: sql`
        DELETE FROM config_policy_feature_links
        WHERE config_policy_id IN (SELECT id FROM configuration_policies WHERE partner_id = ${partnerId})
      `,
    },
    {
      table: 'group_membership_log',
      clearSql: sql`
        DELETE FROM group_membership_log
        WHERE group_id IN (SELECT id FROM device_groups WHERE partner_id = ${partnerId})
      `,
    },
    {
      table: 'device_group_memberships',
      // The statement-level membership-delete touch trigger (2026-07-18)
      // pre-locks the complete sorted DISTINCT org set before updating devices.
      clearSql: sql`
        DELETE FROM device_group_memberships
        WHERE group_id IN (SELECT id FROM device_groups WHERE partner_id = ${partnerId})
      `,
    },
  ];
  for (const assoc of partnerAssociatedPreClears) {
    try {
      const count = await dbModule.withSystemDbAccessContext(async () => {
        const result = await dbModule.db.execute(assoc.clearSql);
        return extractRowCount(result);
      });
      const key = assoc.statsKey ?? assoc.table;
      tablesDeleted[key] = (tablesDeleted[key] ?? 0) + count;
      totalRowsDeleted += count;
    } catch (err) {
      if (!isUndefinedTable(err)) {
        await writePurgeFailedAudit(performedBy, partnerId, assoc.table, tablesDeleted, err);
        throw new Error(
          `[tenantCascade] DELETE from "${assoc.table}" failed for partner=${partnerId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
  }

  // information_schema is not RLS-protected — bare db.execute is fine here.
  const partnerTableRows = (await dbModule.db.execute(sql`
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND column_name = 'partner_id'
      AND table_name <> 'organizations'
  `)) as unknown as Array<{ table_name: string }>;
  const partnerTables = partnerTableRows
    .map((r) => r.table_name)
    .filter((t) => !PARTNER_SWEEP_RETAINED_TABLES.has(t));
  const order = await self.topologicalCascadeOrder(partnerTables);
  const orderedSet = new Set(order);
  const sweep = [...order, ...partnerTables.filter((t) => !orderedSet.has(t))];

  // Wrap each partner-axis DELETE individually under system context so they
  // don't silently match zero rows under breeze_app RLS (partner-axis tables
  // are RLS-protected and bare breeze_app cannot write them).
  for (const table of sweep) {
    try {
      const count = table === 'software_catalog'
        ? await deleteSoftwareCatalogsAndObjects({ partnerId }).then((deleted) => {
            tablesDeleted.software_versions =
              (tablesDeleted.software_versions ?? 0) + deleted.versions;
            totalRowsDeleted += deleted.versions;
            return deleted.catalogs;
          })
        : await dbModule.withSystemDbAccessContext(async () => {
            const result = await dbModule.db.execute(
              sql`DELETE FROM ${sql.raw(quoteIdent(table))} WHERE partner_id = ${partnerId}`,
            );
            return extractRowCount(result);
          });
      tablesDeleted[table] = (tablesDeleted[table] ?? 0) + count;
      totalRowsDeleted += count;
    } catch (err) {
      // Best-effort forensic record of partial progress before we abort. The
      // partner is now half-deleted; a re-run is idempotent and will finish.
      const failedStep = table === 'software_catalog' ? 'software_version_objects' : table;
      await writePurgeFailedAudit(performedBy, partnerId, failedStep, tablesDeleted, err);
      throw new Error(
        `[tenantCascade] ${table === 'software_catalog' ? 'software package object/catalog delete' : `DELETE from "${table}"`} failed for partner=${partnerId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  // Final partners DELETE also needs system context.
  const partnerCount = await dbModule.withSystemDbAccessContext(async () => {
    const result = await dbModule.db.execute(sql`DELETE FROM partners WHERE id = ${partnerId}`);
    return extractRowCount(result);
  });
  tablesDeleted.partners = (tablesDeleted.partners ?? 0) + partnerCount;
  totalRowsDeleted += partnerCount;

  // Best-effort completion audit: the deletes have already landed, so an audit
  // persistence hiccup must not turn a successful purge into a 500.
  try {
    await createAuditLog({
      orgId: null,
      actorType: 'system',
      actorId: performedBy,
      action: 'test.synthetic_partner.purged',
      resourceType: 'partner',
      resourceId: partnerId,
      details: { partnerId, startedAt, orgsDeleted: orgRows.length, tablesSwept: sweep.length, totalRowsDeleted, tablesDeleted },
      result: 'success',
    });
  } catch (err) {
    console.warn('[tenantCascade] purge-completed audit write failed:', err);
  }

  return { orgsDeleted: orgRows.length, tablesSwept: sweep.length, totalRowsDeleted, tablesDeleted };
}

async function writePurgeFailedAudit(
  performedBy: string,
  partnerId: string,
  failedTable: string,
  tablesDeleted: Record<string, number>,
  err: unknown,
): Promise<void> {
  try {
    await createAuditLog({
      orgId: null,
      actorType: 'system',
      actorId: performedBy,
      action: 'test.synthetic_partner.purge_failed',
      resourceType: 'partner',
      resourceId: partnerId,
      details: {
        partnerId,
        failedTable,
        tablesDeleted,
        error: err instanceof Error ? err.message : String(err),
      },
      result: 'failure',
    });
  } catch (auditErr) {
    console.warn('[tenantCascade] purge-failed audit write failed:', auditErr);
  }
}

/**
 * Exposed for tests / introspection.
 */
export const __testOnly = {
  ASSOCIATED_SYSTEM_SCOPED_TABLES,
  AUDIT_ADMIN_REQUIRED_TABLES,
  deleteSoftwareCatalogsAndObjects,
  quoteIdent,
};
