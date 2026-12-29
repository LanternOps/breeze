/**
 * Org-merge policy registry (org-lifecycle Wave 2, Task 1).
 *
 * Every table in `getOrgCascadeDeleteOrder()` (plus a handful of no-org_id
 * tables that a merge must still account for — see EXTRA_REQUIRED in the
 * contract test) needs exactly one merge policy. The contract test
 * (`orgMergeRegistry.integration.test.ts`) enforces completeness: it fails
 * loudly if a table is missing a policy, or if a policy names a table that
 * isn't actually in scope.
 *
 * Extension-owned org-cascade tables (#4165) are classified in the extension's
 * manifest (`tenancy.orgMergePolicies`) and folded in by getOrgMergePolicies()
 * via `getExtensionOrgMergePolicies()` — never listed here. The in-process
 * contract for the built-ins lives in `extensions/builtinExtensions.test.ts`
 * and `orgMergeExtensionTables.integration.test.ts`.
 *
 * This registry does not execute anything — it only classifies. The merge
 * engine (Task 2) and the hand-written executors (Task 3, `orgMerge.ts`
 * CUSTOM_EXECUTORS) consume it.
 *
 * Key/keyWhere literals use `{col}` placeholders for column references
 * inside expressions (`lower({name})`, `{source_ref} IS NOT NULL`) — the
 * Task-2 builders substitute the table alias. A bare string with no braces
 * is a plain column name.
 */
import { __testOnly as tenantCascadeTestOnly } from './tenantCascade';
import type { ExtensionOrgMergePolicy } from '@breeze/extension-sdk';
import { getExtensionOrgMergePolicies } from '../extensions/tenancyRegistry';

export type OrgMergePolicy =
  | { kind: 'repoint' }
  | { kind: 'keep-survivor' } // singleton config: survivor row wins, loser's dropped
  | { kind: 'repoint-dedupe'; key: readonly string[]; keyWhere?: string } // drop loser rows colliding on key (within optional partial predicate), repoint the rest
  | { kind: 'custom'; note: string } // executor implemented in orgMerge.ts CUSTOM_EXECUTORS
  | { kind: 'leave-for-erasure'; note: string }
  | { kind: 'derived'; note: string } // trigger-maintained; never written directly
  | { kind: 'follows-parent'; note: string } // no org_id column; rows travel with their parent
  | { kind: 'loser-shell' } // organizations itself
  | { kind: 'blocks-merge'; note: string } // rows FORBID the merge outright; engine refuses pre-walk — see specs/2026-08-31-s0-track-e-pam-org-merge-contract-design.md
  | { kind: 'epoch-frozen'; note: string }; // PAM chain evidence: never written by a merge; stays at its loser epoch (evidence hold). Pre-walk refusal is transfer-mode dependent — see collectMergeBlockers

// device_commands / user_sso_identities / sso_sessions / psa_ticket_mappings /
// deployment_results have no org_id column of their own:
// tenancy is inferred by joining to a parent row, so once the parent's
// org_id is repointed these rows travel along for free — the merge engine
// does nothing to them directly. (`report_runs` was here until #4247 gave it
// its own org_id XOR partner_id; it is now a plain repoint in REPOINT_TABLES.)
//
// These names are NOT retyped here: they're derived below from
// tenantCascade's ASSOCIATED_SYSTEM_SCOPED_TABLES (its FK pre-clear list for
// org erasure — tenantCascade.ts:1113 `__testOnly` re-export), so this
// registry can't silently drift from that list if it's ever extended.
//
// `software_deployments` is ALSO in ASSOCIATED_SYSTEM_SCOPED_TABLES (for an
// unrelated erasure-ordering reason — see tenantCascade.ts) but is EXCLUDED
// here: verified against src/db/schema/software.ts:83, it has its own
// NOT NULL org_id column (and is separately registered in
// CORE_ORG_CASCADE_DELETE_ORDER, tenantCascade.ts:325) with no trigger
// keeping it in sync. Classifying it follows-parent would mean the merge
// engine never touches its org_id, silently pinning those rows to the dead
// loser org forever — CORRECTED to a plain repoint in REPOINT_TABLES below.
//
// `software_versions` is deliberately NOT derived from
// ASSOCIATED_SYSTEM_SCOPED_TABLES even though it has the same no-own-org_id
// shape: the dependency-pinning fix (#5473) replaced its generic `clearSql`
// pre-clear entry there with `deleteSoftwareCatalogsAndObjects` (it now also
// has to delete the version's uploaded S3 artifact, which a bare DELETE
// statement can't do), so it dropped out of that list. Its merge tenancy
// shape hasn't changed — it's still catalog_id-keyed with no org_id column —
// so it's classified by hand directly in SPECIAL below instead of relying on
// derivation.
const FOLLOWS_PARENT_NOTES: Readonly<Record<string, string>> = {
  device_commands: 'device-keyed',
  user_sso_identities: 'user-keyed',
  sso_sessions: 'provider-keyed',
  psa_ticket_mappings: 'connection/alert/device-keyed',
  deployment_results: 'deployment-keyed',
  // No org_id column: keyed by review_id / role_id / user_id, all of which
  // keep their ids through a merge (roles and users are repointed in place).
  access_review_items: 'review/role/user-keyed',
};
const FOLLOWS_PARENT_OWN_ORG_ID_EXCEPTIONS = new Set(['software_deployments']);

/**
 * ASSOCIATED_SYSTEM_SCOPED_TABLES entries this registry deliberately does NOT
 * classify, because the merge engine could never reach them: the walk iterates
 * `topologicalCascadeOrder()`, which only contains tables in
 * `getOrgCascadeDeleteOrder()`. A table with no `org_id` column that is also
 * not FK-reachable from one gets no policy dispatch at all, so registering a
 * `custom` policy for it would be a dead entry that reads as coverage.
 *
 * These are handled by `runPostPassFixups` in orgMerge.ts instead — the same
 * place `config_policy_assignments` (also polymorphic: level/target_id, no
 * org_id) is handled, for exactly the same reason.
 */
const POST_PASS_FIXUP_TABLES = new Set(['accounting_entity_mappings']);

/**
 * ASSOCIATED_SYSTEM_SCOPED_TABLES entries a merge never needs to touch at all.
 *
 * `partners` (#5075 W04) is there only because org ERASURE must un-wire
 * `partners.service_management_psa_connection_id` before deleting a bound
 * `psa_connections` row (ON DELETE RESTRICT). A merge deletes nothing:
 * `psa_connections` is a plain repoint (REPOINT_TABLES below), so the
 * connection keeps its id and the partner's binding stays valid with no
 * write to `partners`. The table has no org_id, is not FK-reachable from the
 * cascade walk, and lives on the partner axis, so a policy entry here would
 * be a dead entry that reads as coverage — same reasoning as
 * POST_PASS_FIXUP_TABLES, minus the fixup.
 */
const MERGE_NOOP_PARTNER_AXIS_TABLES = new Set(['partners']);

function buildFollowsParentEntries(): Record<string, OrgMergePolicy> {
  const entries: Record<string, OrgMergePolicy> = {};
  for (const { table } of tenantCascadeTestOnly.ASSOCIATED_SYSTEM_SCOPED_TABLES) {
    if (FOLLOWS_PARENT_OWN_ORG_ID_EXCEPTIONS.has(table)) continue;
    if (POST_PASS_FIXUP_TABLES.has(table)) continue;
    if (MERGE_NOOP_PARTNER_AXIS_TABLES.has(table)) continue;
    const note = FOLLOWS_PARENT_NOTES[table];
    if (!note) {
      // tenantCascade.ts gained a new ASSOCIATED_SYSTEM_SCOPED_TABLES entry
      // that this registry hasn't classified yet. Fail loudly rather than
      // silently leaving it unclassified (the contract test would also
      // catch this, but only if the table isn't otherwise in REPOINT_TABLES).
      throw new Error(
        `orgMergeRegistry: ASSOCIATED_SYSTEM_SCOPED_TABLES gained '${table}' with no follows-parent note — classify it in orgMergeRegistry.ts (verify first whether it has its own org_id column, like software_deployments does)`,
      );
    }
    entries[table] = { kind: 'follows-parent', note };
  }
  return entries;
}

const SPECIAL: Record<string, OrgMergePolicy> = {
  // PAM ownership-epoch lineage (#8203, spec §4). Append-only: the devices
  // repoint fires breeze_device_ownership_epoch_advance(), which closes each
  // loser-org epoch and opens the survivor epoch itself. The loser's epoch and
  // closure rows stay with the loser shell and go with its erasure; under an
  // evidence hold they are retained with the PAM chain
  // (EVIDENCE_HOLD_ANCHOR_TABLES) until the hold is released (#8746).
  device_ownership_epochs: { kind: 'leave-for-erasure', note: 'ownership lineage is immutable; the loser epoch closes when the devices repoint opens a survivor epoch' },
  device_ownership_epoch_closures: { kind: 'leave-for-erasure', note: 'ownership lineage is immutable; a loser-epoch closure belongs to the loser and goes with its erasure' },
  autopay_setup_attempts: {kind:'leave-for-erasure',note:'Immutable enrollment authority stays with the loser; its generation/status fence prevents completion after merge'},
  billing_payment_settings: { kind: 'keep-survivor' },
  ticket_approval_settings: { kind: 'keep-survivor' }, // verified: ticket_approval_settings_org_uq partial UNIQUE (org_id) — #4617; the survivor's override wins, like billing_payment_settings
  log_forwarding_cursors: { kind: 'keep-survivor' }, // PK org_id: a position in the survivor's own logs; the loser's logs join them at their stored time
  org_autopay_enrollments: { kind: 'custom', note: 'Cancel with org_merged and retain authority on the loser.' },
  org_autopay_consents: { kind: 'leave-for-erasure', note: 'Append-only authorization evidence belongs to the loser.' },
  org_payment_methods: { kind: 'custom', note: 'Remove and retain on loser; detach from original Stripe account after commit.' },
  invoice_autopay_schedules: { kind: 'custom', note: 'Cancel non-terminal schedules, detach enrollment authority, then repoint invoice history.' },
  invoice_collection_attempts: { kind: 'blocks-merge', note: 'Block reserved/created/confirming/processing; otherwise repoint history after detaching method authority.' },
  billing_notice_outbox: { kind: 'custom', note: 'Cancel unsent notices; repoint invoice rows and retain enrollment-only rows.' },
  billing_link_tokens: { kind: 'custom', note: 'Revoke all tokens; repoint invoice rows and retain enrollment-only rows.' },

  organizations: { kind: 'loser-shell' },

  // Caller verification (#6354 W01). Bindings are canonical per org: the
  // partial unique indexes cv_bindings_entra_active_uq / cv_bindings_os_active_uq
  // would 23505 on a plain repoint whenever both orgs bound the same Entra OID
  // or OS principal. The resolve-phase executor revokes BOTH colliding sides
  // (an ambiguous identity is no identity), the move-phase executor repoints,
  // and orgMerge.ts calls finishBindingMerge afterwards to expire loser
  // pending challenges and revoke unconsumed grants whose binding was revoked.
  // See services/callerVerification/merge.ts.
  caller_verification_subject_bindings: { kind: 'custom', note: 'Revoke both colliding identities before repoint; expire loser grants after move.' },
  // One policy row per org (cv_policy_org_uq); survivor's floors win.
  caller_verification_policies: { kind: 'keep-survivor' },

  // Track A durable authorization bindings copy both the automation owner and
  // the resource owner observed at admission. A plain org_id repoint leaves
  // expected_resource_org_id naming the loser and the deferred
  // automation_resource_bindings_expected_tenant_chk rejects the transaction.
  // The custom executor advances both axes together; partner-owned/system
  // bindings have a NULL expected_resource_org_id and remain unchanged.
  automation_resource_bindings: { kind: 'custom', note: 'repoint org_id and an org-owned expected_resource_org_id together so the durable authorization binding remains valid after the parent automation moves' },

  // Tool catalog W01 (#5215 / #5216). Two orgs may each register a source with
  // the same slug (`tool_sources_org_slug_uq` is per-org), so a plain repoint
  // aborts on 23505 and a dedupe-DELETE would silently destroy a working
  // integration. The executor renames the loser's colliding slug in-grammar and
  // rewrites every child's qualified_name, which embeds it.
  patch_install_outcomes: { kind: 'custom', note: 'repoint org_id, and with it patch_version_holds.limited_to_org_id of the holds these rows evidenced' },
  tool_sources: { kind: 'custom', note: 'rename a loser source whose slug collides with a survivor source (suffix stays inside tool_sources_slug_chk), rewrite the affected tool_source_tools.qualified_name values, then repoint org_id — so no registration is silently dropped' },
  tool_source_tools: { kind: 'custom', note: 'repoint org_id alongside the parent source; the owner-guard constraint trigger is deferred for the merge transaction, so parent and child may move in separate statements' },

  // Tool Catalog W03 (#5218). Two orgs may each own a flow with the same slug
  // (`flows_org_slug_uq` is per-org), so a plain repoint aborts on 23505 and a
  // dedupe-DELETE would silently destroy a draft.
  flows: { kind: 'custom', note: 'repoint org_id; a loser flow whose slug collides with a survivor flow is renamed <slug>_m<n> first so no flow is silently dropped (flows_org_slug_uq); moved flows that name a renamed loser tool source have their step tool references rewritten (resolve phase, before mergeToolSources renames), and an ENABLED flow so rewritten is paused paused_reason=org_merged in the same statement (its live publication still names the old qualified tool; it keeps enabled_publication_seq and must be re-enabled). The resolve phase also sets cancel_requested_at on every active loser-org flow run (org and partner-wide flows alike), ends parked runs (queued/waiting/awaiting_approval with no live lease) cancelled error_code=org_merged, and leaves running runs to stop at their next checkpoint — never written cancelled under a live lease' },
  // Tool Catalog W04 (#5219, 2027-01-06-130000-flow-runs.sql). Runs are
  // history that stays with the source org (the ai_agent_runs decision, plan
  // Open Decision 1); flow_versions is a plain repoint (REPOINT_TABLES).
  flow_runs: { kind: 'leave-for-erasure', note: 'org_id is trigger-immutable (flow_runs_immutable_guard); run history stays with the source org like ai_agent_runs, and keeps the action_intents (requesting_flow_run_id, org_id) FK consistent; active loser runs are cancelled in the flows resolve phase' },
  flow_webhook_deliveries: { kind: 'leave-for-erasure', note: 'delivery history of the source org; rows reference runs, which stay (flow_runs leave-for-erasure)' },
  flow_usage_counters: { kind: 'leave-for-erasure', note: 'derived monthly counters; a moved org flow starts a fresh row in the survivor (one month of headroom at most)' },
  flow_run_steps: { kind: 'leave-for-erasure', note: 'children of flow_runs (composite FK), erased with them' },

  // #5022 W01. Was a plain `repoint`. It still repoints org_id, but a merged
  // execution must not keep pointing at an `ai_agent_runs` row: runs are
  // `leave-for-erasure` (org_id is trigger-immutable,
  // 2026-09-06-a-agent-runs-org-immutable.sql), so the run stays with the
  // loser shell and dies with it while the execution moves to the survivor.
  //
  // `ai_session_id` is NOT actually at risk here — `ai_sessions` is itself in
  // REPOINT_TABLES and follows — but it is nulled together with the run id so
  // merge and device-move behave identically and "the fact survives, the
  // pointer does not" is ONE rule, not two. Do not "simplify" it back.
  //
  // The executor DOES write org_id, so it must NOT appear in
  // CUSTOM_EXECUTORS_THAT_NEVER_WRITE_ORG_ID.
  script_executions: { kind: 'custom', note: 'repoint org_id AND null ai_agent_run_id/ai_session_id — agent runs stay with the loser shell, so a repointed execution would otherwise hold a cross-tenant pointer' },

  // Append-only (BEFORE UPDATE triggers RAISE unconditionally; per-org hash chain):
  audit_logs: { kind: 'leave-for-erasure', note: 'append-only + per-org hash chain; rows die with the loser shell' },
  audit_log_chain: { kind: 'leave-for-erasure', note: 'genesis-row unique per org' },
  audit_chain_anchors: { kind: 'leave-for-erasure', note: 'append-only' },
  ml_feedback_events: { kind: 'leave-for-erasure', note: 'append-only' },
  // agent_rollback_events (#4371 fixup): breeze_app has UPDATE, DELETE,
  // TRUNCATE revoked by migrations/2026-09-13-agent-rollback-lifecycle.sql,
  // and breeze_audit_admin only gets DELETE for retention — the same
  // privilege topology as ml_feedback_events above, so no role the merge
  // could assume can issue the repoint UPDATE. Before #4371,
  // ensureAppRole.ts's blanket per-boot GRANT silently re-permitted UPDATE
  // on this table (a gap that predated this table's own migration, not
  // caused by it), which is what let REPOINT_TABLES membership work by
  // accident; #4371 closed that gap, which is the correct fix — this entry
  // reclassifies the merge side to match, rather than reopening the
  // privilege hole to keep working around it.
  //
  // Note the append-only trigger (agent_rollback_events_append_only) DOES
  // special-case a same-org-as-device org_id-only UPDATE as a "trusted
  // restamp" — but that branch is presently unreachable by any role able to
  // even attempt the UPDATE, so it isn't a live repoint path today; wiring
  // one up (e.g. a SECURITY DEFINER restamp function) is a separate,
  // deliberate follow-up, not something to back into via this fix.
  agent_rollback_events: { kind: 'leave-for-erasure', note: 'append-only rollback evidence; breeze_app has no UPDATE (and breeze_audit_admin has none either) — rows die with the loser shell, same as ml_feedback_events' },

  // peripheral_policy_delivery_events (#4806 fixup): breeze_app has UPDATE,
  // DELETE, TRUNCATE revoked by migrations/2026-10-08-100800-peripheral-
  // policy-delivery-events-revoke-update.sql, and breeze_audit_admin only
  // gets SELECT/DELETE (INSERT/UPDATE/TRUNCATE revoked in the table's own
  // migrations/2026-09-11-peripheral-effective-policy-v2.sql) — the same
  // privilege topology as agent_rollback_events immediately above, so no
  // role the merge could assume can issue the repoint UPDATE. Before #4806,
  // breeze_app's real UPDATE grant (deliberately kept so moveOrg.ts could
  // restamp org_id) is what let REPOINT_TABLES membership work; #4806
  // revoked that grant because the restamp is redundant with the
  // breeze_cascade_device_org_id() SECURITY DEFINER trigger (see
  // DEVICE_ORG_FK_CASCADE_TABLES in routes/devices/core.ts), so this entry
  // reclassifies the merge side to match, rather than reopening the
  // privilege hole to keep working around it.
  //
  // The append-only trigger (peripheral_policy_delivery_events_append_only)
  // DOES special-case a same-org-as-device org_id-only UPDATE as a "trusted
  // restamp" — but, same as agent_rollback_events, that branch is presently
  // unreachable by any role able to even attempt the UPDATE, so it isn't a
  // live repoint path today; wiring one up is a separate, deliberate
  // follow-up, not something to back into via this fix.
  peripheral_policy_delivery_events: { kind: 'leave-for-erasure', note: 'append-only delivery evidence; breeze_app has no UPDATE (and breeze_audit_admin has none either) — rows die with the loser shell, same as agent_rollback_events' },

  // Column-level immutability: a BEFORE UPDATE row trigger RAISEs when
  // `org_id` changes, so these cannot be re-tenanted by ANY role the merge
  // can assume (the triggers are `tgenabled = 'O'`, and both bypasses —
  // `ALTER TABLE ... DISABLE TRIGGER` and `session_replication_role =
  // 'replica'` — need table ownership / superuser, neither of which
  // `breeze_app` has). `leave-for-erasure` is not a preference here, it is
  // the only physically reachable classification. The preview counts these
  // rows as destroyed, so the operator is told before the merge runs.
  // Enforced by the `no org_id-mutating policy sits on a table whose org_id
  // a trigger blocks` contract test.
  //
  // action_intents: PRE-EXISTING MISCLASSIFICATION, not rebase fallout — it
  // was `repoint-dedupe` (keyed on the real `action_intents_org_idem_uniq`
  // index), but `action_intents_block_content_update()` has listed `org_id`
  // in its immutable set since the table shipped
  // (migrations/2026-07-18-action-intents.sql, re-asserted verbatim by the
  // three later CREATE OR REPLACE migrations through 2026-09-05-a). The
  // repoint UPDATE raises `action_intents content is immutable` and aborts
  // the entire merge the moment the loser org holds a single intent; the
  // Wave-2 gauntlet never caught it because its fixture creates none.
  // diagnostic_access_grants: a source-org administrator's read approval for
  // one device. The device-move trigger restamps grant rows with the device, so
  // live ones are fenced first (orgMergeCustomExecutors.fenceDiagnosticAccessGrants).
  diagnostic_access_grants: { kind: 'custom', note: 'pending requests expire and active grants are revoked in the resolve phase (the device trigger then restamps the dead rows with their device) — a source-org approval never authorizes reads in the survivor org' },
  // Ticket-scoped intents: `tickets` repoints while these rows stay, so the
  // merge clears `scope_ticket_id` before the walk (#13217,
  // orgMergeIntentScope.ts). Without that, action_intents_scope_ticket_org_fk
  // can never match again and the merge aborts with 23503 at COMMIT.
  action_intents: { kind: 'leave-for-erasure', note: 'org_id is trigger-immutable (action_intents_block_content_update, since 2026-07-18) — a repoint raises and aborts the merge; durable approval records die with the loser shell. Ticket-scoped rows have scope_ticket_id cleared before the walk (detachLoserTicketScopedIntents, #13217), because their tickets move' },
  // ai_agent_runs: org_id joined the immutable set in
  // migrations/2026-09-06-a-agent-runs-org-immutable.sql, which also encodes
  // the owner decision it exists for (2026-08-23): agent-run history stays
  // with the SOURCE org rather than following the device/org it was moved
  // from. Leaving it for erasure is that same decision applied to a merge.
  // This also keeps the composite
  // action_intents(requesting_agent_run_id, org_id) -> ai_agent_runs(id, org_id)
  // FK self-consistent: intents and runs stay together under the loser and
  // are erased together (tenantCascade deletes action_intents first —
  // alphabetical order happens to be the correct child-before-parent order).
  ai_agent_runs: { kind: 'leave-for-erasure', note: 'org_id is trigger-immutable (ai_agent_runs_immutable_guard); run history stays with the source org per the 2026-08-23 owner decision' },
  // ai_alert_verdicts (Phase 2 wave P2-1, #4187): hangs off a run that
  // itself stays with the source org (ai_agent_runs disposition above) —
  // same reasoning, not a separate immutability trigger.
  // AI Operator thin slice (#5205 W03, #5208). Task/operation/outbox history
  // is immutable, source-org history for exactly the reason ai_agent_runs is:
  // a task's evidence (its runs, its intents, its device command) all stays
  // with the loser, so repointing the task alone would split one remediation's
  // story across two orgs. `ai_operator_tasks.org_id` is also the anchor of
  // four composite (x, org_id) FKs, so a bare repoint would 23503 anyway.
  //
  // `ai_operator_tasks` is `custom`, not plain `leave-for-erasure`, because
  // leaving it alone is not sufficient: `mergeAiAgents` REPOINTS every
  // loser-org ai_agents row to the survivor, so a task still in a live state
  // would keep coordinating under a dead tenant against an agent that now
  // belongs to someone else. The executor fences those tasks first (see
  // fenceAiOperatorTasks in orgMergeCustomExecutors.ts). It moves and drops
  // nothing — the fence IS the whole disposition, and the rows are then
  // erased with the loser shell like their siblings below.
  ai_operator_tasks: { kind: 'custom', note: 'live tasks are fenced to state=stopping BEFORE ai_agents repoints (resolve phase), then left for erasure with the loser shell — task history never follows a merge, same rule as ai_agent_runs' },
  ai_run_workspaces: { kind: 'leave-for-erasure', note: 'a workspace is the sandbox record of one run, and runs never follow a merge (ai_agent_runs disposition, 2026-08-23 owner decision); the composite (run_id, org_id) FK also makes a bare org_id repoint fragile — rows die with the loser shell' },
  ai_operator_operations: { kind: 'leave-for-erasure', note: 'operations hang off a task that stays with the source org (ai_operator_tasks disposition) via a composite (task_id, org_id) FK; they are erased with it' },
  ai_run_artifacts: { kind: 'custom', note: 'SPLIT by anchor, because the two anchors move in opposite directions: run-anchored rows (run_id NOT NULL) stay with the loser shell — their composite (run_id, org_id) FK targets ai_agent_runs, which is leave-for-erasure with a trigger-immutable org_id, so re-pointing one would 23503 even under SET CONSTRAINTS ALL DEFERRED — while session-anchored rows (run_id NULL) ARE re-pointed, because ai_sessions is itself in REPOINT_TABLES and leaving them behind would hide a live session\'s own artifacts from the surviving org (RLS reads ai_run_artifacts.org_id, not the session\'s) and then erase them with the loser shell. The composite FK is MATCH SIMPLE, so the re-pointed rows violate nothing; no unique constraint, so no dedupe. See orgMergeCustomExecutors.ts moveAiRunArtifacts' },
  ai_operator_task_outbox: { kind: 'leave-for-erasure', note: 'coordinator wake rows for a task that stays with the source org; a fenced task has nothing left to wake, and the rows cascade with the task on erasure' },
  // Recipe Library wave E2 (#6167). All four hang off a task that stays with
  // the source org (the ai_operator_tasks disposition above) through composite
  // (task_id, org_id) FKs, so they are erased with it and never repointed.
  // `leave-for-erasure`, NOT `custom`: the fence they need happens inside
  // fenceAiOperatorTasks, which already runs in the resolve phase and now
  // also detaches their device/ticket/contact/connection pointers — a second
  // custom executor would only duplicate it, and
  // orgMergeRegistry.integration.test.ts requires every `custom` table to have
  // its own CUSTOM_EXECUTORS entry.
  // #9981. A reservation hangs off a task that stays with the source org
  // (composite (task_id, org_id) FK), so it stays too. It is not lost to the
  // survivor: admission there reads the active reservations of every org
  // merged into it (org_merge_events), so a fenced task whose effect may
  // still land keeps blocking a second offboarding of the same account.
  ai_operator_account_reservations: { kind: 'leave-for-erasure', note: 'provider-account reservations of a task that stays with the source org; survivor-side admission still reads them through org_merge_events until the loser shell is erased' },
  ai_operator_task_targets: { kind: 'leave-for-erasure', note: 'frozen targets of a task that stays with the source org; fenceAiOperatorTasks detaches their device/ticket/contact pointers in the resolve phase, before devices/tickets/contacts repoint, then the rows are erased with the loser shell' },
  ai_operator_task_target_accounts: { kind: 'leave-for-erasure', note: 'frozen provider identities behind a contact target; the connection pointers are nulled in the resolve phase before m365_connections repoints and google_workspace_connections keeps the survivor, and the immutable external_id is retained as evidence' },
  ai_operator_task_steps: { kind: 'leave-for-erasure', note: 'step attempts of a task that stays with the source org; erased with it' },
  // Append-only: breeze_app has no UPDATE on this table at all, so any
  // repointing policy would 42501 — `leave-for-erasure` is the only legal
  // kind here, and it is also the correct one.
  ai_operator_task_events: { kind: 'leave-for-erasure', note: 'append-only task timeline; breeze_app holds no UPDATE grant, and the timeline is source-org evidence — erased with the loser shell under breeze_audit_admin' },
  // Recipe Library wave E4 (#6169). Plan content hangs off a task that stays
  // with the source org through composite (task_id, org_id) FKs; it is task
  // history, not a live grant, and both tables carry BEFORE UPDATE triggers
  // that refuse an org_id change — so they are erased with the task, never
  // repointed.
  ai_operator_plan_approvals: { kind: 'leave-for-erasure', note: 'plan content of a task that stays with the source org (composite task FK); org_id is trigger-immutable, erased with the loser shell' },
  ai_operator_plan_approval_effects: { kind: 'leave-for-erasure', note: 'immutable approved-effect evidence (UPDATE revoked + trigger) of a task that stays with the source org; erased with it' },
  script_proposals: { kind: 'custom', note: 'non-terminal proposals are fenced to status=expired BEFORE devices repoint (resolve phase), then left for erasure with the loser shell — proposal history is source-org incident history, same rule as ai_operator_tasks and ai_agent_runs' },
  script_proposal_reviews: { kind: 'leave-for-erasure', note: 'append-only review evidence hangs off a proposal that stays with the source org via a composite (proposal_id, org_id) FK; erased with it' },
  ai_alert_verdicts: { kind: 'leave-for-erasure', note: 'verdicts hang off ai_agent_runs (leave-for-erasure) and cascade with them; alert/group FKs cascade too' },
  // ai_agent_schedules (Phase 2 wave P2-2, #4189): dual-owner (org_id XOR
  // partner_id) config, same "not a normal org_id table" shape as ai_agents
  // above. An org override only makes sense against the LOSER org's own
  // partner-baseline relationship; the survivor keeps whatever override it
  // already has (or none, falling back to the baseline). Partner baseline
  // rows have org_id NULL and are never touched by an org merge at all.
  ai_agent_schedules: { kind: 'leave-for-erasure', note: 'org override rows tighten a partner baseline for the LOSER org only; the survivor keeps its own overrides. Partner rows have org_id NULL and are not merge participants.' },
  // Wisp W02 (#9908): an org-scoped delegation grant borrowed its grantor's
  // authority for one org; org_id is trigger-immutable (wisp_grants_update_guard).
  wisp_grants: { kind: 'leave-for-erasure', note: 'an org-scoped grant borrowed the grantor\'s authority for the LOSER org and its pinned revision names that org; it never follows a merge — the grantor turns Wisp on for the survivor again. Partner-wide grants have org_id NULL and are not merge participants.' },
  // Wisp autonomy ladder W03a (#12956, plan D9): a promotion is earned on one
  // org's own record, and the survivor's record changes with the merge.
  wisp_operation_promotions: { kind: 'custom', note: 'resolve: take the survivor\'s wisp-operation lock for the pilot operation (a grant in flight commits first), then revoke every unrevoked promotion of the SURVIVOR (revoked_via org_merge, a reason that names neither org) inside the merge transaction, so re-promotion needs new evidence after the merge; preview: the loser\'s rows count as dropped and the survivor\'s as revoked; move: none — the loser\'s promotions stay with the loser (their org_id is trigger-immutable) and are erased with the loser shell. See orgMergeCustomExecutors.ts revokeSurvivorWispPromotions' },
  // ai_agent_fix_watches (Wave 6 PR 2, #3828): a fix-held watch is per-run
  // HISTORY tied to a specific ai_agent_runs row that itself never follows
  // an org merge (see ai_agent_runs above) — repointing the watch while its
  // run stays under the loser shell would split one remediation's story
  // across two orgs. Same composite (org_id, partner_id) FK fragility as
  // llm_egress_events/ai_unattended_exposure applies too. Its intent stays
  // with the loser as well (action_intents above). Moving the loser's devices
  // fires breeze_device_moved_fix_watches (#13033), which ends a watch that is
  // still live as 'inconclusive' and never re-stamps it.
  ai_agent_fix_watches: { kind: 'leave-for-erasure', note: 'watch history is tied to a run that itself stays with the source org (ai_agent_runs disposition); composite (org_id, partner_id) FK also makes a bare org_id repoint fragile — rows die with the loser shell' },
  // ai_agent_graduation (P2-5, #4192): derived history — a colon-key's
  // promotion journey is computed from ai_agent_op_evidence rows that are
  // themselves tied to runs which stay with the source org (ai_agent_runs
  // disposition above). Repointing the graduation row while its evidence
  // stays under the loser shell would split one key's story across two
  // orgs, same reasoning as ai_agent_fix_watches immediately above.
  offline_transition_effects: { kind: 'leave-for-erasure', note: 'immutable source-owned offline history; pending alerts validate current device ownership and historical events never repoint to destination tenant' },
  ai_agent_graduation: { kind: 'leave-for-erasure', note: 'graduation state is derived from evidence tied to runs that stay with the source org (ai_agent_runs disposition); rows die with the loser shell rather than repoint into a story the evidence cannot follow' },
  ai_agent_impact_daily: { kind: 'leave-for-erasure', note: 'derived per-org daily rollup of runs/verdicts/watches that all themselves stay with the loser org (ai_agent_runs disposition) — repointing would double-count the survivor and nothing can regenerate under it; rows die with the loser shell' },
  // ai_agent_op_evidence (P2-5, #4192): each row is a historical copy of a
  // single terminal outcome (an intent, a watch verdict, an act execution,
  // a verdict vote) tied to a run/watch that itself stays with the source
  // org — same "history stays put" decision as ai_agent_fix_watches /
  // ai_agent_runs above, not a separate call.
  ai_agent_op_evidence: { kind: 'leave-for-erasure', note: 'evidence rows are historical copies of outcomes tied to runs/watches that stay with the source org (ai_agent_runs disposition); rows die with the loser shell' },
  // ai_memory_blocks: deliberately absent — no `org_id` column (owner_org_id); owner rows cascade by FK; see migration 2027-01-04-110100-ai-memory-blocks.sql header (Wisp W03, w00 A9). A survivor repoint of
  // org-owned blocks is a possible later enhancement; today the loser's blocks die with the loser shell.
  // AI Suggested Fixes W1. fix_outcomes: each row is one historical attempt in
  // the org it ran in; restamping would double-count or re-attribute proof.
  // fix_memory: derived; org rows are recomputed from fix_outcomes, partner
  // rows (org_id NULL) are not merge participants. The loser's rows die with
  // the loser shell and jobs/tenantErasure.ts rebuilds the partner aggregate.
  fix_outcomes: { kind: 'leave-for-erasure', note: 'attempt history stays with the org it ran in; restamping would double-count proof. Rows die with the loser shell; tenantErasure rebuilds partner memory' },
  fix_memory: { kind: 'leave-for-erasure', note: 'derived aggregate: org rows are rebuilt from fix_outcomes (which stay with the loser); partner rows have org_id NULL and are not merge participants' },
  // ticket_drafts (P2-4, #4191): CUSTOM, not leave-for-erasure — the row
  // must not survive INTO the merge, or `tickets`' own `repoint` aborts it.
  //
  // `tickets` is a plain `repoint`: `UPDATE tickets SET org_id = survivor
  // WHERE org_id = loser` runs unconditionally in the move phase, for every
  // ticket the loser org owns. `ticket_drafts_ticket_org_fk (ticket_id,
  // org_id) -> tickets(id, org_id)` requires a draft's org_id to match its
  // ticket's org_id. `leave-for-erasure` is a no-op during the merge itself
  // (rows are only actually destroyed later, when the loser org shell is
  // erased) — so a loser-org draft sits untouched with org_id = loser while
  // the tickets repoint just changed ITS ticket's org_id to survivor. The
  // instant that happens the FK's two legs disagree, and — now that this
  // constraint is DEFERRABLE INITIALLY IMMEDIATE (org-lifecycle contract) —
  // that disagreement raises 23503 immediately rather than waiting for
  // COMMIT, aborting the whole merge the moment the loser org holds a
  // single ticket with a draft. This is NOT about ticket_drafts_run_org_fk /
  // ticket_drafts_intent_org_fk (those legs are fine: run_id/intent_id stay
  // NULL-safe because MATCH SIMPLE never checks a NULL column, and neither
  // ai_agent_runs nor action_intents ever repoint, so there's no org_id
  // drift on that side to detect) — it is specifically the ticket_org_fk
  // leg, driven by `tickets` repointing out from under it.
  //
  // Fix: classify `custom` with a RESOLVE-phase executor
  // (`resolveTicketDrafts`, orgMergeCustomExecutors.ts) that DELETEs every
  // loser-org ticket_drafts row before ANY table's `move` phase runs (the
  // walk completes `resolve` for every table before starting `move` on any
  // — see `MergePolicyPhase` in orgMerge.ts), so by the time `tickets`
  // repoints, no draft is left to disagree with it. Drafts are ephemeral AI
  // proposals awaiting human approval (not the ticket_comments row itself),
  // so losing an in-flight draft in an org merge is acceptable — a fresh
  // triage run under the surviving organization regenerates one. The `move`
  // half is a no-op (resolve already leaves zero rows).
  ticket_drafts: { kind: 'custom', note: 'resolve-phase DELETE of every loser-org row before tickets repoints (its ticket_org_fk composite FK would otherwise 23503 the moment tickets moves org_id out from under a draft) — drafts are ephemeral AI proposals, not the durable ticket_comments record, so dropping them is acceptable; see orgMergeCustomExecutors.ts resolveTicketDrafts/moveTicketDrafts' },
  // ai_agent_circuit_state (Wave 6 PR 2, #3828): per-(org_id, agent_id)
  // failure-streak STATE, not a config row to carry forward — repointing
  // would let a loser org's failure streak silently open (or mask) a
  // circuit for an agent now living in the survivor org, attributing one
  // org's reliability history to another. Same composite (org_id,
  // partner_id) FK fragility as the tables above. The PRIMARY KEY is
  // (org_id, agent_id) itself, so there is no single-column org_id repoint
  // available anyway — the row would need to be reinserted under the new
  // key, i.e. a fresh circuit, which is exactly what closed+erased achieves.
  ai_agent_circuit_state: { kind: 'leave-for-erasure', note: 'per-org failure-streak state, not carried config; composite (org_id, partner_id) FK also makes a bare org_id repoint fragile — rows die with the loser shell' },
  // AI script authoring W04 (#5612): per-org lane circuit, not carried config
  // — a survivor org must not inherit a loser's failure streak (or its open
  // circuit). Rows die with the loser shell.
  ai_script_lane_state: { kind: 'leave-for-erasure', note: 'per-org unattended-lane failure streak and circuit state, not carried config; the survivor keeps its own lane state' },
  // AI script authoring W04 (#5612): the ORG GRANT row is singleton org config
  // (ai_script_policies_org_uq, a total UNIQUE on org_id) — the survivor's
  // own grant wins and the loser's is dropped, exactly like ai_budgets. Partner
  // CEILING rows have org_id NULL and are not merge participants at all.
  ai_script_policies: { kind: 'keep-survivor' }, // verified: ai_script_policies_org_uq (org_id) WHERE org_id IS NOT NULL
  // AI device file read policy (#8852): org override row is singleton org config
  // (ai_data_policies_org_uq, total UNIQUE on org_id); survivor's wins. Partner
  // default rows have org_id NULL and are not merge participants.
  ai_data_policies: { kind: 'keep-survivor' }, // verified: ai_data_policies_org_uq (org_id)
  // llm_egress_events (#3922 phase 2, landed on main 2026-08-27): per-request
  // egress telemetry — which org attempted which outbound LLM dial, allowed or
  // blocked. Repointing would attribute the loser org's egress history to the
  // survivor (and the composite (org_id, partner_id) FK to organizations means
  // an org_id-only UPDATE breaks the moment the two orgs' partners differ).
  // Same disposition as ai_agent_runs: history stays with the source org and
  // dies with the loser shell; the preview discloses the row count.
  // llm_egress_daily_rollups (#4120): the long-term daily summary of the same
  // telemetry. Same disposition and same composite FK; a repoint would also
  // collide on the (org_id, day, surface, host) primary key whenever both
  // orgs dialled the same host on the same day.
  llm_egress_daily_rollups: { kind: 'leave-for-erasure', note: 'daily egress summary is per-org history like llm_egress_events; composite (org_id, partner_id) FK and the (org_id, day, surface, host) PK make a repoint fragile — rows die with the loser shell' },
  llm_egress_events: { kind: 'leave-for-erasure', note: 'egress telemetry is per-org history; composite (org_id, partner_id) FK also makes a bare org_id repoint fragile — rows die with the loser shell' },
  // ai_unattended_exposure (Wave 5 Part A, #3827): the blast-cap reservation
  // ledger shared by the act lane and the policy-decide lane. Same
  // disposition as llm_egress_events for the same two reasons: it is
  // per-org exposure HISTORY (repointing would attribute the loser org's
  // unattended-action count to the survivor, corrupting the cap it exists
  // to enforce), and it carries the identical composite (org_id, partner_id)
  // FK to organizations, so a bare org_id UPDATE breaks the moment the two
  // orgs' partners differ. No writer exists yet in this PR either way.
  ai_unattended_exposure: { kind: 'leave-for-erasure', note: 'unattended-exposure history is per-org (like llm_egress_events); composite (org_id, partner_id) FK also makes a bare org_id repoint fragile — rows die with the loser shell' },
  // AI chargeback (#7608): a run is only "this org closed this month". The
  // survivor may legitimately close the same month itself, and the unique
  // (org_id, period_start) would collide on a repoint, so the loser's runs stay
  // with the loser shell and die with its erasure. Its charges and claims move
  // (REPOINT_TABLES); their run_id is a snapshot id with no FK, so nothing
  // references a run that stays behind.
  ai_usage_charge_runs: { kind: 'leave-for-erasure', note: 'per-(org, month) close marker; unique (org_id, period_start)' },

  // Durable PAM actuation evidence (Track E org-merge contract,
  // specs/2026-08-31-s0-track-e-pam-org-merge-contract-design.md; PAM
  // ownership epochs W6 #8208, spec §8): never re-tenanted, never destroyed,
  // never bypassed. Repoint is physically unreachable (pam_actuation_results:
  // UPDATE revoked from breeze_app + unconditional 42501 trigger; the chain is
  // anchored to its ownership epoch by breeze_pam_chain_epoch_guard).
  //
  // `epoch-frozen` (non-mutating): the rows stay at the loser's org_id and
  // epoch and keep the loser as an evidence-hold shell. Pre-walk refusal
  // (collectMergeBlockers) depends on the transfer mode: OFF — any loser row
  // refuses, exactly the former blocks-merge; ON (PAM_OWNERSHIP_EPOCH_TRANSFER
  // + the database switch) — only an actuation that is not
  // pam_actuation_is_closed() refuses. devices_pam_history_move_guard applies
  // the same rule per device at the devices repoint (TOCTOU backstop).
  pam_actuations: { kind: 'epoch-frozen', note: 'durable PAM lifecycle evidence stays at its loser epoch under an evidence hold; refused while any loser actuation is not closed (transfer on) or exists at all (transfer off)' },
  pam_actuation_results: { kind: 'epoch-frozen', note: 'append-only PAM evidence (UPDATE revoked + unconditional RAISE) follows its actuation: stays with the held loser shell; refusal is decided on pam_actuations (transfer on) or on any row (transfer off)' },
  // Un-actuated requests follow their device into the survivor (the devices
  // restamp trigger, cause org_merge) after the resolve half expires the live
  // ones (OD4); actuated ones are frozen evidence and stay with the held
  // shell. See orgMergeCustomExecutors.ts resolveElevationRequests.
  elevation_requests: { kind: 'custom', note: 'resolve: expire live un-actuated loser requests (OD4, ownership_changed); move: none — devices_restamp_unactuated_elevation_requests carries un-actuated rows with their device, actuated rows stay at their epoch under the evidence hold' },
  elevation_audit: { kind: 'derived', note: 'follows its request: devices_restamp_unactuated_elevation_requests restamps the audit rows of every request it moves (composite (elevation_request_id, org_id) FK, deferred for the merge); rows of requests that stay remain with the held loser shell' },

  // partner_export_configuration_org_state is trigger-maintained (SECURITY
  // DEFINER triggers on the policy tables regenerate it — verified in
  // migrations/2026-07-25-partner-export-canonical-configuration.sql);
  // breeze_app has DML revoked on all three tables in this group.
  partner_export_configuration_org_state: { kind: 'derived', note: 'SECURITY DEFINER triggers regenerate as parents move' },
  // CORRECTED (review): these two move via their own composite FK, NOT a
  // trigger. Verified in
  // migrations/2026-07-23-partner-export-material-state-hardening.sql:
  // partner_export_device_material_state_device_org_fk (device_id, org_id)
  // -> devices(id, org_id) ON UPDATE CASCADE (and the site-keyed twin). When
  // the merge engine repoints devices.org_id / sites.org_id, Postgres
  // cascades org_id here for free — the merge engine never touches either
  // table directly.
  partner_export_device_material_state: { kind: 'derived', note: 'org_id moves via the (device_id, org_id) -> devices(id, org_id) ON UPDATE CASCADE FK, not trigger regeneration' },
  partner_export_site_material_state: { kind: 'derived', note: 'org_id moves via the (site_id, org_id) -> sites(id, org_id) ON UPDATE CASCADE FK, not trigger regeneration' },

  // Track B durable evidence (fix round 1 of Task 3, S0 Track B port,
  // 2026-08-31): the same physical shape as partner_export_device_material_state
  // above — org_id moves via the (device_id, org_id) -> devices(id, org_id)
  // ON UPDATE CASCADE FK, not a direct UPDATE. Originally misclassified
  // `repoint`: the contract test connects as the schema owner, so it never
  // caught that `breeze_app` has UPDATE (and TRUNCATE) REVOKEd on both
  // tables in their own append-only-evidence migrations
  // (2026-09-28-100000-agent-health-observations.sql,
  // 2026-09-28-100002-software-inventory-observations.sql) — `repoint`'s
  // unconditional `UPDATE ... SET org_id` as breeze_app would have raised
  // 42501 mid-merge, after the loser org was already fenced.
  agent_health_observations: { kind: 'derived', note: 'org_id moves via the (device_id, org_id) -> devices(id, org_id) ON UPDATE CASCADE FK; UPDATE is revoked from breeze_app (append-only evidence)' },
  software_inventory_observations: { kind: 'derived', note: 'org_id moves via the (device_id, org_id) -> devices(id, org_id) ON UPDATE CASCADE FK; UPDATE is revoked from breeze_app (append-only evidence)' },
  // #6263 W03a (DECISION W03-c). A rule's org_id/partner_id are a trigger-kept
  // copy of its parent set's: yara_rules_inherit_owner overwrites them on every
  // write, and yara_rule_sets_propagate_owner rewrites them when the parent's
  // owner changes. A direct repoint would be silently reverted to the parent's
  // org, so the merge never writes this table — the yara_rule_sets repoint moves it.
  yara_rules: { kind: 'derived', note: 'owner columns copied from yara_rule_sets by trigger; the parent repoint propagates (yara_rule_sets_propagate_owner)' },

  // No org_id column — tenancy via parent rows, which we re-point:
  ...buildFollowsParentEntries(),

  // Not derived from ASSOCIATED_SYSTEM_SCOPED_TABLES (see the comment above
  // FOLLOWS_PARENT_NOTES) — classified by hand instead. Same shape as the
  // derived entries: no org_id column, tenancy inferred via catalog_id ->
  // software_catalog. A merge repoints software_catalog.org_id (REPOINT_TABLES
  // below); since a version's org is never read directly, only joined through
  // its catalog row, every version pinned by the loser org re-homes to the
  // surviving org for free the moment its parent catalog repoints — the merge
  // engine does nothing to software_versions directly.
  software_versions: { kind: 'follows-parent', note: 'parent-keyed (software_catalog)' },

  // Singleton config rows (UNIQUE(org_id)) — survivor's config wins:
  audit_retention_policies: { kind: 'keep-survivor' }, // verified: audit_retention_policies.org_id UNIQUE (audit.ts) — every org now gets one seeded by breeze_seed_org_audit_retention (#4824), so both sides of a merge always collide on a plain repoint
  ai_budgets: { kind: 'keep-survivor' }, // verified: ai_budgets.org_id UNIQUE (ai.ts)
  portal_access_policies: { kind: 'keep-survivor' }, // verified: portal_access_policies_org_uq partial UNIQUE (org_id); spec §5.3 survivor wins
  // W9 (#11386, plan D1): a SCIM bearer credential bound to the LOSER org and its
  // proven tenant. Never re-pointed: the merge fences the loser (status 'merging'
  // → shell), so its tokens stop authenticating, and the MSP creates a token on
  // the survivor. The identities those tokens managed repoint with
  // portal_user_identities and stay reserved by (issuer, subject).
  portal_scim_tokens: { kind: 'leave-for-erasure', note: 'credential bound to the loser org and its proven tenant; the fenced loser stops authenticating it; the MSP mints a new token on the survivor' },
  portal_access_requests: { kind: 'repoint-dedupe', key: ['email'], keyWhere: "{status} = 'pending'" }, // verified: portal_access_requests_pending_email_uq (org_id, email) WHERE status = 'pending'
  portal_branding: { kind: 'keep-survivor' }, // verified: portal_branding.org_id UNIQUE (portal.ts)
  org_billing_profile_assignments: { kind: 'keep-survivor' }, // org_id UNIQUE
  org_ticket_settings: { kind: 'keep-survivor' }, // verified: org_ticket_settings.org_id UNIQUE (ticketConfig.ts)
  pam_org_config: { kind: 'keep-survivor' }, // verified: pam_org_config_org_id_unique (pam.ts)
  client_ai_org_policies: { kind: 'keep-survivor' }, // verified: client_ai_org_policies_org_uniq (clientAi.ts)
  client_ai_tenant_mappings: { kind: 'keep-survivor' }, // verified: client_ai_tenant_mappings_org_uniq; also UNIQUE(entra_tenant_id): two different tenants can't both map to survivor
  google_workspace_connections: { kind: 'keep-survivor' }, // verified: google_workspace_connections_org_uniq (google.ts)
  user_risk_policies: { kind: 'keep-survivor' }, // verified: user_risk_policy_org_idx (userRisk.ts)
  // Topology site location W2 (#7886): one derived presence-state row per org. NOT keep-survivor (the plan's
  // first choice): the merge's own devices / discovery_profiles / network_baselines repoints fire the presence
  // invalidation triggers DURING the move phase, which upsert the survivor's row after the resolve phase has
  // already decided whether to drop the loser's, so a later keep-survivor repoint of the loser's row would hit the
  // survivor's primary key (23505) and abort the merge. The loser's row is inert state (its fingerprint and
  // presence rows repoint and then fail the survivor's version check, spec S§7.3); it is erased with the shell.
  topology_org_presence_state: { kind: 'leave-for-erasure', note: 'derived per-org presence state; the merge\'s devices/declaration repoints mark the survivor dirty through triggers mid-walk, so a keep-survivor repoint would collide on the PK — the loser row is inert and dies with the shell' },

  // Unique-key tables — drop loser rows that would collide, move the rest:
  m365_connections: { kind: 'repoint-dedupe', key: ['profile'] }, // verified: m365_connections_org_profile_uniq (org_id, profile)
  // M365 tenant sync (spec §3.5). The five snapshot/state tables are `custom`
  // with a resolve-phase DELETE (orgMergeCustomExecutors.ts) rather than
  // `leave-for-erasure`: m365_sync_state's (connection_id, org_id) FK targets
  // m365_connections, which repoint-dedupes ABOVE, and m365_intune_devices's
  // (breeze_device_id, org_id) FK targets `devices`, a plain repoint — a row
  // left under the dead loser org violates the deferred FK at COMMIT. Same
  // shape as ticket_drafts/tickets.
  m365_sync_state: { kind: 'custom', note: 'resolve-phase DELETE of every loser-org row before m365_connections repoints — its (connection_id, org_id) composite FK would otherwise be violated at COMMIT; the sync ticker re-seeds state for the surviving connection (spec §10)' },
  m365_users: { kind: 'custom', note: 'resolve-phase DELETE of every loser-org row — a re-derivable Graph snapshot keyed to a connection that may not survive the merge; the next sync repopulates under the survivor' },
  m365_intune_devices: { kind: 'custom', note: 'resolve-phase DELETE of every loser-org row before devices repoints — its (breeze_device_id, org_id) composite FK would otherwise be violated at COMMIT; the next Intune run re-links devices in the survivor org' },
  m365_ca_policies: { kind: 'custom', note: 'resolve-phase DELETE of every loser-org row — re-derivable Graph snapshot, repopulated by the next sync' },
  m365_license_skus: { kind: 'custom', note: 'resolve-phase DELETE of every loser-org row — re-derivable Graph snapshot, repopulated by the next sync' },
  // History is NEVER deleted: it cannot be regenerated. Destination wins on a
  // date collision. verified: m365_secure_score_snapshots_org_date_uniq
  // (org_id, score_date), m365_posture_rollups_org_date_uniq (org_id, rollup_date).
  m365_secure_score_snapshots: { kind: 'repoint-dedupe', key: ['score_date'] },
  m365_posture_rollups: { kind: 'repoint-dedupe', key: ['rollup_date'] },
  // #5784 W05. History, NOT a re-derivable snapshot: Graph retains sign-in logs
  // ~30 days, so a merge that deleted these would destroy evidence nothing can
  // reproduce. Same disposition as the two tables above, and for the same stated
  // reason. Dedupe key is the Graph event id, which the unique index
  // m365_signin_events_org_graph_uniq (org_id, graph_id) already enforces:
  // a loser row whose graph_id already exists under the survivor is dropped,
  // the rest repoint. There is no composite FK to violate at COMMIT — the table
  // deliberately carries no connection_id.
  m365_signin_events: { kind: 'repoint-dedupe', key: ['graph_id'] },
  tenant_variables: { kind: 'repoint-dedupe', key: ['key'] }, // verified: tenant_variables_org_key_uniq (org_id, key) WHERE org_id IS NOT NULL — trivially true for org-scoped rows
  catalog_item_org_pricing: { kind: 'repoint-dedupe', key: ['catalog_item_id'] }, // verified: catalog_item_org_pricing_item_org_uq (catalog_item_id, org_id)
  ticket_form_org_links: { kind: 'repoint-dedupe', key: ['form_id'] }, // verified: ticket_form_org_links_form_org_uq (form_id, org_id)
  // Multi-org report series W02 (spec §3.2): verified
  // report_series_org_targets_series_org_uniq (series_id, org_id). On a
  // collision the survivor's row is kept and the loser's dropped — either way
  // the survivor ends up WITH a row, so an exclusion (target_mode 'all') wins,
  // as the spec requires; in 'selected' mode the inclusion wins symmetrically.
  report_series_org_targets: { kind: 'repoint-dedupe', key: ['series_id'] },
  // #8313: migration_window_orgs PK (window_id, org_id). When both merged orgs
  // are in one window, the loser's row collides with the survivor's and is
  // dropped; the survivor stays in the window either way.
  migration_window_orgs: { kind: 'repoint-dedupe', key: ['window_id'] },
  // Wisp W04 (#9910): wisp_thread_sessions links a session to its thread; the
  // row's org_id is the session's org (composite (session_id, org_id) FK to
  // ai_sessions, which is itself repointed), so it follows the session. The
  // key is the PK (thread_id, session_id); session_id is globally unique, so a
  // collision cannot happen and the dedupe half always drops nothing.
  wisp_thread_sessions: { kind: 'repoint-dedupe', key: ['thread_id', 'session_id'] },
  // wisp_thread_attachments' org_id is its artifact's org (composite
  // (artifact_id, org_id) FK to ai_run_artifacts). Attachment artifacts are
  // session-anchored or unanchored (run_id NULL), which moveAiRunArtifacts
  // re-points, so the pair stays consistent under SET CONSTRAINTS ALL
  // DEFERRED; (thread_id, artifact_id) is unique and unaffected by org_id.
  // wisp_threads (focus_org_id) has no org_id column and is not a merge
  // participant: a loser focus is cleared by its FK when the shell is erased.
  wisp_thread_attachments: { kind: 'repoint' },
  // #6592: Gmail mailbox connections carry org_id; repoint them to the survivor
  // instead of letting the FK cascade delete them with the loser org. Plain
  // repoint (no dedupe): the only unique is (partner_id, mailbox_address), which
  // does NOT include org_id, and a merge is within one partner — so two orgs can
  // never already hold the same partner+mailbox, and repointing org_id cannot
  // create a collision. Microsoft rows have org_id NULL and are not matched.
  ticket_mailbox_connections: { kind: 'repoint' }, // Gmail rows carry org_id; plain repoint to the survivor preserves the cursor/sub/generation. Safety against a survivor credential that reads a DIFFERENT Google account is enforced at POLL time: every sweep verifies the mailbox's live immutable sub against the stored google_account_sub before ingesting and goes reauth_required on a mismatch, and a sweep already in flight when the merge commits stops at its next generation check, which also requires the org it loaded the credential for (sweepOneGmail). m365 rows carry org_id NULL and never merge.
  oauth_client_blocks: { kind: 'repoint-dedupe', key: ['client_id'] }, // verified: oauth_client_blocks_org_client_uniq (org_id, client_id) — migrations/2026-05-07, not in Drizzle schema
  sso_verified_domains: { kind: 'repoint-dedupe', key: ['domain'] }, // verified: sso_verified_domains_org_domain_idx (org_id, domain)
  alert_correlation_groups: { kind: 'repoint-dedupe', key: ['group_key'] }, // verified: alert_correlation_groups_org_key_uq (org_id, group_key)
  ai_cost_usage: { kind: 'repoint-dedupe', key: ['period', 'period_key'] }, // verified: ai_cost_usage_org_period_idx (org_id, period, period_key)
  // AI model registry W02 (#7600, quorum #12): one org override per
  // (surface, role) — verified: ai_model_assignments_org_uq (org_id, surface,
  // role) WHERE org_id IS NOT NULL. Two merged orgs can't both keep one; the
  // survivor's wins. Partner-wide rows have org_id NULL and are not merge
  // participants (keyWhere mirrors the index's partial predicate, as
  // deliverable_template_sets below). Merges are same-partner, so the
  // deferrable (org_id, offering_partner_id) composite FK holds after the repoint.
  ai_model_assignments: { kind: 'repoint-dedupe', key: ['surface', 'role'], keyWhere: '{org_id} IS NOT NULL' },
  ai_budget_alert_events: { kind: 'repoint-dedupe', key: ['period', 'period_key', 'threshold_pct'] }, // verified: ai_budget_alert_events_org_period_rung_uidx (org_id, period, period_key, threshold_pct)
  ai_credit_debits: { kind: 'repoint' }, // #9451: undelivered/failed credit debits are obligations, so they follow the survivor (leave-for-erasure would delete them unbilled with the loser shell). idempotency_key is GLOBALLY unique, so a repoint can never collide; no composite FKs. Merges are same-partner, so the billed partner is unchanged.
  ai_budget_reservations: { kind: 'repoint-dedupe', key: ['idempotency_key'] }, // verified: ai_budget_reservations_org_idempotency_uidx (org_id, idempotency_key). Its composite (session_id, org_id) FK to ai_sessions is DEFERRABLE INITIALLY IMMEDIATE so the merge can re-point ai_sessions and this table in separate statements.
  client_ai_usage: { kind: 'repoint-dedupe', key: ['client_user_id', 'period', 'period_key'] }, // verified: client_ai_usage_bucket_uniq (org_id, client_user_id, period, period_key)
  cipp_devices: { kind: 'repoint' }, // derived state, rebuilt on next sync
  cipp_groups: { kind: 'repoint' }, // derived state, rebuilt on next sync
  cipp_licenses: { kind: 'repoint' }, // derived state, rebuilt on next sync
  cipp_mfa: { kind: 'repoint' }, // derived state, rebuilt on next sync
  cipp_sync_runs: { kind: 'repoint' }, // log table, follows the survivor org
  cipp_tech_commands: { kind: 'repoint' }, // command log, follows the survivor org
  cipp_tenant_mappings: { kind: 'repoint-dedupe', key: ['integration_id', 'cipp_tenant_id'] }, // verified: uq_cipp_tenant_mappings_tenant (integration_id, cipp_tenant_id)
  contact_external_links: { kind: 'repoint-dedupe', key: ['system', 'external_id'] }, // verified: contact_external_links_uniq (org_id, system, external_id)
  contact_roles: { kind: 'repoint' }, // exact assignment uniqueness includes contact/scope ids; V1 has no per-scope primary unique
  // deliverable_template_sets_org_name_uq (org_id, name) WHERE org_id IS NOT NULL
  // (2026-10-16-100500) — a plain repoint raises 23505 when both orgs own a set
  // with the same name. Partner-wide sets (org_id NULL) are never merge
  // participants, and keyWhere keeps them out of the collision predicate on
  // both sides. A dropped loser set takes its items with it (both branch FKs
  // are ON DELETE CASCADE), and a template set carries no delivery history —
  // the deliverables it produced are separate rows with their own disposition.
  deliverable_template_sets: { kind: 'repoint-dedupe', key: ['name'], keyWhere: '{org_id} IS NOT NULL' },
  // Items ride the parent: their only unique is (set_id, name), which no
  // repoint can collide on, and both (set_id, org_id)/(set_id, partner_id)
  // branch FKs are DEFERRABLE INITIALLY IMMEDIATE so parent and child may
  // repoint in separate statements under SET CONSTRAINTS ALL DEFERRED.
  deliverable_template_items: { kind: 'repoint' },
  // ticket_checklist_templates_org_name_uq (org_id, name) WHERE org_id IS NOT
  // NULL (2026-10-16-191300) — a plain repoint raises 23505 when both orgs own
  // a template with the same name. NOT repoint-dedupe: unlike
  // deliverable_template_sets, a checklist template IS live-referenced —
  // service_deliverables.checklist_template_id and
  // deliverable_template_items.checklist_template_id (#5783 W03) both point at
  // it with ON DELETE SET NULL, so deleting a colliding loser would silently
  // NULL those pointers and empty every future occurrence's checklist, with no
  // error and no signal. That is the exact failure the W03 delete guard exists
  // to prevent; the merge path must not open a second door to it. Rename on
  // collision instead, exactly as service_deliverables does, then repoint.
  // Partner-wide templates (org_id NULL) are never merge participants, and the
  // collision predicate carries `org_id IS NOT NULL` on both sides.
  ticket_checklist_templates: { kind: 'custom', note: "rename colliding loser templates (same name under the survivor org) with a ' (merged <org8>)' suffix, then repoint all rows; NEVER delete — service_deliverables.checklist_template_id and deliverable_template_items.checklist_template_id reference it with ON DELETE SET NULL (#5783 W03), so a delete silently empties future checklists" },
  // Items ride the parent: their only unique is (template_id, label), which no
  // repoint can collide on, and both (template_id, org_id)/(template_id,
  // partner_id) branch FKs are DEFERRABLE INITIALLY IMMEDIATE so parent and
  // child may repoint in separate statements under SET CONSTRAINTS ALL
  // DEFERRED.
  ticket_checklist_template_items: { kind: 'repoint' },
  // Business-hours calendars (#8973 W4): org-owned calendars follow their org
  // (spec §8.2). No org-axis unique exists (business_calendars_partner_name_uq
  // is partner rows only), so a plain repoint cannot collide. The children copy
  // the owner pair; their owner guards are DEFERRABLE INITIALLY IMMEDIATE, and
  // the revision/interval immutability triggers allow an org_id-only restamp
  // (Gate B15), so tickets that snapshotted a loser revision keep a valid one.
  business_calendars: { kind: 'repoint' },
  business_calendar_revisions: { kind: 'repoint' },
  business_calendar_intervals: { kind: 'repoint' },
  business_calendar_holidays: { kind: 'repoint' },
  // Ticket routing rules (#8883 W5): org-owned rules follow their org. No
  // org-axis unique exists on name or (org_id, position) — ordering is
  // (position, id) — so a plain repoint cannot collide. The same-partner
  // reference guard is a DEFERRABLE INITIALLY IMMEDIATE constraint trigger and
  // a merge stays inside one partner, so it checks the final state and passes.
  ticket_routing_rules: { kind: 'repoint' },
  ticket_routing_rule_org_links: { kind: 'repoint-dedupe', key: ['rule_id'] }, // verified: ticket_routing_rule_org_links_rule_org_uq (rule_id, org_id)
  delegant_m365_connections: { kind: 'repoint-dedupe', key: ['customer_label'] }, // verified: delegant_m365_org_customer_uniq (org_id, customer_label)
  remediation_suggestions: { kind: 'repoint-dedupe', key: ['source_type', 'source_id'] }, // superset of its four partial uniques (org_id, source_type, source_id, {script_id|script_template_id|playbook_id|target_type}); derived rows, over-dropping is safe
  // service_deliverables_org_contract_name_uq (org_id, COALESCE(contract_id, nil), name)
  // — 2026-10-15-170000. NOT repoint-dedupe: the loser's row carries its
  // occurrences and evidence via ON DELETE CASCADE, i.e. the delivered/waived
  // history the customer portal (#5573) shows. Rename on collision instead,
  // exactly as audit_baselines does, then repoint everything.
  service_deliverables: { kind: 'custom', note: "rename colliding loser deliverables (same COALESCE(contract_id), name under the survivor) with a ' (merged <org8>)' suffix, then repoint all rows; NEVER delete — service_deliverable_occurrences/evidence are ON DELETE CASCADE and are the delivery history" },
  tunnel_allowlists: { kind: 'repoint-dedupe', key: ['direction', 'pattern', "COALESCE({site_id}, '00000000-0000-0000-0000-000000000000'::uuid)"] }, // verified: tunnel_allowlists_org_direction_pattern_site_idx (2026-08-08-proxy-session-lifetime.sql)
  // action_intents used to be classified here as a `repoint-dedupe` keyed on
  // action_intents_org_idem_uniq. It is now `leave-for-erasure` above: the
  // index reading was right, but org_id is trigger-immutable so no repoint
  // can run at all. See the note there.
  device_mtls_certificates: { kind: 'repoint-dedupe', key: ['serial_number'] }, // verified: device_mtls_certificates_org_serial_uq (org_id, serial_number)
  // CORRECTED (controller ruling R1): was a plain repoint, but
  // user_risk_org_user_calc_idx is a TOTAL unique on (org_id, user_id,
  // calculated_at) and user_id is the SAME person across both orgs — a user
  // scored in both orgs at the same instant would raise 23505 and abort the
  // whole merge. This is the only plain-repoint table whose org-scoped unique
  // is not disambiguated by an org-specific column (devices/sites/ids); the
  // other 18 hits from the catalog sweep are safe by construction.
  user_risk_scores: { kind: 'repoint-dedupe', key: ['user_id', 'calculated_at'] },

  // Hand-written executors (Task 3):
  //
  // CORRECTED (final review): the five entries immediately below were all
  // `repoint-dedupe`, whose generic DELETE aborts the ENTIRE merge with 23503
  // the moment a colliding loser row has a child. Verified against
  // `pg_constraint` on a live database rather than the Drizzle models — the
  // sweep and its full output are recorded in
  // `.superpowers/sdd/2026-08-26-org-lifecycle-w2-merge-engine/task-8-fixwave.md`.
  // Every inbound FK below is NON-deferrable, so `SET CONSTRAINTS ALL DEFERRED`
  // does not help; the reference has to be moved off the doomed row first.
  //
  //   discovered_assets    <- network_monitors.asset_id, snmp_devices.asset_id,
  //                           unifi_clients/unifi_devices/unifi_device_telemetry
  //                           .discovered_asset_id            (5x NO ACTION)
  //   plugin_installations <- plugin_logs.installation_id     (NO ACTION, NOT NULL)
  //   playbook_definitions <- playbook_executions.playbook_id (NO ACTION, NOT NULL)
  //   pam_signer_groups    <- pam_rules.match_signer_group_id (ON DELETE RESTRICT)
  //   reports              <- report_runs.report_id           (ON DELETE CASCADE since
  //                           2026-10-27-130100, #3198 W01 — a delete would
  //                           silently drop runs instead of raising 23503;
  //                           the #4247 composite owner FKs cascade too)
  //   incidents            <- incident_actions.incident_id,
  //                           incident_evidence.incident_id   (2x NO ACTION, NOT NULL)
  //
  // The first five re-home their children onto the SURVIVOR's row and then
  // delete the now-unreferenced duplicate. `incidents` does not delete at all
  // (see its note) — an incident is a case file, not a derived row.
  discovered_assets: { kind: 'custom', note: 're-home network_monitors/snmp_devices/unifi_* children onto the survivor asset with the same ip_address, then delete the duplicate; SPLIT across phases because discovered_assets rides sites\' ON UPDATE CASCADE (see CUSTOM_RESOLVE_EXECUTORS)' },
  plugin_installations: { kind: 'custom', note: 're-home plugin_logs.installation_id onto the survivor installation for the same catalog_id, then delete the duplicate' },
  playbook_definitions: { kind: 'custom', note: 're-home playbook_executions.playbook_id (and remediation_suggestions.playbook_id) onto the survivor definition with the same lower(name), then delete the duplicate' },
  custom_field_definitions: { kind: 'custom', note:
    'UNIQUE (org_id, field_key) (#3257 W02) makes a plain repoint raise 23505 when both orgs define the same key — for two orgs imported from one Datto tenant, that is every key. '
    + "Re-homes the loser definition's values onto the survivor's identically-keyed definition, then drops the duplicate. "
    + 'A blind repoint-dedupe DELETE would cascade-delete those values once device_custom_field_values lands (W05). '
    + 'The collision predicate is org_id-equality on both sides, so partner-wide definitions (org_id NULL, #2135) are never touched by an org merge.' },
  pam_signer_groups: { kind: 'custom', note: 're-home pam_rules.match_signer_group_id onto the survivor group with the same name, then delete the duplicate (the FK is ON DELETE RESTRICT — a plain dedupe DELETE raises 23503)' },
  // Learned networks (#12369 W01a): unlike the block above, every learned-network FK is DEFERRABLE INITIALLY
  // IMMEDIATE and the fold relies on the merge's SET CONSTRAINTS ALL DEFERRED. The collision is the
  // non-deferrable unique learned_network_gateways_fingerprint_uniq, resolved per fingerprint in RESOLVE.
  learned_networks: { kind: 'custom', note: 'fold identical fingerprints (gateway_mac, gateway_address) into the survivor in RESOLVE: re-point device rows and grants to the survivor fingerprint, merge a network whose fingerprints all fold into one survivor network, unassign one that would split; MOVE repoints the rest (learnedNetworks/orgMerge.ts)' },
  // CORRECTED (P2-3 review, #4190): `reports` was a plain `repoint` — correct
  // until P2-3 gave it its FIRST collidable unique index,
  // `reports_source_ai_agent_schedule_uniq (org_id, source_ai_agent_schedule_id)
  // WHERE source_ai_agent_schedule_id IS NOT NULL`. A PARTNER-WIDE narrative
  // schedule mints one definition per org, so merging two orgs under the same
  // partner repoints both onto `(survivor, same schedule)` -> 23505, and the
  // whole merge aborts. `repoint-dedupe` cannot fix it either: its DELETE of
  // the loser's duplicate definition would take that definition's
  // report_runs with it — `report_runs.report_id` is ON DELETE CASCADE since
  // 2026-10-27-130100 (#3198 W01; it was NO ACTION before and raised 23503),
  // and report_run_deliveries / service_deliverable_evidence cascade from
  // the runs in turn — so run history would be lost SILENTLY. The custom
  // executor re-homes report_runs (and recipients, deliverable evidence and
  // auto-evidence bindings, #7443) onto the survivor's definition BEFORE
  // deleting the duplicate, so nothing cascades. Same shape
  // as plugin_installations/plugin_logs, so the same remedy.
  //
  // Narrative definitions dedupe by non-NULL source_ai_agent_schedule_id.
  // Portal self-service definitions have a second pass keyed by type and
  // explicitly restricted to portal_self_service=true on both sides, so
  // ordinary reports of the same type remain independent.
  reports: { kind: 'custom', note: "dedupe narrative-schedule definitions by source_ai_agent_schedule_id, portal-self-service definitions by type, and ai_fleet_design definitions by type (Fleet Designer W01, #5651); in all three passes re-home report_runs.report_id (with its org_id, #4247 — the remaining runs follow via the report_runs repoint), re-point service_deliverable_evidence.report_id and service_deliverables.auto_evidence_report_id (#7443 — evidence would otherwise CASCADE away with the duplicate and the auto-evidence binding SET NULL; sd_evidence_report_run_fk is DEFERRABLE since 2026-12-03-120200 so the run/evidence pair may mismatch until commit), dedupe report_schedule_recipients by (report_id, contact_id), and re-home remaining recipients before deleting duplicate definitions. Multi-org report series children (W02) colliding on reports_series_active_child_uniq (org_id, series_id) are ARCHIVED in place, never deleted and never re-homed (their runs and evidence stay attached to the archived child); their recipient overrides are unioned onto the survivor's child with removes winning. NEVER delete report runs or recipient rows except recipient-key collisions; partner-owned definitions (org_id NULL, #3198) are never touched by an org merge — the pass keys on org_id = loser" },
  incidents: { kind: 'custom', note: "NULL the colliding loser row's source_ref (it leaves the incidents_source_ref_unique partial index, which is WHERE source_ref IS NOT NULL) and record the old value in `summary`; NEVER delete — incident_actions/incident_evidence are NOT NULL NO ACTION children and an incident is a case file, not a derived row" },
  contacts: { kind: 'custom', note: 'clear loser is_primary if survivor has one, then repoint (partial unique)' },
  alert_rules: { kind: 'custom', note: "repoint, but fold a live built-in rule into the survivor's of the same name (alert_rules_builtin_anchor_uidx: one per org and name): its alerts and everything that names it follow, a colliding open alert is closed, 'off' wins, then the folded rule is deleted — see orgMergeAlertRules.ts" },
  backup_configs: { kind: 'custom', note: 'clear loser is_default if survivor has one, then repoint (org-owned storage creds must NOT be dropped)' },
  trust_pages: { kind: 'custom', note: 'public identity — loser page always retired (children cascade); never repointed' },
  audit_baselines: { kind: 'custom', note: 'deactivate (is_active=false) colliding active baselines; NEVER DELETE — audit_baseline_results and audit_baseline_apply_approvals are ON DELETE CASCADE' },
  pax8_orders: { kind: 'custom', note: 'delete loser direct draft/awaiting orders colliding with survivor partial unique, repoint rest' },
  // CORRECTED (review): repoint-dedupe would DELETE colliding loser
  // findings, but fleet_remediation_runs (finding_id, org_id) ->
  // fleet_findings(id, org_id) ON DELETE CASCADE and
  // fleet_finding_devices.finding_id -> fleet_findings.id ON DELETE CASCADE
  // both hang off fleet_findings.id — deleting a loser finding silently
  // wipes its remediation-run history and live device membership. Verified
  // both FKs in migrations/2026-08-16-fleet-hygiene-findings.sql.
  fleet_findings: { kind: 'custom', note: 'set resolved_at on colliding loser findings (removes them from the fleet_findings_live_episode_uq partial index WHERE resolved_at IS NULL) — NEVER delete: fleet_remediation_runs/fleet_finding_devices cascade; then repoint all rows' },
  // CORRECTED (review): repoint-dedupe would DELETE the loser row outright
  // on a (user_id, role_id) collision, silently discarding its site_ids /
  // device_group_ids arrays (per-org access scoping) instead of carrying
  // that access forward to the survivor.
  // org_custom_field_values: repoint-dedupe on field_key. Its unique key
  // (org_id, field_key) includes the repointed org_id, so a loser row whose
  // field_key the survivor already holds would raise 23505 on a plain repoint;
  // the dedupe drops the loser's value for that key and keeps the survivor's.
  org_custom_field_values: { kind: 'repoint-dedupe', key: ['field_key'] }, // verified: org_custom_field_values_org_def_uq (org_id, field_key)
  organization_users: { kind: 'custom', note: "union the loser row's site_ids/device_group_ids arrays into the surviving membership row, then delete the loser row" },
  // ai_agents — dual-owner config table (org_id XOR partner_id). Only the
  // org-owned rows are in merge scope; the partner-wide ones (org_id IS NULL)
  // are never touched, and their `ai_agents_partner_kind_uq` partial index
  // (WHERE org_id IS NULL AND disabled_at IS NULL) therefore cannot collide.
  //
  // `ai_agents_org_kind_uq ON (org_id, kind) WHERE disabled_at IS NULL` CAN
  // collide — both orgs may run an active agent of the same kind — so a plain
  // repoint raises 23505. A `repoint-dedupe` DELETE is not available either:
  // three inbound FKs are ON DELETE RESTRICT (ai_agent_runs.agent_id,
  // ai_sessions.agent_id, automations.managed_by_agent_id), and the loser's
  // ai_agent_runs are `leave-for-erasure` and therefore still referencing the
  // row at merge time. Neutralize instead, exactly as audit_baselines and
  // fleet_findings do.
  ai_agents: { kind: 'custom', note: "disable colliding loser agents (disabled_at=now(), enabled=false — the same write agentService.disableAgent makes) so they leave the ai_agents_org_kind_uq partial index, then repoint all rows; NEVER delete — ai_agent_runs/ai_sessions/automations are ON DELETE RESTRICT children" },
  // Controller ruling R2 (spec compliance): the design doc says the loser's
  // org-bound capabilities are "revoked, not repointed". Repointing alone
  // would silently hand the survivor a live credential the loser's contacts
  // still hold. These two repoint AND revoke through each table's ESTABLISHED
  // mechanism — api_keys.status='revoked' (mirroring
  // tenantLifecycle.revokeApiKeysForOrgIds) and enrollment_keys.expires_at=now()
  // (through enrollmentCredentialExpiry.expireEnrollmentCredentialsForOrgIds,
  // which every suspension path also uses). No new columns.
  api_keys: { kind: 'custom', note: "revoke the loser's keys (status='revoked') BEFORE repointing so the survivor's own keys are never touched; counts surfaced as a merge warning" },
  enrollment_keys: { kind: 'custom', note: "expire the loser's installer tokens and then its keys (expires_at=now(), under the parent-key row lock an installer redemption holds) BEFORE repointing so the survivor's own keys are never touched and no in-flight redemption leaves a live child key; counts surfaced as a merge warning" },
  installer_bootstrap_tokens: { kind: 'custom', note: "backstop after enrollment_keys: expire the loser's unexpired tokens (exhausted ones too: a cancelled install refunds a slot) BEFORE repointing (redemption ignores the parent key's expiry and would mint a child key in the survivor); counts surfaced as a merge warning" },
};

// Every remaining cascade table: a plain org_id repoint, no dedup needed.
// GENERATED mechanically per the brief: SPECIAL was written first, the
// contract test was run, and its printed `missing` array (232 tables) was
// pasted in verbatim below. `users` (email globally unique — a person's one
// row simply moves) and `portal_users` (no email unique — nothing can
// collide) are deliberately here rather than in SPECIAL, per the brief.
// Same for vendor-mapping integration tables (huntress_org_mappings,
// s1_org_mappings, unifi_site_mappings, organization_external_links, etc.):
// they carry no org-scoped unique key, so after the merge the survivor simply
// holds BOTH orgs' mappings and there is nothing to dedupe or drop.
//
// CORRECTED (final review): an earlier version of this comment claimed the
// duplicates "surface in the merge summary". They do not, and the summary has
// no mechanism that could — it is keyed by table and carries only moved/dropped
// counts, so two mappings landing under one org are indistinguishable from two
// unrelated rows moving. `organization_external_links` is the ONE exception,
// and only because `collectDuplicates` (orgMerge.ts) runs an explicit
// `GROUP BY system HAVING count(*) > 1` for it; the huntress/s1/unifi mapping
// tables get no such pass and their duplicates are silent by design — a
// re-import may bind to either row.
const REPOINT_TABLES: readonly string[] = [
  "access_reviews",
  "account_deletion_requests",
  "agent_logs",
  "agent_rollback_directives",
  // agent_rollback_events removed (#4371 fixup): reclassified 'leave-for-erasure'
  // in SPECIAL above — breeze_app has no UPDATE on this append-only table.
  // agreement_request_recipients / agreement_requests (#8865 W1b): composite
  // (…, org_id) FKs are DEFERRABLE, so parent and child org_id move in separate
  // statements; the only unique key, (request_id, email), cannot collide across orgs.
  "agreement_request_recipients",
  "agreement_requests",
  "ai_action_plans",
  // #11990: follows its session; the composite FK to ai_sessions(id, org_id)
  // is DEFERRABLE, and execution_id is unique across orgs, so no collision.
  "ai_action_reviews",
  // ai_invocations (#7600 W02) is append-only, but its trigger admits exactly
  // the org_id-only UPDATE this policy issues while the loser org is fenced
  // 'merging' (same partner), and breeze_app holds a column-level UPDATE
  // (org_id) grant for it — so usage history follows the merged client
  // (spec §5.5; chargeback W10).
  "ai_invocations",
  // AI model registry W08b (#7606): legacy AI model config archive (history,
  // partner axis); org-level rows follow the merged client.
  "ai_model_registry_legacy_archive",
  "ai_screenshots",
  "ai_sessions",
  // AI chargeback (#7608): billed history and unbilled charges follow the
  // merged client; claims follow so a merged invocation is never re-claimed.
  // Claims are write-once: breeze_app holds only a column-level UPDATE (org_id)
  // grant, which is all this plain repoint statement needs.
  "ai_usage_charge_claims",
  "ai_usage_charges",
  "alert_correlation_members",
  "alert_external_refs",
  "alert_templates",
  "alerts",
  "analytics_dashboards",
  "asset_checkouts",
  "asset_physical_placements",
  "assist_requests",
  "audit_baseline_apply_approvals",
  "audit_baseline_results",
  "audit_policy_states",
  "automation_action_results",
  // automation_occurrence_claims (Tool Catalog W06, #5221, 2027-01-09-100000):
  // claims follow their automation so a merged automation never re-admits a
  // claimed occurrence. Append-only: breeze_app holds only UPDATE (org_id),
  // which is all this plain repoint needs; the append-only trigger admits an
  // org_id → org_id restamp and the DEFERRED owner guard checks the moved row
  // against its automation at commit. Unique key (automation_id,
  // occurrence_key) carries no org_id, so a repoint cannot collide.
  "automation_occurrence_claims",
  "automation_policies",
  "automation_run_device_results",
  "automations",
  "backup_chains",
  "backup_jobs",
  "backup_policies",
  "backup_profiles",
  // Backup Provider Integration W01 (#6008). Plain org_id repoints, NOT the
  // resolve-phase DELETE that m365_intune_devices uses.
  //
  // The reason m365 deletes is that its rows are a re-derivable Graph snapshot
  // whose (breeze_device_id, org_id) FK would be violated at COMMIT if they
  // were LEFT BEHIND under the dead loser org. Repointing them would also have
  // worked; deleting was chosen because the next sync rebuilds them. Here the
  // rows are cheap to move and moving them is strictly better: the customer
  // mapping, the device link and the 28-day ledger all survive the merge
  // instead of going blank until the next 30-minute poll.
  //
  // Every composite FK among these three (and onto devices and organizations)
  // is DEFERRABLE INITIALLY IMMEDIATE, so the merge's SET CONSTRAINTS ALL
  // DEFERRED lets parent and child org_id move in separate statements and the
  // whole set is consistent at COMMIT. No unique key on any of the three is
  // org-scoped — (connection_id, vendor_customer_id), (connection_id,
  // vendor_device_id), (provider_device_id, day) and the partial
  // breeze_device_id index are all org-independent — so a plain repoint can
  // never raise 23505 and none of them needs repoint-dedupe. As with
  // huntress_org_mappings, after a merge the survivor simply holds BOTH orgs'
  // customer mappings; duplicates are tolerated by design and are silent.
  "backup_provider_customers",
  "backup_provider_device_history",
  "backup_provider_devices",
  // Restore authorizations travel with their target device and snapshot.
  "backup_restore_authorizations",
  "backup_seed_series",
  "backup_sla_configs",
  "backup_sla_events",
  // Snapshot attestations travel with their device and snapshot.
  "backup_snapshot_attestations",
  // Snapshot id ownership moves with the org; the id itself never changes.
  "backup_snapshot_id_reservations",
  "backup_snapshot_retirements",
  "backup_snapshots",
  // Derived file-index checkpoint of a device's backups (#11736). Repointed with the org; the snapshot
  // tenancy reset clears every snapshot pointer to it, so the merged delta snapshots re-hydrate.
  "backup_tree_checkpoints",
  // Storage key history (and its revocation evidence) moves with the org.
  "backup_storage_credential_history",
  // Multipart uploads of write sessions travel with their session.
  "backup_storage_session_uploads",
  // Short-lived storage sessions travel with their device and snapshot.
  "backup_storage_sessions",
  "backup_verifications",
  "bare_metal_recoveries",
  "brain_device_context",
  "browser_extensions",
  "browser_policies",
  "browser_policy_violations",
  "c2c_backup_configs",
  "c2c_backup_items",
  "c2c_backup_jobs",
  "c2c_connections",
  "c2c_consent_sessions",
  "caller_verification_destinations",
  "caller_verifications",
  "capacity_predictions",
  "capacity_thresholds",
  "circuit_served_sites",
  "circuit_terminations",
  "circuits",
  "cis_baseline_results",
  "cis_baselines",
  "cis_remediation_actions",
  "client_ai_prompt_templates",
  "config_policy_backup_settings",
  "config_policy_onedrive_libraries",
  "config_policy_onedrive_settings",
  "configuration_policies",
  // Partner-wide rows (org_id NULL) never match the `WHERE org_id = <loser>`
  // repoint. A connection the merge deduplicates disappears from its source,
  // and the next reconcile retires the incident (spec §2.1).
  "connection_health_incidents",
  // contact_custom_field_values: plain repoint. Its unique key (contact_id,
  // field_key) is per contact, and a contact belongs to one org, so repointing
  // org_id cannot manufacture a collision.
  "contact_custom_field_values",
  "contract_billing_period_outcomes",
  "contract_billing_periods",
  "contract_documents",
  "contract_hour_periods",
  "contract_lines",
  "contract_renewal_notices",
  "contract_skipped_billing_periods",
  "contract_template_versions",
  "contract_templates",
  "contracts",
  // custom_field_definitions moved to SPECIAL (kind: 'custom') in #3257 W02 —
  // custom_field_definitions_org_key_uq makes a plain repoint raise 23505.
  "customer_email_domains",
  "deployment_invites",
  "deployments",
  "device_agent_health_latest",
  "device_boot_metrics",
  // Third-party patch outcomes (#14129): plain repoint. The open-record unique key
  // (device_id, source, package_id) is per device, so it cannot collide across orgs; the
  // (opened_outcome_id, org_id) and (device_id, org_id) keys are DEFERRABLE INITIALLY
  // IMMEDIATE for the merge's SET CONSTRAINTS ALL DEFERRED. The device-move trigger
  // breeze_patch_broken_installs_device_moved stands down while the loser is merging.
  "device_broken_installs",
  "device_change_log",
  "device_config_state",
  "device_connections",
  // device_custom_field_values (#3257 W05): plain repoint. It carries org_id
  // and device_id, and its only unique index is (device_id, definition_id),
  // which cannot collide across orgs because a device belongs to one org —
  // the devices under the loser org repoint with it.
  "device_custom_field_values",
  "device_disks",
  "device_event_logs",
  // device_external_links: plain repoint, and the unique key was checked first.
  // device_external_links_uniq is (partner_id, system, COALESCE(source_instance,
  // ''), external_id) — PARTNER-scoped, with no org_id in it. An org merge keeps
  // both orgs under the SAME partner, so two links that would collide after the
  // merge were already forbidden before it; a repoint cannot manufacture a
  // 23505. Nothing to dedupe.
  "device_external_links",
  // device_function_assessments (Fleet Designer W02, #5652): plain repoint —
  // device state follows the device; its only unique index is (device_id)
  // WHERE active, which cannot collide across orgs because a device belongs to
  // one org. The devices FK is ON UPDATE CASCADE, so re-stamping the device
  // row re-stamps the assessment; the merge repoint is then an idempotent
  // no-op on the same value.
  "device_function_assessments",
  // fleet_design_applied_items (Fleet Designer W03, #5653): plain repoint —
  // UNIQUE (report_run_id, item_ref) cannot collide across orgs because
  // report_run_id is unique; created_refs/before_image hold ids of rows that
  // are themselves repointed (groups, policies, assessments, devices).
  "fleet_design_applied_items",
  "device_filesystem_cleanup_runs",
  "device_filesystem_scan_state",
  "device_filesystem_snapshots",
  // #13824: repointed with their device and group, like memberships; the
  // device-org trigger's merge fence keeps them, and the deferred owner check
  // sees the group and the row in the survivor at COMMIT.
  "device_group_admissions",
  "device_group_memberships",
  "device_groups",
  "device_hardware",
  "device_hardware_components",
  "device_hardware_events",
  "device_hardware_health",
  "device_ip_history",
  "device_link_groups",
  // device_memory_modules (#5351): plain repoint — its only unique index is
  // (device_id, slot_key), which cannot collide across orgs because a device
  // belongs to one org.
  "device_memory_modules",
  "device_metrics",
  "device_network",
  // device_network_isolations (#10089): plain repoint — its only unique index
  // is (device_id) WHERE unresolved, which cannot collide across orgs because
  // a device belongs to one org. Its composite FKs to devices, incidents and
  // incident_actions are DEFERRABLE INITIALLY IMMEDIATE, so the merge's
  // SET CONSTRAINTS ALL DEFERRED lets parents and this row repoint in separate
  // statements; breeze_network_isolation_device_moved skips a merging org.
  "device_network_isolations",
  "device_oem_policy_side",
  "device_oem_update_status",
  "device_patches",
  "device_process_samples",
  "device_recovery_keys",
  "device_registry_state",
  "device_reliability",
  "device_reliability_baselines",
  "device_reliability_history",
  "device_restore_point_attempts",
  "device_sessions",
  "device_software_inventory_state",
  "device_time_daily",
  "device_time_status",
  // Per-volume disk history (#13090): plain repoint. The unique keys
  // ((device_id, volume_key) and (volume_id, sample_day)) are per device, so
  // they cannot collide across orgs; the composite device FKs are DEFERRABLE
  // INITIALLY IMMEDIATE for the merge's SET CONSTRAINTS ALL DEFERRED.
  "device_volume_usage_daily",
  "device_volumes",
  "device_vulnerabilities",
  "device_wake_attempts",
  "device_wake_status",
  "device_warranty",
  // device_workloads / device_workload_runtimes (#3834): plain repoint — the
  // only unique keys are (device_id, runtime, workload_id) and (device_id,
  // runtime), which cannot collide across orgs because a device belongs to one org.
  "device_workload_runtimes",
  "device_workloads",
  "devices",
  "discovery_jobs",
  // Learned networks (#12369 W01a): grants were re-pointed to the survivor fingerprint by the learned_networks
  // resolve half, and (profile_id, gateway_id) cannot collide across orgs.
  "discovery_profile_snmp_grants",
  "discovery_profiles",
  "dns_event_aggregations",
  "dns_filter_integrations",
  "dns_policies",
  "dns_security_events",
  // Documentation (Weavestream) client mappings: plain repoint. The unique
  // keys lead with integration_id + weavestream_company_id, so a merge cannot
  // collide two mappings under one org.
  "documentation_company_mappings",
  "dr_executions",
  "dr_plan_groups",
  "dr_plans",
  // EDR provider framework W01 (#8164 / #8165) — same reasoning as the
  // backup_provider_* block above. Every composite FK onto an org_id among
  // these four ((org_id, partner_id) -> organizations, (tenant_id, org_id),
  // (endpoint_id, org_id), (detection_id, org_id), (breeze_device_id, org_id)
  // -> devices) is DEFERRABLE INITIALLY IMMEDIATE, so the merge's SET
  // CONSTRAINTS ALL DEFERRED lets parent and child org_id move in separate
  // statements. No unique key is org-scoped — (connection_id,
  // vendor_tenant_id), (connection_id, vendor_endpoint_id), the partial
  // (connection_id, breeze_device_id) and the partial live-detection identity
  // are all org-independent — so a plain repoint can never raise 23505.
  // D13 tombstones (tenant_id NULL) move with the org like any other row.
  "edr_actions",
  "edr_detections",
  "edr_endpoints",
  "edr_tenants",
  // elevation_requests / elevation_audit: see SPECIAL (PAM ownership epochs W6).
  // Endpoint live chat (#8743 W03): plain repoints under SET CONSTRAINTS ALL
  // DEFERRED; the (conversation_id, org_id) and (device_id, org_id) composite
  // FKs re-resolve at commit. The only unique keys are (conversation_id,
  // client_nonce) and the one-live-chat-per-device partial index, neither of
  // which carries org_id, so a repoint cannot collide.
  "endpoint_conversation_messages",
  "endpoint_conversations",
  // Endpoint messaging (#8742 W02): plain repoints under SET CONSTRAINTS ALL
  // DEFERRED, so the (x, org_id) composite FKs between them re-resolve at
  // commit. No org-scoped unique key: endpoint_messages is deliberately not
  // unique on (org_id, batch_id), because a cross-org send's two rows would
  // collide in the survivor.
  "endpoint_message_deliveries",
  "endpoint_message_receipts",
  "endpoint_messages",
  "escalation_policies",
  // event_delivery_receipts (durable dispatch bookkeeping, #4117, landed on
  // main 2026-08-27 — the same PR dropped event_bus_events, which used to be
  // listed here): PK (event_id, subscriber_id) carries no org, so a repoint
  // can't collide, and in-flight planned/delivering receipts keep retrying
  // against the surviving org instead of a dead shell.
  "event_delivery_receipts",
  "executive_summaries",
  "fleet_finding_devices",
  "fleet_remediation_run_targets",
  "fleet_remediation_runs",
  // flow_automation_conversions (Tool Catalog W06, #5221, 2027-01-09-100000):
  // a conversion follows its automation and flow (both repoint); partner-wide
  // rows (org_id NULL) are untouched. The DEFERRED owner-guard constraint
  // trigger checks at commit that each row's owner equals its automation's and
  // its flow's, and flow_automation_conversions_immutable_guard admits an
  // org_id → org_id restamp (partner unchanged). The only unique keys are per
  // automation (live) and per flow, so a plain repoint cannot collide.
  "flow_automation_conversions",
  // flow_versions (Tool Catalog W04, #5219, 2027-01-06-130000-flow-runs.sql):
  // publications follow their flow; partner-wide rows (org_id NULL) untouched.
  // The DEFERRED flow_versions_owner_guard_trg checks at commit that each
  // row's owner equals its parent flow's (flows moves in its own custom move
  // half), and flow_versions_immutable_guard lets the owner columns move. No
  // unique key carries org_id (flow_versions_flow_seq_uq is per flow), so a
  // plain repoint cannot collide. The resolveFlows org_merged pause keeps
  // enabled_publication_seq, which still names a row that moved with it.
  "flow_versions",
  "group_membership_log",
  "hardware_alert_retirement_outbox",
  // Breeze Assist credentials (#13240 W04): token_hash is globally unique, so a repoint cannot collide. The merge
  // advances the device ownership epoch, so a repointed credential is no longer live.
  "helper_principal_tokens",
  "huntress_agents",
  "huntress_incidents",
  "huntress_integrations",
  "huntress_org_mappings",
  "hyperv_vms",
  "incident_actions",
  "incident_evidence",
  "invoice_documents",
  "invoice_line_devices",
  "invoice_lines",
  "invoice_payments",
  "invoice_refunds",
  "invoice_stripe_payments",
  "invoices",
  // Learned networks (#12369 W01a): colliding fingerprints are already gone after the learned_networks resolve
  // half (CUSTOM_RESOLVE_EXECUTORS), so this repoint cannot hit learned_network_gateways_fingerprint_uniq.
  // learned_networks itself is moved by its custom MOVE executor (moveLearnedNetworks).
  "learned_network_devices",
  "learned_network_gateways",
  "learned_network_wan_addresses",
  "legacy_labour_pricing_archive",
  "local_vaults",
  "log_correlation_rules",
  "log_correlations",
  "log_search_queries",
  "m365_consent_sessions",
  "maintenance_windows",
  // #4622 — plain repoint, NOT repoint-dedupe: there is no org-unique key on
  // manual_assets by design (serial is deliberately non-unique), so merging two
  // orgs that each hold the same physical asset yields two rows. That is the
  // honest outcome and is resolvable by hand.
  "manual_assets",
  "metric_anomalies",
  "metric_anomaly_candidates",
  // Episodes W01 — plain repoint. The only unique key is the partial
  // (device_id, episode_key) WHERE status = 'open'; it is keyed on the device,
  // not the org, so merging two orgs can never make two rows collide.
  "metric_anomaly_episodes",
  "metric_anomaly_incidents",
  "metric_rollups",
  "metric_rollups_default",
  // #6370 — conversion ledger rows follow their org, including outputs with
  // their own denormalised org_id. Partner-owned rows have NULL org_id and
  // never match the repoint's WHERE org_id = <loser>. The output-to-conversion
  // composite FKs are deferrable; the merge defers them while both rows move.
  // No dedupe: a legacy source has one owner, and the live (source_table,
  // source_id) unique index is global, not org-scoped. Both orgs cannot have
  // live conversions of the same source; rewriting org_id changes no key.
  "monitor_conversion_outputs",
  "monitor_conversions",
  // #5289 — an org-owned monitor definition repoints with the org like any
  // other config row; its compiled alert_rules/alert_templates/automations rows
  // are already in this list and repoint alongside it.
  "monitor_definitions",
  // #5290 — device-org denormalised; a merge restamps org_id with the device.
  "monitor_device_state",
  "monitor_episodes",
  "network_baselines",
  "network_change_events",
  // #5291 W04 - results carry the DEVICE org they ran for, so they repoint
  // with the losing org like any other org_id row.
  "network_monitor_results",
  // A partner-wide network_monitors row has org_id NULL and belongs to the
  // partner, not the losing org; the repoint is `WHERE org_id = <loser>`, so
  // it never matches and the partner-wide row is correctly left alone.
  "network_monitors",
  // #13018 - repointed by their own org_id, in a separate statement from
  // their enrollment's (snmp_devices) repoint; the DEFERRABLE composite
  // (snmp_device_id, org_id) FK tolerates the gap until commit.
  "network_printer_daily_readings",
  "network_printer_supplies",
  "network_printer_supply_daily_readings",
  "network_printers",
  "network_topology",
  "notification_channels",
  "notification_routing_rules",
  "oauth_authorization_codes",
  "oauth_grants",
  "oauth_refresh_tokens",
  "onedrive_device_state",
  // Plain repoint, NOT repoint-dedupe: org_documents has no org-scoped unique
  // key (two orgs may both hold "Firewall baseline"), so after a merge the
  // survivor simply holds both libraries and there is nothing to drop. The
  // supersedes chain is intra-org and its composite FK is deferrable, so it
  // survives the re-point unchanged.
  "org_documents",
  "organization_external_links",
  "organization_key_dates",
  "pam_rules",
  "partner_api_idempotency_keys",
  "partner_enrollment_key_idempotency",
  "patch_compliance_reports",
  // Third-party patch outcomes (#14129): plain repoint. Its unique key leads with
  // reported_by_command_id (one device's command), so it cannot collide across orgs.
  "patch_jobs",
  "pax8_company_mappings",
  "pax8_contract_line_links",
  "pax8_order_lines",
  "pax8_subscription_snapshots",
  "peripheral_events",
  "peripheral_policies",
  "peripheral_policy_device_states",
  "playbook_executions",
  "plugin_instances",
  "plugins",
  // W8 (#11385, plan D12). Plain repoint, no dedupe: a run's only org-bearing
  // unique key is (org_id, source, snapshot_key), and every snapshot_key starts
  // with the org's own connection id, so the two orgs' runs cannot collide; an
  // action's (run_id, identity_id) key has no org_id. The composite (x, org_id)
  // FKs between actions, runs, identities and accounts are DEFERRABLE, covered by
  // the merge's SET CONSTRAINTS ALL DEFERRED. chain_key keeps the absorbed org's
  // id, so its held actions refuse at Apply (D8d) and observations reset (D5).
  "portal_directory_actions",
  "portal_directory_runs",
  // Plain repoint, no dedupe: both unique keys ((issuer, subject) and
  // (portal_user_id, provider)) are org-free, so a re-tenant can never collide,
  // and the composite (portal_user_id, org_id) FK is deferred by the merge.
  "portal_user_identities",
  "portal_users",
  "provision_credential_handles",
  "psa_connections",
  "quote_acceptances",
  "quote_blocks",
  "quote_images",
  "quote_lines",
  "quote_order_lines",
  "quote_orders",
  "quote_recipients",
  "quotes",
  "recovery_boot_media_artifacts",
  "recovery_key_access_events",
  "recovery_media_artifacts",
  "recovery_readiness",
  "recovery_tokens",
  "remote_sessions",
  // #4247: own org_id (XOR partner_id), pinned to the parent report by the
  // DEFERRABLE composite FK report_runs_report_org_fk. The `reports` custom
  // executor repoints reports.org_id (and re-homes runs of deduplicated
  // definitions, setting their org_id with report_id); this repoint moves the
  // remaining runs in a separate statement — legal only under the merge's
  // SET CONSTRAINTS ALL DEFERRED. Partner-owned runs (org_id NULL) are never
  // matched by `WHERE org_id = loser`. Execution fingerprints are NOT
  // regenerated: a run captured for the loser org fails decode closed under
  // the survivor, exactly as it did before this column existed.
  "report_runs",
  "report_schedule_recipients",
  // "reports" is SPECIAL (custom) — see its note there.
  // BitLocker restart event receipts (#12321): plain repoint; the (device_id,
  // org_id) composite FK re-resolves at commit under SET CONSTRAINTS ALL DEFERRED.
  "restart_bitlocker_event_receipts",
  "restore_jobs",
  "roles",
  "s1_actions",
  "s1_agents",
  "s1_integrations",
  "s1_org_mappings",
  "s1_site_mappings",
  "s1_threats",
  "saved_filters",
  "saved_queries",
  "script_categories",
  "script_execution_batches",
  // "script_executions" moved to SPECIAL (kind: 'custom') in #5022 W01 —
  // see its note there.
  "script_tags",
  "scripts",
  // #6960 W03: plain repoint. Uniques are (device_id, vendor) and
  // (org_id, vendor, vendor_endpoint_id) for vendor_only rows; vendor_endpoint_id is
  // a Breeze row id (huntress_agents.id), unique across orgs, so no collision.
  "security_agent_device_status",
  "security_policies",
  "security_posture_org_snapshots",
  "security_posture_snapshots",
  "security_scan_sweeps",
  "security_scans",
  "security_status",
  "security_threats",
  "sensitive_data_findings",
  "sensitive_data_policies",
  "sensitive_data_scans",
  "service_catalog_items",
  "service_catalogs",
  "service_deliverable_evidence",
  "service_deliverable_occurrences",
  "service_principals",
  "service_process_check_results",
  "sites",
  "sla_compliance",
  "sla_definitions",
  "snmp_devices",
  "snmp_metrics",
  "snmp_templates",
  "software_catalog",
  "software_deployments", // has its own org_id; see the note in SPECIAL for why this isn't follows-parent
  "software_inventory",
  "software_policies",
  "software_policy_audit",
  "software_remediation_requests",
  // #8959 W3a removal runs. Own org_id (shape 1); unique keys are the run id
  // and (run_id, target_device_uuid), neither org-scoped, so a plain repoint
  // cannot collide. The target's composite (run_id, org_id) FK is DEFERRABLE
  // INITIALLY IMMEDIATE, so run and target repoint in separate statements.
  "software_removal_run_targets",
  "software_removal_runs",
  "software_upload_sessions",
  "sql_instances",
  "sso_providers",
  "storage_encryption_keys",
  "support_sessions",
  "ticket_alert_links",
  // #4617. Own org_id (shape 1), plain repoint. Its only unique keys are the
  // pkey, (id, ticket_id) and the pending partial UNIQUE (ticket_id, trigger)
  // — ticket ids never collide across orgs, so no dedupe. The (ticket_id,
  // org_id) FK is DEFERRABLE INITIALLY IMMEDIATE, so SET CONSTRAINTS ALL
  // DEFERRED covers tickets and this table repointing in separate statements;
  // the decided-row immutability trigger exempts org_id.
  "ticket_approval_requests",
  // W08 #3902. Own org_id (shape 1), so plain repoint like its siblings — the
  // only unique index is the pkey on `id`, which cannot collide across orgs,
  // so no dedupe key is needed. Pending rows (comment_id NULL) repoint too:
  // the claim predicate in addTicketComment matches on the ticket's org_id.
  "ticket_attachments",
  // #5783 W01. Own org_id (shape 1), so plain repoint like its siblings — the
  // only unique index is the pkey on `id`, which cannot collide across orgs, so
  // no dedupe key is needed, and there is no history to preserve by renaming.
  // Its composite (ticket_id, org_id) FK is DEFERRABLE INITIALLY IMMEDIATE, so
  // orgMerge's `SET CONSTRAINTS ALL DEFERRED` lets tickets and this child
  // repoint in separate statements without a 23503 — unlike ticket_drafts,
  // whose non-deferrable legs forced a custom executor.
  "ticket_checklist_items",
  "ticket_email_links",
  "ticket_external_refs",
  "ticket_forms",
  // ticket_import_org_maps (#8313 W4): a source org's target org. Plain
  // repoint: its unique keys are (source_id, source_org_key) and the fallback's
  // (source_id), neither of which contains org_id, so the survivor can never
  // collide. Its composite org FK is DEFERRABLE INITIALLY IMMEDIATE.
  "ticket_import_org_maps",
  // ticket_links (#7900 W02). Own org_id (shape 1); both legs live in the
  // loser org and both tickets repoint with it, so a plain repoint keeps every
  // link intact. Its unique keys are on ticket ids (globally unique), so no
  // dedupe key. Its two composite (ticket_id, org_id) FKs are DEFERRABLE
  // INITIALLY IMMEDIATE, covered by orgMerge's SET CONSTRAINTS ALL DEFERRED.
  // Walk position among the ticket children: TICKET_CHILD_ORG_REWRITE_LOCK_ORDER.
  "ticket_links",
  "ticket_outbox",
  "ticket_parts",
  // #4524: a merge repoints tickets.org_id by direct SQL, so it changes a
  // ticket's org WITHOUT going through moveTicketOrg — which is where the
  // ai_agent_runs.ticket_id / ticket_comments.agent_run_id detach lives, and
  // there is no `UPDATE OF org_id ON tickets` trigger to back it up (the device
  // axis has breeze_cascade_device_org_id(); the ticket axis has nothing).
  // That is deliberate and safe HERE, unlike a cross-org ticket move: Phase A
  // fences the loser to status='merging' BEFORE this repoint runs, which drops
  // it out of accessibleOrgIds and every ingress gate, so no token can read a
  // loser-org run at all; and ai_agent_runs is `leave-for-erasure` above, so
  // those rows are destroyed with the loser shell in Phase C rather than
  // outliving it. Its ticket_id is also a plain single-column FK, so — unlike
  // ticket_drafts above — it can never 23503 the repoint. No custom executor
  // needed. If either premise ever changes (the loser stays readable, or
  // ai_agent_runs starts repointing), this entry needs one.
  "tickets",
  "time_entries",
  "time_series_metrics",
  "topology_change_outbox",
  "topology_collection_runs",
  "topology_collection_sources",
  "topology_config_template_versions",
  "topology_config_templates",
  "topology_device_presence",
  "topology_device_presence_days",
  "topology_diagnostic_runs",
  "topology_diagnostic_steps",
  "topology_interface_samples",
  "topology_interfaces",
  "topology_layout",
  "topology_layouts",
  "topology_manual_nodes",
  "topology_monitor_bindings",
  "topology_monitoring_policies",
  "topology_node_bindings",
  "topology_node_positions",
  "topology_nodes",
  "topology_observations",
  "topology_policy_targets",
  "topology_probe_targets",
  "topology_relationship_support",
  "topology_relationships",
  "topology_site_fingerprints",
  "topology_site_state",
  "topology_site_template_bindings",
  "topology_telemetry_arms",
  "topology_view_exclusions",
  // Children of trust_pages: ON DELETE CASCADE removes them with the loser's page in the custom executor; a plain repoint here only ever sees zero rows and keeps the registry total.
  "trust_page_documents",
  "trust_page_snapshots",
  // Trust Center W2 (#8770 W02a): same reasoning — each cascades with the loser's page
  // (access_tokens via access_requests).
  "trust_page_access_requests",
  "trust_page_access_tokens",
  "trust_page_declarations",
  "trust_page_faq_items",
  "trust_page_subprocessors",
  "tunnel_sessions",
  "unifi_clients",
  "unifi_collectors",
  "unifi_controller_sites",
  "unifi_device_telemetry",
  "unifi_devices",
  "unifi_site_mappings",
  "user_notifications",
  "user_risk_events",
  "users",
  "vault_snapshot_inventory",
  // Repoint event ownership; the stored payload stays a send-time snapshot.
  "webhook_deliveries",
  "webhooks",
  // Wisp W05a (#9911). Partner-level rows (org_id NULL) never match the
  // `WHERE org_id = <loser>` repoint. No unique key is org-scoped in a way a
  // merge can collide on: a live concern's (partner, org, subject_kind,
  // subject_id) names a subject that lives in exactly one org, the signature
  // index is (partner_id, signature), recipients are unique on
  // (concern_id, grant_id), and watches have no unique beyond the PK. A watch
  // or recipient of an org-scoped LOSER grant follows the org while the grant
  // stays behind (leave-for-erasure): the survivor is outside that grant's
  // ceiling, so the wake path skips it, and erasing the loser shell deletes
  // the grant and, by ON DELETE CASCADE, those rows.
  // Wisp check-in timers W01 (#10992). Partner-level check-ins (org_id NULL)
  // never match the repoint, and the only unique key is the PK, so a repoint
  // cannot collide. The thread and grant are partner-axis and stay put.
  "wisp_check_ins",
  "wisp_concern_recipients",
  "wisp_concerns",
  // Wisp W08a (#9914). Partner-level links (org_id NULL) never match the
  // repoint; the only unique key is (thread_id, entity_kind, entity_id), which
  // has no org_id in it, so a repoint cannot collide. The thread is
  // partner-axis and not a merge participant.
  "wisp_thread_links",
  // Wisp companion W02a (#10212). Same shape: partner-level posts (org_id
  // NULL) never match the repoint, and the only unique key is
  // (thread_id, dedupe_key), which has no org_id in it, so a repoint cannot
  // collide.
  "wisp_thread_posts",
  "wisp_watches",
  // #6263 W03a. Plain org XOR partner rule set; its AFTER UPDATE trigger
  // yara_rule_sets_propagate_owner rewrites the child yara_rules owner columns
  // (yara_rules is `derived` in SPECIAL). Built-in rows (org_id NULL) never match.
  "yara_rule_sets",
];

export function getOrgMergePolicies(): ReadonlyMap<string, OrgMergePolicy> {
  const map = new Map<string, OrgMergePolicy>(Object.entries(SPECIAL));
  for (const t of REPOINT_TABLES) {
    if (map.has(t)) {
      // SPECIAL and REPOINT_TABLES must be disjoint — a table gets exactly
      // one merge policy. Silently overwriting here (the old behavior)
      // would mask a real classification bug. The contract test's
      // disjointness assertion exercises this by calling
      // getOrgMergePolicies() and expecting it not to throw.
      throw new Error(
        `orgMergeRegistry: '${t}' is classified in both SPECIAL and REPOINT_TABLES — a table must have exactly one merge policy`,
      );
    }
    map.set(t, { kind: 'repoint' });
  }
  // Extension-owned org-cascade tables (#4165). `getOrgCascadeDeleteOrder()`
  // folds every published extension's `orgCascadeDeleteTables` into the walk,
  // so their policies have to come from the same declarations. The hook only
  // ADDS entries for extension tables: it can never reclassify a core table
  // (a collision throws), and it never supplies a default — an extension
  // cascade table without a declared policy throws inside
  // getExtensionOrgMergePolicies(), so "no policy = error" still holds for
  // core and extension tables alike.
  for (const [t, policy] of getExtensionOrgMergePolicies()) {
    if (map.has(t)) {
      throw new Error(
        `orgMergeRegistry: extension merge policy for '${t}' collides with the core registry — an extension cannot reclassify a core table`,
      );
    }
    map.set(t, fromExtensionPolicy(policy));
  }
  return map;
}

/**
 * Translate a manifest-declared policy into the engine's union. The SDK schema
 * admits only bare column names and `[a-z0-9_]` literals, so the `keyWhere`
 * built here (which the executors splice with `sql.raw`) can carry no
 * manifest-supplied SQL.
 */
function fromExtensionPolicy(policy: ExtensionOrgMergePolicy): OrgMergePolicy {
  if (policy.kind !== 'repoint-dedupe' || !policy.where) {
    return policy.kind === 'repoint-dedupe' ? { kind: 'repoint-dedupe', key: policy.key } : policy;
  }
  const literals = policy.where.in.map((v) => `'${v}'`).join(', ');
  return {
    kind: 'repoint-dedupe',
    key: policy.key,
    keyWhere: `{${policy.where.column}} IN (${literals})`,
  };
}

/**
 * Exposed for tests / introspection only (mirrors tenantCascade.ts's
 * __testOnly pattern) — lets the contract test assert SPECIAL and
 * REPOINT_TABLES are disjoint with a clear failure message instead of
 * relying solely on the constructor throw above.
 */
export const __testOnly = { SPECIAL, REPOINT_TABLES };
