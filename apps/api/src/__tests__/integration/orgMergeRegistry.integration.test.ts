import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import {
  partners, organizations, contracts, contractLines, tickets, orgTicketSettings,
  businessCalendars, businessCalendarRevisions, businessCalendarIntervals, businessCalendarHolidays,
  ticketCategories, ticketRoutingRules, ticketRoutingRuleOrgLinks,
} from '../../db/schema';
import { eq } from 'drizzle-orm';
import { executeOrgMerge } from '../../services/orgMerge';
import { createOrganization, createPartner, createUser } from './db-utils';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import { getOrgCascadeDeleteOrder } from '../../services/tenantCascade';
import { getOrgMergePolicies, __testOnly } from '../../services/orgMergeRegistry';
import { buildRepointDedupe } from '../../services/orgMergeExecutors';
import {
  CUSTOM_EXECUTORS,
  CUSTOM_RESOLVE_EXECUTORS,
  CUSTOM_WOULD_DROP_COUNTS,
} from '../../services/orgMergeCustomExecutors';

const EXTRA_REQUIRED = [
  // no org_id, but a merge must account for them (follows-parent/derived).
  // software_deployments is NOT here: it has its own org_id column and is
  // already in getOrgCascadeDeleteOrder() (see orgMergeRegistry.ts's
  // SPECIAL comment for why it's classified plain repoint, not
  // follows-parent).
  'device_commands', 'user_sso_identities', 'sso_sessions', 'psa_ticket_mappings',
  'deployment_results', 'software_versions',
  // (report_runs left this list in #4247: it has its own org_id now and is
  // in getOrgCascadeDeleteOrder(), classified as a plain repoint.)
  // Joined ASSOCIATED_SYSTEM_SCOPED_TABLES so org erasure clears items naming
  // the org's roles (role_id keeps NO ACTION). Review/role/user-keyed, so it
  // travels with its parents through a merge.
  'access_review_items',
  'partner_export_configuration_org_state', 'partner_export_device_material_state',
  'partner_export_site_material_state',
];

// --- SQL comparison helpers for the correctness tests below -----------------
//
// These compare the registry's declarative `key` / `keyWhere` strings against
// the real unique index Postgres reports via pg_indexes.indexdef. Postgres's
// deparser rewrites expressions in ways that don't change meaning but do
// change surface syntax — it adds explicit type casts (`(name)::text`),
// rewrites `col IN (a, b, c)` as `col = ANY (ARRAY[a, b, c])`, and wraps
// predicates/sub-expressions in extra parens — so both sides are normalized
// before comparing rather than compared as raw strings.

/** Finds the index of the ')' that matches the '(' at `openIdx`. */
function matchParen(s: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new Error(`unbalanced parens: ${s}`);
}

/** Splits a comma-separated list at the top level only (commas nested inside parens don't split). */
function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') depth--;
    else if (s[i] === ',' && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(s.slice(start).trim());
  return parts;
}

/** Parses a `pg_indexes.indexdef` string into its column-list text and optional WHERE-predicate text. */
function parseIndexDef(indexdef: string): { columnsText: string; whereText: string | null } {
  const usingMatch = indexdef.match(/USING \w+ \(/);
  if (!usingMatch || usingMatch.index === undefined) {
    throw new Error(`unexpected indexdef shape: ${indexdef}`);
  }
  const openIdx = usingMatch.index + usingMatch[0].length - 1;
  const closeIdx = matchParen(indexdef, openIdx);
  const columnsText = indexdef.slice(openIdx + 1, closeIdx);
  const rest = indexdef.slice(closeIdx + 1).trim();
  const whereMatch = rest.match(/^WHERE\s+(.*)$/i);
  return { columnsText, whereText: whereMatch?.[1] ?? null };
}

/** Strips the `{col}` placeholder braces the registry uses around column references inside expressions. */
function stripPlaceholders(s: string): string {
  return s.replace(/[{}]/g, '');
}

/**
 * Normalizes a SQL column/expression or predicate fragment for loose
 * comparison against pg_get_indexdef's rendering:
 *  - `col = ANY (ARRAY[a, b, c])` -> `col IN (a,b,c)` (Postgres's rewrite of `IN`)
 *  - drops explicit type casts (`::text`, `::uuid`, ...) the deparser adds
 *  - collapses a cast-artifact paren-wrap, `((x))` -> `(x)`
 *  - drops all whitespace and lowercases
 * None of these change SQL meaning, only surface syntax.
 */
function normalizeSql(raw: string): string {
  let s = raw;
  s = s.replace(/(\w+)\s*=\s*ANY\s*\(\s*ARRAY\[([^\]]*)\]\s*\)/gi, (_m, col: string, list: string) => {
    const items = splitTopLevel(list).map((x) => x.trim());
    return `${col} IN (${items.join(',')})`;
  });
  s = s.replace(/::"?[a-zA-Z_][a-zA-Z0-9_ ]*"?(\([^)]*\))?/g, '');
  s = s.replace(/\(\(([a-zA-Z_][a-zA-Z0-9_]*)\)\)/g, '($1)');
  s = s.replace(/\s+/g, '');
  return s.toLowerCase();
}

/** Repeatedly strips one fully-enclosing paren pair, e.g. `((x))` -> `x`. */
function stripOuterParens(s: string): string {
  while (s.length >= 2 && s[0] === '(' && s[s.length - 1] === ')' && matchParen(s, 0) === s.length - 1) {
    s = s.slice(1, -1);
  }
  return s;
}

/**
 * True if a normalized column token IS or REFERENCES the org-scoping column
 * — either bare `org_id`, or an expression wrapping it (e.g.
 * `COALESCE(org_id, <nil-uuid>)`, the partner-wide-first pattern used by
 * playbook_definitions). None of the registry's declared key columns ever
 * reference org_id themselves, so a plain substring check is safe.
 */
function isOrgScopingToken(normalizedToken: string): boolean {
  return normalizedToken === 'org_id' || normalizedToken.includes('org_id');
}

interface ParsedUniqueIndex {
  indexname: string;
  nonOrgColumns: Set<string>;
  whereNormalized: string | null; // null = no partial predicate
}

async function getUniqueIndexes(table: string): Promise<ParsedUniqueIndex[]> {
  const rows = (await db.execute(sql`
    SELECT indexname, indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = ${table} AND indexdef ILIKE 'CREATE UNIQUE INDEX%'
  `)) as unknown as { indexname: string; indexdef: string }[];
  return rows.map((r) => {
    const { columnsText, whereText } = parseIndexDef(r.indexdef);
    const tokens = splitTopLevel(columnsText).map(normalizeSql);
    const nonOrgColumns = new Set(tokens.filter((t) => !isOrgScopingToken(t)));
    const whereNormalized = whereText ? stripOuterParens(normalizeSql(whereText)) : null;
    return { indexname: r.indexname, nonOrgColumns, whereNormalized };
  });
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

function isSubset(small: Set<string>, big: Set<string>): boolean {
  return [...small].every((x) => big.has(x));
}

// remediation_suggestions declares a deliberately looser key
// (['source_type','source_id']) than any single real constraint: the DB
// enforces FOUR mutually-exclusive partial uniques, each adding one more
// differentiating column (script_id / script_template_id / playbook_id /
// target_type) under a different `WHERE target_type = '...'`. The registry
// documents over-dropping as safe (derived rows), so this table is checked
// as a column SUPERSET match against any one of the four, with no predicate
// comparison (there's no single predicate to compare against — each of the
// four has a different one).
const KEY_SUPERSET_EXCEPTIONS = new Set(['remediation_suggestions']);

// tenant_variables' real partial index carries `WHERE org_id IS NOT NULL`,
// which the registry's key deliberately omits: every row a merge ever
// touches for this table already has org_id set (that's how it got scoped
// to the org being merged), so the predicate is trivially satisfied and
// doesn't need to be replicated in keyWhere. Column-set matching still runs
// for this table below — only the predicate-equality check is skipped.
const PREDICATE_CHECK_EXCEPTIONS = new Set(['tenant_variables']);

/**
 * Every BEFORE UPDATE row trigger living on a table that has an `org_id`
 * column, split by whether it stops the merge's `UPDATE ... SET org_id`.
 * Bodies read on a live database; the contract test below fails on anything
 * present in neither map, so a trigger arriving from main has to be reviewed
 * rather than guessed at.
 *
 * BLOCKING = the repoint cannot happen. Either the trigger RAISEs, or it
 * silently writes the old value back — equally fatal, and quieter.
 */
const ORG_ID_BLOCKING_TRIGGERS: Readonly<Record<string, string>> = {
  'autopay_setup_attempts.autopay_setup_attempts_immutable_authority': 'Accepted setup authority includes immutable org_id; leave-for-erasure preserves it on the loser.',
  'org_autopay_consents.org_autopay_consents_immutable': 'unconditional append-only RAISE; consent authority remains with the loser for erasure',
  'offline_transition_effects.offline_effect_source_guard': 'RAISEs iff immutable source org_id changes; historical intents remain with source until erasure',
  // Conditional immutability guards: RAISE iff org_id changed.
  'action_intents.action_intents_immutable_trg': 'RAISEs iff org_id changed',
  'ai_agent_runs.ai_agent_runs_immutable_trg': 'RAISEs iff org_id changed',
  // Tool Catalog W04 (#5219, 2027-01-06-130000-flow-runs.sql): RAISEs iff
  // org_id (or another identity column) changes, and on any status change out
  // of a terminal state. flow_runs is leave-for-erasure; resolveFlows only
  // writes cancellation columns on loser runs, never org_id.
  'flow_runs.flow_runs_immutable_trg': 'RAISEs iff org_id (or any identity column) changed; leave-for-erasure, never repointed',
  // Tool Catalog W5 (#5220, 2027-01-07-140000-flow-webhooks-tools-budgets.sql).
  'flow_webhook_deliveries.flow_webhook_deliveries_owner_guard_trg': 'BEFORE INSERT only; validates the owner pair against the parent flow on insert and never fires on a merge UPDATE',
  'flow_webhook_deliveries.flow_webhook_deliveries_immutable_trg': 'BEFORE UPDATE freezing delivery facts; flow_webhook_deliveries is leave-for-erasure so a merge never updates its rows',
  'flow_usage_counters.flow_usage_counters_owner_guard_trg': 'BEFORE INSERT only; validates the owner pair against the parent flow on insert and never fires on a merge UPDATE',
  // Wisp W02 (#9908, 2027-01-04-100100): ownership columns incl. org_id are
  // immutable; wisp_grants is leave-for-erasure, never repointed.
  'wisp_grants.wisp_grants_update_guard': 'RAISEs 42501 iff an ownership column (incl. org_id) changed',
  // Grant-pinned runs/tasks: RAISE when a grant-bearing row's org_id leaves the
  // grant's partner/scope. Both tables stay with the loser (ai_agent_runs is
  // leave-for-erasure, ai_operator_tasks custom-left), so a merge never repoints them.
  'ai_agent_runs.ai_agent_runs_grant_tenant_guard': 'RAISEs 23503 when a grant-pinned run\'s org_id is outside the grant\'s tenant scope',
  'ai_operator_tasks.ai_operator_tasks_grant_tenant_guard': 'RAISEs 23503 when a grant-pinned task\'s org_id is outside the grant\'s tenant scope',
  // Unconditional append-only guards: RAISE on any UPDATE (the retention job's
  // `breeze.allow_audit_retention` GUC is the only bypass, and it is DELETE-path
  // machinery, not something a merge may set).
  'audit_logs.audit_log_block_update': 'unconditional append-only RAISE',
  'audit_log_chain.audit_log_chain_block_update': 'unconditional append-only RAISE',
  'audit_chain_anchors.audit_chain_anchor_block_update': 'unconditional append-only RAISE',
  'ml_feedback_events.ml_feedback_events_block_update': 'unconditional append-only RAISE',
  // Silent revert: `NEW.org_id := OLD.org_id` on every direct UPDATE. Scoped
  // to `WHEN (pg_trigger_depth() = 0)`, so the ON UPDATE CASCADE from
  // devices/sites still flows through — which is exactly why these two are
  // `derived` and the engine must never write them itself.
  'partner_export_device_material_state.breeze_partner_export_guard_direct_write': 'silent org_id revert at depth 0',
  'partner_export_site_material_state.breeze_partner_export_guard_direct_write': 'silent org_id revert at depth 0',
  // #6263 W03a (2026-12-30-230000): copies org_id/partner_id/is_builtin from
  // the parent yara_rule_sets row on every INSERT/UPDATE, so a direct repoint
  // is silently reverted to the parent's org. The table is `derived`: the
  // parent's AFTER UPDATE propagate trigger moves the children.
  'yara_rules.yara_rules_inherit_owner_trg': 'silent org_id revert to the parent set\'s owner; derived table, moved by yara_rule_sets_propagate_owner',
  // PAM actuations: hardened to RAISE 42501 iff org_id changed (Track E
  // §Hardening, apps/api/migrations/2026-09-25-pam-actuation-org-immutable.sql).
  // Generation-decrease and cleanup-tombstone checks are unrelated to org_id
  // and fire regardless.
  'pam_actuations.pam_actuations_transition_guard':
    'RAISEs 42501 iff org_id changed (apps/api/migrations/2026-09-25-pam-actuation-org-immutable.sql); generation/tombstone checks otherwise',
  // PAM ownership epochs W2 (#8204, 2026-12-23-120000): RAISEs 42501 iff
  // (device_id, org_id, device_epoch) changes. pam_actuations is blocks-merge,
  // so a merge never writes it.
  'pam_actuations.pam_actuations_epoch_guard':
    'RAISEs 42501 iff (device_id, org_id, device_epoch) changes; blocks-merge table, never repointed',
  // PAM actuation results: unconditional append-only RAISE (42501) on UPDATE
  // — no bypass exists for any app role.
  'pam_actuation_results.pam_actuation_results_block_mutation':
    'unconditional append-only RAISE (42501) on UPDATE — no bypass exists for any app role',
  // PAM ownership-epoch lineage (#8203, 2026-12-17-130000): unconditional
  // append-only RAISE (42501) on UPDATE. Both tables are leave-for-erasure:
  // the devices repoint appends survivor lineage via a trigger instead.
  'device_ownership_epochs.device_ownership_epochs_block_update':
    'unconditional append-only RAISE (42501) on UPDATE; leave-for-erasure',
  'device_ownership_epoch_closures.device_ownership_epoch_closures_block_update':
    'unconditional append-only RAISE (42501) on UPDATE; leave-for-erasure',
  // AI script proposals (2026-10-16-100100): RAISEs 42501 iff any content /
  // identity column changes, org_id included. Lifecycle columns (status,
  // decision_note, intent_id, …) stay writable — which is exactly what the
  // table's `custom` executor touches (fenceScriptProposals); see
  // CUSTOM_EXECUTORS_THAT_NEVER_WRITE_ORG_ID below.
  'script_proposals.script_proposals_immutable_trg':
    'RAISEs 42501 iff org_id (or any other content/identity column) changes; lifecycle columns writable',
  // Append-only review evidence: unconditional RAISE (55000) on UPDATE, same
  // retention-GUC-only bypass as the audit tables. Table is leave-for-erasure.
  'script_proposal_reviews.script_proposal_reviews_block_update':
    'unconditional append-only RAISE (55000) on UPDATE',
  // Append-only AI Operator task timeline (recipe library E2,
  // 2026-10-26-160000): unconditional RAISE (55000) on UPDATE, same
  // retention-GUC-only bypass. Table is leave-for-erasure.
  'ai_operator_task_events.ai_operator_task_events_block_update': 'unconditional append-only RAISE',
  // Recipe Library E4 (#6169): both plan-approval tables are leave-for-erasure.
  'ai_operator_plan_approval_effects.ai_operator_plan_approval_effects_no_update': 'unconditional RAISE: approved effect rows are immutable evidence',
  'ai_operator_plan_approvals.ai_operator_plan_approvals_immutable_trg': 'RAISEs on any org_id/content change (only lifecycle columns may move)',
  // Wisp autonomy ladder W03a (#12956, 2027-02-02-140000): RAISEs on any
  // change but a once-only revoke, org_id included. The table's `custom`
  // executor only revokes the survivor's rows; see
  // CUSTOM_EXECUTORS_THAT_NEVER_WRITE_ORG_ID below.
  'wisp_operation_promotions.wisp_operation_promotions_guard':
    'RAISEs on any change but a once-only revoke of the four revoke columns, org_id included',
};

/**
 * `custom` executors whose BOTH halves are proven never to write `org_id`,
 * so a blocking trigger on their table cannot abort the merge. The default
 * assumption for `custom` is "ends in buildRepoint()"; an entry here needs
 * (a) the executor pair to touch only non-org columns and (b) a live-DB
 * merge test that drives executeOrgMerge over a loser row and asserts the
 * row's org_id is unchanged afterwards.
 */
const CUSTOM_EXECUTORS_THAT_NEVER_WRITE_ORG_ID: Readonly<Record<string, string>> = {
  org_autopay_enrollments: 'Cancel and retain source authority; proven by autopayMerge.integration.test.ts.',
  org_payment_methods: 'Remove and retain source authority; proven by autopayMerge.integration.test.ts.',

  // fenceScriptProposals sets status/decision_note in the resolve phase;
  // moveScriptProposals is a documented no-op. Proven by
  // scriptProposalsLifecycle.integration.test.ts ("an org merge expires live
  // proposals in the loser and leaves terminal ones alone": org_id stays with
  // the loser for both fenced and terminal rows).
  script_proposals: 'fence (status/decision_note only) + no-op move — orgMergeCustomExecutors.ts',

  // fenceAiOperatorTasks sets state/lease/outcome_detail and detaches the
  // target device in the resolve phase; moveAiOperatorTasks is a documented
  // no-op (rows stay with the loser). Neither writes org_id, so the Wisp W02
  // ai_operator_tasks_grant_tenant_guard (UPDATE OF grant_id, org_id) never fires.
  ai_operator_tasks: 'fence (state/lease/target detach only) + no-op move — orgMergeCustomExecutors.ts',

  // revokeSurvivorWispPromotions writes only the revoke columns of the
  // SURVIVOR's rows in the resolve phase; moveWispOperationPromotions is a
  // documented no-op. Proven by wispOperationPromotions.integration.test.ts
  // ("revokes the survivor's unrevoked promotion in the merge; the loser's
  // stays with the loser": the loser row keeps its org_id and is unrevoked).
  wisp_operation_promotions: 'survivor revoke (revoke columns only) + no-op move — orgMergeCustomExecutors.ts',
};

/**
 * Append-only 'repoint' tables whose table-level UPDATE is DELIBERATELY revoked
 * from breeze_app, leaving only a column-level `UPDATE (org_id)` grant (re-granted
 * by ensureAppRole.ts step 5 after its re-revoke). The plain repoint statement
 * writes org_id alone, so that grant is all it needs. Explicit list, reason per
 * entry — never infer it from the catalog.
 */
const ORG_ID_COLUMN_UPDATE_REPOINT_TABLES: Readonly<Record<string, string>> = {
  ai_invocations: 'append-only invocation ledger (2026-11-14-100300, #7600 W02); usage history follows the merged client, everything but org_id is immutable',
  ai_usage_charge_claims: 'write-once chargeback claims (2026-11-26-100200, #7608 W10); a claim follows its merged invocation so it is never re-claimed, everything but org_id is immutable',
  contract_documents: 'signed agreements, append-only (2027-01-06-150000, #9075 W4b); column-level UPDATE (contract_id, org_id): the filing link and the merge re-point, all evidence immutable',
  automation_occurrence_claims: 'append-only cross-engine occurrence claims (2027-01-09-100000, #5221 W06); a claim follows its merged automation so the occurrence is never re-admitted, everything but org_id is immutable',
};

/** BENIGN = fires on the repoint but does not obstruct it. Reason per entry. */
const ORG_ID_BENIGN_TRIGGERS: Readonly<Record<string, string>> = {
  // #15191 (2027-03-05-160000-device-patch-compliance.sql)
  'device_patch_compliance.breeze_patch_compliance_org_changed': 'marks the row for a new evaluation (dirty_at, dirty_seq); never raises and leaves org_id as written',
  // #3792 (2027-02-10-100510-invoice-refunds-terminal-guards.sql): refunded-terminal guards.
  // Each RAISEs only on a status move off 'refunded', a payment amount/invoice change on a
  // refunded invoice, or a payment re-linked to a refunded mapping. A repoint writes org_id only.
  'invoices.invoices_refunded_terminal_guard': 'fires only on UPDATE OF status and raises only when status leaves refunded; a repoint does not write status',
  'invoice_payments.invoice_payments_not_refunded_guard': 'fires only on UPDATE OF invoice_id, amount; a repoint writes org_id only',
  'invoice_stripe_payments.invoice_stripe_payments_refunded_terminal_guard': 'raises only when a refunded mapping changes status or gains invoice_payment_id; a repoint writes neither',
  // AI-run helpdesk loop W03 (#4176, 2027-02-08-100300-ticket-link-provenance.sql):
  // reads only device_id, the device-link columns and the requester columns. It
  // RAISEs only on a device_link_source change with the device unchanged or a
  // verified requester_verification written by an UPDATE, and a repoint writes
  // neither. A merge that re-points requester_contact_id demotes a verified
  // requester to none, which fails closed and is accepted (W03 plan Task 13).
  'tickets.breeze_tickets_link_provenance': 'never blocks an org_id repoint: raises only on device-link or verified-requester writes a repoint does not make',
  // Wisp W03a (#12956, 2027-02-02-140100-ai-agent-fix-watches-wisp-proof.sql):
  // guards only the three wisp_proof_* columns and returns at once when none
  // of them changes, so an org_id write passes (the table is leave-for-erasure).
  'ai_agent_fix_watches.ai_agent_fix_watches_wisp_proof_guard': 'guards only the wisp_proof_* columns; an update that leaves them unchanged passes',
  // Portal registration W4 (#11381, 2027-01-22-233500-portal-entra-tenant-proof.sql):
  // clears the Entra tenant proof only when entra_tenant_id changes; an org_id
  // repoint (keep-survivor adoption, plan D8) keeps the proof.
  'client_ai_tenant_mappings.client_ai_tenant_mappings_clear_proof_on_repoint': 'clears the proof only when entra_tenant_id changes; an org_id repoint keeps it',
  // Portal registration W5 (#11382, 2027-01-22-233700-portal-domain-verification.sql):
  // never RAISEs; on an org_id change it clears the domain verification columns,
  // and the merge's Phase B sets breeze.org_merge=on so the merge repoint keeps them.
  'customer_email_domains.customer_email_domains_clear_verification_on_repoint': 'never blocks: clears verification on a non-merge org_id change; skipped while breeze.org_merge=on (org merge Phase B)',
  // #10521 W1 (2027-01-12-200000): RAISEs only on a partner_id change or an
  // org_id NULL↔NOT NULL flip, so the merge's org_id → org_id repoint passes.
  'device_groups.device_groups_owner_immutable': 'freezes partner_id and owner kind only; an org-owned group may repoint org_id to another non-null org_id',
  // Tool Catalog W04 (#5219, 2027-01-06-130000-flow-runs.sql): freezes a
  // publication's content (flow_id, publication_seq, definition, pins,
  // bindings, created_at, a non-NULL delegator retarget) but deliberately
  // leaves the owner columns out, so the plain flow_versions repoint passes.
  'flow_versions.flow_versions_immutable_trg': 'freezes publication content only; org_id/partner_id are excluded and may move, so an org_id repoint passes',
  // Tool Catalog W06 (#5221, 2027-01-09-100000): both guards RAISE on every
  // change except an org_id → org_id restamp (never to or from NULL, partner_id
  // unchanged) plus the conversion lifecycle columns. Where the row may move is
  // pinned by the DEFERRED owner-guard constraint triggers, which require the
  // owner pair to equal the automation's (and the flow's) at commit — so the
  // merge's repoint, made after automations/flows move, passes, and any other
  // retarget fails.
  'flow_automation_conversions.flow_automation_conversions_immutable_trg': 'admits an org_id → org_id restamp (partner unchanged); the deferred owner guard ties it to the moved automation and flow',
  'automation_occurrence_claims.automation_occurrence_claims_append_only_trg': 'append-only except an org_id → org_id restamp (partner unchanged); the deferred owner guard ties it to the moved automation',
  // Wisp W04 (#9910, 2027-01-04-110200): BEFORE INSERT OR UPDATE OF
  // wisp_grant_id, wisp_grant_revision_id only — a merge's org_id repoint does
  // not name those columns, so the trigger never fires on it.
  'ai_sessions.ai_sessions_wisp_grant_tenant_guard': 'fires only on UPDATE OF wisp_grant_id/wisp_grant_revision_id; an org_id repoint never runs it',
  // Caller verification W05 (#6354, 2026-12-30-220000): BEFORE UPDATE guard on
  // the three pinned caller-target columns only. It never reads or reverts
  // org_id, so a merge repoint of action_intents passes.
  'action_intents.action_intents_caller_target_immutable': 'freezes target_entra_tenant_id/target_entra_oid/target_connection_ref only; never reads or reverts org_id',
  // MCP B-W06 (#6160, 2027-01-04-121000): BEFORE UPDATE stamp of
  // status_changed_at = clock_timestamp() when status changes. It never reads
  // or reverts org_id, so a merge repoint of action_intents passes.
  'action_intents.action_intents_stamp_status_changed_at': 'stamps status_changed_at only when status changes; never reads or reverts org_id',
  // #12956 W01 (2027-02-02-120200): RAISEs when a terminal row's status or
  // error_code changes. It never reads or reverts org_id, so a repoint passes.
  'action_intents.action_intents_terminal_status_final': 'RAISEs only when a terminal row changes status or error_code; never reads or reverts org_id',
  // #12956 W02 (2027-02-02-130000): BEFORE INSERT OR UPDATE guard on Wisp rows' lifecycle columns
  // (write-once disposition/verdict/acknowledgement, frozen execution times on terminal rows).
  'action_intents.action_intents_wisp_lifecycle_guard': 'governs only the Wisp lifecycle columns and terminal execution times; never RAISEs on or reverts an org_id change',
  // Backup key root W01 (#8731, 2026-12-28-110000): BEFORE UPDATE OF key_layout, key_prefix.
  'backup_snapshots.backup_snapshots_key_root_immutable': 'guards key_layout/key_prefix immutability only; never reads or reverts org_id',
  'backup_snapshot_id_reservations.backup_snapshot_id_reservations_key_root_immutable': 'guards key_layout/key_prefix immutability only; never reads or reverts org_id',
  'backup_snapshot_retirements.backup_snapshot_retirements_key_root_immutable': 'guards key_layout/key_prefix immutability only; never reads or reverts org_id',
  // Trust Center W1 (2026-12-29-130100): BEFORE UPDATE immutability guard on
  // the published snapshot. It RAISEs on any column change EXCEPT is_current
  // and org_id, so a merge repoint (org_id only) passes. In practice the repoint
  // sees zero rows: mergeTrustPages deletes the loser's page first and its
  // snapshots go with it (ON DELETE CASCADE).
  'trust_page_snapshots.trust_page_snapshots_immutable_trg': 'freezes every column except is_current and org_id; an org_id-only repoint passes',
  'trust_page_declarations.trust_page_declarations_immutable_trg': 'freezes attribution and dates; allows SET NULL on FKs, one-way supersede/withdraw/reminder stamps, and org_id repoint',
  // PAM ownership epochs W1 (#8203, 2026-12-17-130000). The advance trigger
  // fires on the devices repoint and only APPENDS lineage (closes the loser
  // epoch, opens survivor epoch +1, writes retirement markers); it never
  // RAISEs and never reverts org_id. The write guard fires only when the
  // UPDATE targets ownership_epoch, and passes whenever org_id changes too.
  'devices.devices_ownership_epoch_advance': 'appends ownership lineage on an org_id change; never RAISEs or reverts org_id',
  // Topology site location W2 (#7886, 2026-12-25-140000): deletes the device's presence read-model row and
  // marks the affected orgs dirty on a site/org change; writes nothing on devices, never RAISEs.
  'devices.breeze_topology_presence_device_moved': 'deletes the device\'s topology_device_presence row (and, outside a merge, its day rows on an org change) and marks presence dirty; never RAISEs or reverts org_id',
  // Network isolation W1a (#10089, 2027-01-17-200000): returns at once while the source org is 'merging', so a
  // merge repoint passes untouched; only a plain device org move deletes resolved history or refuses (55000).
  'devices.breeze_network_isolation_device_moved': 'no-op while OLD.org_id is merging (the merge repoints the episodes with the device); outside a merge deletes resolved isolation history and refuses an unresolved episode; writes nothing on devices, never reverts org_id',
  // Learned networks W01a (#12370, 2027-01-29-100000): returns at once while the source org is 'merging'; only a
  // plain device org move deletes the device's learned_network_devices rows and clears NEW's attachment columns.
  // Log forwarding (2027-03-03-101700): the log store of the survivor gets nothing that was stored for the loser's.
  'device_event_logs.breeze_device_event_logs_org_changed': 'clears to_forward on an org_id change and returns NEW with its org_id intact',
  'devices.breeze_helper_principal_tokens_device_moved': 'deletes credentials on a device move and leaves them for the registry to repoint during a merge; returns NEW with its org_id intact',
  // Third-party patch outcomes (#14129, 2027-02-22-100300): returns at once while the source org is 'merging';
  // only a plain device org move deletes the device's device_broken_installs rows.
  'devices.breeze_patch_broken_installs_device_moved': 'no-op while OLD.org_id is merging (the merge repoints broken-install records and outcomes together); outside a merge deletes the device\'s device_broken_installs rows; writes nothing on devices, never RAISEs or reverts org_id',
  'devices.breeze_learned_networks_device_moved': 'no-op while OLD.org_id is merging (the merge folds learned_network_devices with its fingerprints); outside a merge deletes the device\'s learned_network_devices rows and nulls the network_attachment_* columns; never RAISEs or reverts org_id',
  // Topology site location W3 (#7887, 2026-12-26-190000): clears NEW.site_assignment_confirmed_at on a site/org
  // change; touches no other column, never RAISEs.
  'devices.breeze_devices_site_assignment_confirmation_reset': 'clears site_assignment_confirmed_at on a site/org change; never RAISEs or reverts org_id',
  // #8318 wave 2-1 (2027-01-23-090000): BEFORE INSERT OR UPDATE OF
  // possible_replacement_of_device_id only, so a merge's org_id repoint does
  // not name the column and never runs it.
  'devices.devices_possible_replacement_reason_sync': 'fires only on UPDATE OF possible_replacement_of_device_id and syncs the reason columns; never reads or reverts org_id',
  'devices.devices_ownership_epoch_write_guard': 'fires only on UPDATE OF ownership_epoch and refuses an epoch change WITHOUT an org change; a merge repoint never targets ownership_epoch',
  'devices.devices_install_incarnation_guard': 'fires only on UPDATE OF install_incarnation, incarnation_started_at (#8318) and refuses an incarnation that does not advance by one; a merge repoint never targets either column',
  // Customer work approval (#4617, 2026-12-20-200200): freezes a DECIDED
  // request, but org_id is in its exempt list (to_jsonb(NEW) - org_id …), so an
  // org_id-only repoint, move or merge passes on every row, pending or decided.
  'ticket_approval_requests.ticket_approval_requests_decided_immutable': 'freezes decided rows but exempts org_id by name; an org_id-only repoint always passes',
  'business_calendar_revisions.business_calendar_revisions_immutable': 'freezes a revision snapshot but exempts org_id by name (Gate B15, #8973 W4); an org_id-only repoint always passes — proven below by driving executeOrgMerge',
  'business_calendar_intervals.business_calendar_intervals_immutable': 'freezes an interval of a revision snapshot but exempts org_id by name (#8973 W4); an org_id-only repoint always passes',
  // Diagnostic access grants (2026-12-13-130000): on an org_id change, turns an
  // active grant into revoked and a pending request into expired. Never blocks
  // or reverts the org_id change itself; the merge fences these rows in its
  // resolve phase first, so the repoint finds them already dead.
  'diagnostic_access_grants.diagnostic_access_grants_fence_org_change': 'kills a live grant on org change; never reads-to-block or reverts org_id',
  // AI Suggested Fixes W2 (2026-12-07-100000): BEFORE INSERT OR UPDATE guard
  // that compares only created_by / provisioned_by and RAISEs on a change
  // outside the system scope. It never reads org_id, and org merge runs in the
  // system scope anyway, so a repoint is never obstructed.
  'ai_agents.ai_agents_provenance_guard': 'checks only created_by/provisioned_by changes (and passes everything in the system scope); an org_id repoint is exempt',
  // Topology M4-D2 (2026-11-06-220000): BEFORE UPDATE OF topology_site_id only;
  // RAISEs when the site pin changes. Merge repoints org_id (never the pin),
  // and the pin's composite FK to sites(id, org_id) is DEFERRABLE, so the
  // separate ai_sessions/sites re-points commit together.
  'ai_sessions.breeze_ai_sessions_topology_site_guard': 'fires only on UPDATE OF topology_site_id and blocks a pin change; never reads or blocks org_id',
  // AI model registry W02 (2026-11-14-100400, #7600): BEFORE UPDATE OF org_id;
  // never RAISEs. Clears the offering pair (and options) only when the new org
  // belongs to another partner. Merges are same-partner, so a merge repoint
  // leaves the binding intact.
  'ai_sessions.breeze_ai_sessions_offering_partner_guard': 'fires on UPDATE OF org_id but never blocks it; only clears the offering binding on a cross-partner org change, which a same-partner merge never makes',
  // Brokered backup writes (2026-11-08-120000 / 120100): parent-org guards that
  // check only the references (device, job, reservation, session, snapshot,
  // configuration) an INSERT sets or an UPDATE changes. An UPDATE that changes
  // org_id alone — a repoint or a device-move restamp — is never checked.
  'backup_snapshot_id_reservations.backup_snapshot_id_reservations_parent_org_guard': 'checks only changed parent references; an org_id-only repoint is exempt',
  'backup_storage_sessions.backup_storage_sessions_parent_org_guard': 'checks only changed parent references; an org_id-only repoint is exempt',
  'backup_storage_session_uploads.backup_storage_session_uploads_parent_org_guard': 'checks only changed parent references; an org_id-only repoint is exempt',
  // Storage key history (2026-11-12-100000): checks only a config_id an
  // INSERT sets or an UPDATE changes; an org_id-only repoint is never checked.
  'backup_storage_credential_history.backup_storage_credential_history_parent_org_guard': 'checks only a changed config_id; an org_id-only repoint is exempt',
  // Partner alerts feed (2026-10-30-130000): BEFORE INSERT OR UPDATE, only sets
  // NEW.partner_feed_xid := pg_current_xact_id(). Never reads or blocks org_id;
  // an org repoint restamps the row, which correctly re-delivers it in the feed.
  'alerts.breeze_alerts_partner_feed_xid': 'only stamps partner_feed_xid; never reads or reverts org_id',
  'tickets.breeze_tickets_partner_feed_xid': 'only stamps partner_feed_xid; never reads or reverts org_id',
  // #6488 (2026-10-31-100700): fires on an actual org_id/device_id change and
  // drops a complete/hydrating file_index_status to 'none', so the snapshot's
  // origin provenance is re-verified under the new org. #11736
  // (2027-01-31-120000) also resets a 'delta' snapshot to 'rows' (NULL
  // checkpoint pointer, status 'none') and deletes its backup_snapshot_files
  // rows, so it re-hydrates instead of reading a checkpoint the merge left
  // unreferenced. Never RAISEs and never reverts org_id — a merge repoint is
  // exactly the case it exists for.
  'backup_snapshots.backup_snapshots_file_index_tenancy_reset': 'only resets the file index (status, and a delta snapshot\'s format, pointer and rows) on an org/device change; never reads-to-block or reverts org_id',
  // Snapshot attestations (2026-11-08-110000): the BEFORE UPDATE guard freezes
  // the attested/binding columns and the status transition, and deliberately
  // leaves org_id out of both, so a device move or merge repoint passes.
  'backup_snapshot_attestations.backup_snapshot_attestations_guard': 'freezes attested columns and status transitions; org_id is excluded and may change',
  'backup_restore_authorizations.backup_restore_authorizations_guard': 'freezes every column except org_id (and a user SET NULL); org_id is excluded and may change',
  // Recipe library E2 (2026-10-26-160000): fires only on UPDATE OF
  // device_id/ticket_id/contact_id and only stamps detached_at/_reason/state
  // when the last pointer goes null. Never reads or writes org_id; the table is
  // leave-for-erasure anyway.
  'ai_operator_task_targets.ai_operator_task_targets_stamp_detach': 'stamps a detach when the last pointer is nulled; never touches org_id',
  // AI model registry W02 (2026-11-14-100200, #7600): BEFORE INSERT OR UPDATE
  // OF permitted_offering_ids, fallback_offering_ids, offering_partner_id.
  // Checks the offering arrays belong to offering_partner_id. A merge repoint
  // changes org_id only (same partner), so it never fires on a merge.
  'ai_model_assignments.ai_model_assignments_offering_ownership_guard': 'fires only on offering-array/offering_partner_id changes; an org_id-only repoint never fires it',
  // AI model registry W02 (2026-11-14-100300, #7600): the append-only ledger
  // guard RAISEs on every UPDATE EXCEPT an org_id-only change made in system
  // scope, away from an org fenced 'merging', to an org of the same partner —
  // which is exactly the merge's `UPDATE ai_invocations SET org_id = <survivor>
  // WHERE org_id = <loser>` (buildRepoint, run under withSystemDbAccessContext
  // after the fence). Proven by aiInvocationsAppendOnly.integration.test.ts.
  'ai_invocations.ai_invocations_block_update': 'admits exactly the system-scope, same-partner org_id-only repoint away from a merging org; blocks everything else',
  // Agreement signing W4b (#9075, 2027-01-06-150000): contract_documents is
  // append-only, with the SAME org_id predicate as ai_invocations — an org_id
  // change passes only in system scope, away from an org fenced 'merging', to
  // an org of the same partner, which is the REPOINT_TABLES statement the
  // merge runs after the fence. Proven by
  // contractDocumentsAppendOnly.integration.test.ts and the merge-shape case in
  // agreementRequestsRls.integration.test.ts.
  'contract_documents.contract_documents_block_update': 'admits the system-scope, same-partner org_id-only repoint away from a merging org (plus contract_id and FK SET NULL); freezes all evidence',
  // These detach only on DELETE or an actual site change. Org-only repoints
  // retain bindings; topology's ambient merge hooks fence and rekey them.
  'devices.breeze_topology_source_lifecycle': 'same-site org-only updates retain source snapshots; merge prepare/finalize fences authority',
  'topology_collection_runs.topology_evidence_immutable': 'permits org_id ownership updates while preserving historical content',
  'topology_observations.topology_evidence_immutable': 'permits org_id ownership and physical reference migration (relationship/subject node/interface) while preserving historical content',
  // M3 interface samples: raw readings are immutable, org_id (and updated_at)
  // are excluded from the compared set so a merge repoint passes.
  'topology_interface_samples.topology_interface_sample_immutable': 'permits org_id ownership updates while preserving raw readings',
  'topology_config_template_versions.breeze_topology_template_content_guard': 'published payload immutable but owner org may move',
  'topology_site_template_bindings.breeze_topology_template_unbind_guard': 'org-only merge preserves version fields',
  'topology_probe_targets.breeze_topology_template_unbind_guard': 'org-only merge preserves version fields',
  'topology_monitoring_policies.breeze_topology_template_unbind_guard': 'org-only merge preserves version fields',
  'topology_diagnostic_runs.breeze_topology_diagnostic_run_guard': 'guards accepted content and terminal state, permits org-only ownership transfer',
  'topology_diagnostic_runs.breeze_topology_diagnostic_run_authority_guard': 'fires only on requester_authority changes (UPDATE OF requester_authority); an org-only merge never rewrites it — the frozen requester org is re-checked live and fences the run instead (also for scheduled policy occurrences, M3-D13)',
  // M3 Task 7: validates alert_state entries on UPDATE OF alert_state only; never reads or reverts org_id.
  // M3 Task 8 (M3-D6): pins org_id of a SITE-OWNED topology alert only when the
  // source org is NOT fenced 'merging' (a device move-org re-stamp); during a
  // merge the site and the alert move together under deferred constraints.
  'alerts.breeze_alerts_topology_ownership_guard': 'reverts org_id only for topology site-owned alerts outside a merge (source org status merging passes)',
  'topology_monitoring_policies.breeze_topology_policy_alert_state_guard': 'validates alert_state shape on UPDATE OF alert_state only; org_id repoint untouched',
  'devices.breeze_topology_authority_detach': 'same-site org-only merge keeps bindings; prepare hook fences authority',
  'discovered_assets.breeze_topology_authority_detach': 'same-site org-only merge keeps bindings; collision executor detaches before deletion',
  'network_monitors.breeze_topology_monitor_site': 'only asset/site updates bind monitor scope; org-only merge uses deferred composite FKs',
  'devices.breeze_topology_inventory_lifecycle': 'same-site org-only updates retain topology bindings',
  'discovered_assets.breeze_topology_inventory_lifecycle': 'same-site org-only updates retain topology bindings',
  'topology_manual_nodes.breeze_topology_inventory_lifecycle': 'same-site org-only updates retain topology bindings',
  // Validates NEW.org_id against backup_configs(storage_config_id) and raises
  // 23503 on a mismatch. It constrains the ORDER of the walk, not the write:
  // c2c_backup_configs.storage_config_id -> backup_configs(id) is a real FK, so
  // the parents-first topological walk repoints backup_configs first and the
  // check passes. If that FK ever goes away, this moves to BLOCKING.
  'c2c_backup_configs.c2c_storage_config_org_guard':
    'cross-table org-match check; satisfied by parents-first ordering via a real FK to backup_configs',
  // Partner-export watermark freezes — they pin partner_export_updated_at, and
  // touch no other column.
  'devices.breeze_partner_export_guard_devices_watermark': 'partner-export watermark freeze',
  'sites.breeze_partner_export_guard_sites_watermark': 'partner-export watermark freeze',
  'device_hardware.breeze_partner_export_guard_hardware_watermark': 'partner-export watermark freeze',
  // Append-only evidence guards that explicitly admit an org_id-only
  // restamp after the authoritative device row has moved. All evidence
  // fields remain byte-for-byte unchanged.
  'agent_rollback_events.agent_rollback_events_block_update': 'org_id-only device-owner restamp',
  'peripheral_policy_delivery_events.peripheral_policy_delivery_events_block_update': 'org_id-only device-owner restamp',
  // Track B durable evidence: both immutability guards deliberately omit
  // org_id from their compared set so the device move / merge repoint
  // contract can restamp tenancy; every evidence field stays immutable.
  'agent_health_observations.agent_health_observations_immutable_trg': 'org_id-only device-owner restamp',
  'software_inventory_observations.software_inventory_observations_immutable_trg': 'org_id-only device-owner restamp',
  // Cross-axis field_key namespace guard (#3257 W03,
  // 2026-10-11-141000-custom-field-no-cross-axis-shadowing.sql). RAISEs P0001
  // only when the DESTINATION org's partner already owns a partner-wide row
  // with the same field_key. A merge is same-partner (orgMerge.ts:289,
  // re-validated against fresh rows inside the merge transaction at :605), so
  // the repoint never changes which partner namespace the row lives in — the
  // loser's row already had to clear this exact check to exist. Note this is a
  // REACHABILITY argument, not inertness: the trigger does fire on the repoint
  // and would abort it over a pre-existing shadow. Both halves are pinned in
  // customFieldDefinitionsMerge.integration.test.ts ('merges cleanly while the
  // partner owns partner-wide definitions' and 'an existing cross-axis shadow
  // WOULD abort the repoint'). If the same-partner precondition or the
  // migration's deploy-abort is ever weakened, this moves to BLOCKING.
  'custom_field_definitions.custom_field_definitions_no_shadow':
    'cross-axis field_key namespace check against the DESTINATION org\'s partner; a merge is same-partner, so the repoint cannot change the namespace being checked',
  // BEFORE INSERT/UPDATE coherence check (#3257 W05,
  // 2026-10-11-160000-device-custom-field-values.sql) carries an explicit merge
  // fence: it permits the org_id repoint when the value's definition is still
  // owned by an org that is actively status='merging' under the SAME partner as
  // the row's new org, so the merge's early devices repoint (which restamps this
  // table via breeze_cascade_device_org_id's generic loop while the definition
  // is still loser-owned) does not abort.
  'device_custom_field_values.device_custom_field_values_coherent':
    'merge fence: permits the repoint while the definition is still loser-owned, gated on same-partner status=\'merging\'',
  // Cancels pending/queued CIS remediation actions for the moving device
  // (2026-10-20-140000-cancel-cis-remediation-on-device-org-move.sql). It
  // carries its own merge fence: `WHERE o.status::text = 'merging'` short-
  // circuits to `RETURN NEW` before the cancellation UPDATE ever runs, so
  // during a merge (which repoints devices.org_id set-based for the loser)
  // it never touches cis_remediation_actions at all — same fence pattern as
  // custom_field_definitions_no_shadow and device_custom_field_values_
  // coherent above. Outside a merge it only ever writes
  // cis_remediation_actions, never devices.org_id itself, and always
  // `RETURN NEW` unconditionally — it neither RAISEs nor reverts the repoint.
  'devices.breeze_cancel_cis_remediation_before_device_org_move':
    'merge fence short-circuits during org merge; otherwise only cancels remediation rows and always RETURN NEW, never blocking or reverting the org_id write',
  // One-way holding-area membership (2026-11-08-170100-unassigned-pool-org-
  // guards.sql). RAISEs P0001 only when the DESTINATION
  // org is type 'unassigned_pool'. validateMergePair refuses a holding org as
  // loser AND as survivor, so a merge never repoints a device into one. Like
  // custom_field_definitions_no_shadow this is a REACHABILITY argument, pinned
  // by unassignedPoolGuards.integration.test.ts (merge validation refuses a
  // holding org read from the database). If that refusal is ever weakened,
  // this moves to BLOCKING.
  'devices.devices_unassigned_pool_move_guard':
    'raises only when the destination org is a holding org; validateMergePair refuses holding orgs on both sides, so a merge repoint never reaches it',
  // Plain updated_at bumps.
  'elevation_requests.trg_elevation_requests_updated_at': 'updated_at bump',
  'incidents.trg_incidents_updated_at': 'updated_at bump',
  'ticket_parts.trg_ticket_parts_updated_at': 'updated_at bump',
  'time_entries.trg_time_entries_updated_at': 'updated_at bump',
  // NOTE: the three `config_policy_*_tenant_integrity` triggers (org lifecycle
  // wave 2, #4074) used to be classified here as benign cross-table org-match
  // checks satisfied by the parents-first repoint walk. They no longer exist:
  // migrations 2026-08-01-b (backup) and 2026-08-01-c (onedrive) DROP them and
  // replace the tenant-integrity guarantee with reference serialization. The
  // entries are removed rather than kept "just in case" — a map entry for a
  // trigger that isn't there covers nothing. If a future migration reinstates
  // any of them, the unreviewed-trigger check below fails and forces a fresh
  // classification, which is the direction this contract is meant to run in.
};

/**
 * BLOCKING in isolation, but unreachable during a merge: a `blocks-merge`
 * policy refuses the merge before the guarded write can run. The discharge
 * assertion keeps this honest — weaken the named policy and this
 * classification reds with it.
 */
const ORG_ID_CONDITIONALLY_BLOCKING_TRIGGERS: Readonly<
  Record<string, { dischargedBy: string; requiredPolicyKind: 'blocks-merge' | 'epoch-frozen'; note: string }>
> = {
  // PAM ownership epochs W6 (#8208): discharged by the epoch-frozen pre-walk,
  // which refuses with the SAME predicate the trigger applies — any row with
  // transfer off; a not-closed actuation with transfer on (the merge arms the
  // transfer GUCs only when it is on). A merge that passes the pre-walk can
  // therefore only meet this trigger on a race, which surfaces as the typed
  // OrgMergeBlockedError (typedPamMergeRefusal).
  'devices.devices_pam_history_move_guard': {
    dischargedBy: 'pam_actuations',
    requiredPolicyKind: 'epoch-frozen',
    note: 'RAISEs 23514 on a devices.org_id change while the device has a pam_actuations row (transfer off) or a not-closed one (transfer on); the epoch-frozen pre-walk refuses such a loser with the same predicate before the devices repoint',
  },
  // PAM ownership epochs W2 (#8204). Two branches on an org_id change:
  //  - the request has a pam_actuations row: RAISE 42501 (evidence is frozen
  //    to its epoch). Nothing in a merge writes such a row since W6 (#8208):
  //    elevation_requests is `custom` (resolve-phase OD4 expiry only) and the
  //    devices restamp trigger moves un-actuated requests only.
  //  - no actuation: the row is re-anchored to its device's current epoch,
  //    which requires the device to already be in the new org (else 23514).
  //    The walk guarantees it even though elevation_requests sorts BEFORE
  //    devices: the `sites` repoint (near the head of the walk) moves every
  //    loser device through devices_site_org_fk ON UPDATE CASCADE (site_id is
  //    NOT NULL, and PostgreSQL never defers a referential action), and that
  //    devices UPDATE fires breeze_cascade_device_org_id, which restamps the
  //    device's requests in the same statement. Pinned end to end by
  //    orgMerge.integration.test.ts ('an un-actuated elevation request
  //    follows its device into the survivor epoch').
  'elevation_requests.elevation_requests_epoch_guard': {
    dischargedBy: 'pam_actuations',
    requiredPolicyKind: 'epoch-frozen',
    note: 'RAISEs 42501 on an org_id change of an actuated request — no merge writes one (elevation_requests is custom: resolve-only OD4 expiry); an un-actuated request is re-anchored to its device epoch when devices_restamp_unactuated_elevation_requests carries it with its device (cause org_merge)',
  },
};

/**
 * Extracts the table name from a `table.trigger` map key (the format all
 * three trigger-classification maps above are keyed in). A plain
 * `key.split('.')[0]` types as `string | undefined` under this repo's
 * `noUncheckedIndexedAccess`, even though every key here is guaranteed to
 * contain a dot — this stays type-sound without asserting past the
 * compiler, and throws loudly (rather than silently matching nothing) if
 * that guarantee is ever violated.
 */
function tableOf(key: string): string {
  const dot = key.indexOf('.');
  if (dot === -1) throw new Error(`trigger-classification map key missing '.' separator: ${key}`);
  return key.slice(0, dot);
}

describe('Org merge policy registry contract', () => {
  const policies = getOrgMergePolicies();
  const required = new Set([...getOrgCascadeDeleteOrder(), ...EXTRA_REQUIRED]);

  it('every required table has exactly one policy', () => {
    const missing = [...required].filter(t => !policies.has(t));
    expect(missing).toEqual([]);
  });

  it('no policy names an unrequired table', () => {
    const extra = [...policies.keys()].filter(t => !required.has(t));
    expect(extra).toEqual([]);
  });

  it('organizations is loser-shell; the five append-only tables are leave-for-erasure', () => {
    expect(policies.get('organizations')).toEqual({ kind: 'loser-shell' });
    // agent_rollback_events joined this list in the #4371 fixup, and
    // peripheral_policy_delivery_events in the #4806 fixup: breeze_app has
    // no UPDATE on either (same privilege topology as ml_feedback_events),
    // so neither can ever be a live 'repoint' target — see the SPECIAL
    // entry's note in orgMergeRegistry.ts for the full history.
    for (const t of ['audit_logs', 'audit_log_chain', 'audit_chain_anchors', 'ml_feedback_events', 'agent_rollback_events', 'peripheral_policy_delivery_events']) {
      expect(policies.get(t)?.kind, t).toBe('leave-for-erasure');
    }
  });

  it('repoints Track D device-control state and evidence with the device owner', () => {
    // agent_rollback_events (#4371 fixup) and peripheral_policy_delivery_
    // events (#4806 fixup) are deliberately NOT in this list: breeze_app has
    // UPDATE revoked on both, so neither can be repointed by the merge —
    // they're asserted 'leave-for-erasure' above instead.
    // agent_rollback_directives keeps its own separate 'repoint' policy;
    // its evidence table just doesn't follow along anymore.
    for (const table of [
      'agent_rollback_directives',
      'peripheral_policy_device_states',
    ]) {
      expect(policies.get(table), table).toEqual({ kind: 'repoint' });
    }
  });

  it('SPECIAL and REPOINT_TABLES are disjoint (no table classified twice)', () => {
    // getOrgMergePolicies() itself throws on a collision (see
    // orgMergeRegistry.ts), so this would already fail loudly at the
    // `getOrgMergePolicies()` call above — this assertion exists to give a
    // precise, named failure (which tables collided) instead of a bare
    // thrown error.
    const specialKeys = Object.keys(__testOnly.SPECIAL);
    const overlap = specialKeys.filter((t) => __testOnly.REPOINT_TABLES.includes(t));
    expect(overlap).toEqual([]);
  });

  it('every repoint-dedupe key column exists on its table', async () => {
    for (const [table, policy] of policies) {
      if (policy.kind !== 'repoint-dedupe') continue;
      for (const col of policy.key) {
        if (col.includes('(')) continue; // expression keys (e.g. lower(name)) checked below
        const r = await db.execute(sql`
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${col}`);
        expect((r as unknown as unknown[]).length, `${table}.${col}`).toBe(1);
      }
    }
  });

  // Must match DROP_LOSER_OVERRIDE_SETTINGS_TABLES in services/orgMerge.ts.
  const DUAL_AXIS_SETTINGS_TABLES = new Set(['billing_payment_settings', 'ticket_approval_settings', 'portal_access_policies']);
  it('every keep-survivor table has a UNIQUE constraint on exactly (org_id)', async () => {
    for (const [table, policy] of policies) {
      if (policy.kind !== 'keep-survivor') continue;
      const indexes = await getUniqueIndexes(table);
      // Dual-axis settings have one row per non-null org, plus partner-owned rows.
      // Their merge executor deletes source settings and never repoints them.
      const expectedWhere = DUAL_AXIS_SETTINGS_TABLES.has(table) ? normalizeSql('org_id IS NOT NULL') : null;
      const match = indexes.find((ix) => ix.whereNormalized === expectedWhere && ix.nonOrgColumns.size === 0);
      expect(
        match,
        `${table}: expected a UNIQUE index on exactly (org_id) with predicate ${expectedWhere ?? 'none'}; found unique indexes: ${JSON.stringify(indexes.map((i) => i.indexname))}`,
      ).toBeDefined();
    }
  });

  /**
   * Executor coverage for the `custom` kind, in the fast-failing direction.
   *
   * `runPolicy` already throws at RUNTIME for a `custom` table with no
   * executor — but only when the walk reaches that table, mid-merge, with the
   * loser org already fenced and drained. Catching it here instead is the
   * difference between a red test and a production merge that dies halfway.
   */
  it('every custom table has a move executor, and every resolve half has a move half', () => {
    const customTables = [...policies].filter(([, p]) => p.kind === 'custom').map(([t]) => t);
    expect(customTables.length).toBeGreaterThan(0);

    const missingExecutor = customTables.filter((t) => !CUSTOM_EXECUTORS[t]);
    expect(missingExecutor, 'custom tables with no entry in CUSTOM_EXECUTORS').toEqual([]);

    // A resolve half without a move half would resolve the collisions and then
    // leave every surviving row stranded under the dead loser org.
    const orphanResolvers = Object.keys(CUSTOM_RESOLVE_EXECUTORS)
      .filter((t) => !CUSTOM_EXECUTORS[t] || policies.get(t)?.kind !== 'custom');
    expect(orphanResolvers, 'CUSTOM_RESOLVE_EXECUTORS keys that are not custom tables with a move half').toEqual([]);

    // And nothing may claim a would-drop mirror it cannot back with a policy.
    const orphanCounters = Object.keys(CUSTOM_WOULD_DROP_COUNTS)
      .filter((t) => policies.get(t)?.kind !== 'custom');
    expect(orphanCounters, 'CUSTOM_WOULD_DROP_COUNTS keys that are not custom tables').toEqual([]);
  });

  /**
   * THE guard this whole fix wave exists to make permanent.
   *
   * `repoint-dedupe` and `keep-survivor` both resolve a collision by DELETEing
   * the loser's row. That is only safe when nothing REFERENCES that row with an
   * FK Postgres will refuse to break. `ON DELETE CASCADE` and `SET NULL` are
   * fine (the reference resolves itself); `NO ACTION` and `RESTRICT` are not —
   * they raise 23503 and abort the entire merge transaction, after the fence,
   * the drain and however much of the walk had already run.
   *
   * Deferrability does NOT rescue a NO ACTION here, which is the trap: Phase B
   * runs `SET CONSTRAINTS ALL DEFERRED`, so it is tempting to assume the check
   * is postponed harmlessly. It is postponed to COMMIT, where the child row is
   * still pointing at a row that no longer exists — same 23503, later. So this
   * asserts on the delete ACTION alone and ignores deferrability entirely.
   *
   * Five tables failed this when it was first written (discovered_assets,
   * plugin_installations, playbook_definitions, incidents, pam_signer_groups);
   * all five are now `custom` and re-home or neutralize instead. A sixth
   * arriving as a plain `repoint-dedupe` is a latent merge-aborting bug that no
   * amount of code review has ever caught, so it fails here instead.
   */
  it('no repoint-dedupe / keep-survivor table has an inbound FK that would block its DELETE', async () => {
    const deleters = [...policies]
      .filter(([, p]) => p.kind === 'repoint-dedupe' || p.kind === 'keep-survivor')
      .map(([t]) => t);
    expect(deleters.length).toBeGreaterThan(20);

    const rows = (await db.execute(sql`
      SELECT parent.relname AS parent_table,
             child.relname  AS child_table,
             c.conname      AS constraint_name,
             CASE c.confdeltype WHEN 'a' THEN 'NO ACTION' ELSE 'RESTRICT' END AS on_delete
        FROM pg_constraint c
        JOIN pg_class parent ON parent.oid = c.confrelid
        JOIN pg_class child  ON child.oid  = c.conrelid
       WHERE c.contype = 'f'
         AND c.confdeltype IN ('a', 'r')
         AND parent.relname = ANY(${sql.raw(`ARRAY[${deleters.map((t) => `'${t}'`).join(',')}]::text[]`)})
       ORDER BY 1, 2, 3`)) as unknown as Array<{
      parent_table: string;
      child_table: string;
      constraint_name: string;
      on_delete: string;
    }>;

    expect(
      rows.map((r) => `${r.parent_table} <- ${r.child_table}.${r.constraint_name} (${r.on_delete})`),
      'these tables\' dedupe DELETE will raise 23503 and abort the whole merge — reclassify them `custom` and re-home the children first (see orgMergeCustomExecutors.ts rehomeChildrenThenDelete)',
    ).toEqual([]);
  });

  /**
   * The sibling of the FK guard above, for the other way a policy can be
   * physically impossible rather than merely wrong.
   *
   * `repoint`, `repoint-dedupe`, `keep-survivor` and every `custom` executor
   * finish by UPDATEing `org_id`. A BEFORE UPDATE row trigger that RAISEs when
   * `org_id` changes makes that statement unrunnable — and unlike a constraint,
   * a trigger has no deferral and no bypass the merge can reach:
   * `ALTER TABLE ... DISABLE TRIGGER` needs table ownership and
   * `session_replication_role = 'replica'` needs superuser, while the merge
   * runs as the unprivileged `breeze_app`. The only correct classification for
   * such a table is one that never writes `org_id` at all.
   *
   * Two tables failed this when it was written. `ai_agent_runs` arrived
   * unclassified with main's AI-agents work. `action_intents` was worse: it had
   * been `repoint-dedupe` since Wave 2, keyed on a correctly-read unique index,
   * while `action_intents_block_content_update()` had listed `org_id` in its
   * immutable set since 2026-07-18 — so any merge of an org holding a single
   * action intent would have died with `action_intents content is immutable`
   * after the fence and the drain. The gauntlet missed it for the usual reason
   * a gauntlet misses things: its fixture creates no rows in that table.
   *
   * Detection is deliberately narrow — a NEW-vs-OLD `org_id` comparison in a
   * function that RAISEs. That is the shape all three known immutability guards
   * use, and it excludes validators that merely read `NEW.org_id` to check it
   * against a parent row (`c2c_backup_configs`' storage-config org-match
   * guard), which constrain the ORDER of the walk rather than forbidding the
   * write.
   */
  it('no org_id-mutating policy sits on a table whose org_id a trigger blocks', async () => {
    // Kinds that never issue an `UPDATE ... SET org_id`. Everything else does,
    // `custom` included — every custom executor ends in buildRepoint().
    const NON_MUTATING = new Set(['leave-for-erasure', 'derived', 'follows-parent', 'loser-shell', 'blocks-merge', 'epoch-frozen']);

    const rows = (await db.execute(sql`
      SELECT c.relname AS table_name, t.tgname AS trigger_name
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       WHERE NOT t.tgisinternal
         -- A row trigger declared on a partitioned table is cloned onto every
         -- partition (tgparentid <> 0). The clone runs the parent's function,
         -- so it is classified once, under the parent; runtime-created leaves
         -- (daily interface-sample partitions) would otherwise make this list
         -- change every day, like conparentid in orgCascadeFkOnDelete.
         AND t.tgparentid = 0
         AND (t.tgtype & 2)  <> 0   -- BEFORE
         AND (t.tgtype & 16) <> 0   -- UPDATE
         AND (t.tgtype & 1)  <> 0   -- FOR EACH ROW
         AND EXISTS (
           SELECT 1 FROM pg_attribute a
            WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
         )
       ORDER BY 1, 2`)) as unknown as Array<{ table_name: string; trigger_name: string }>;

    // Vacuity guard: the enumeration must actually find things. A bitmask slip
    // or a schema filter typo would otherwise make every assertion below pass
    // over an empty list.
    expect(rows.length).toBeGreaterThanOrEqual(10);

    // Anything discovered but unreviewed fails here FIRST, so a new BEFORE
    // UPDATE trigger arriving from main forces a decision instead of silently
    // landing in whichever bucket a heuristic guessed.
    const unreviewed = rows
      .filter((r) => {
        const key = `${r.table_name}.${r.trigger_name}`;
        return (
          !(key in ORG_ID_BLOCKING_TRIGGERS) &&
          !(key in ORG_ID_BENIGN_TRIGGERS) &&
          !(key in ORG_ID_CONDITIONALLY_BLOCKING_TRIGGERS)
        );
      })
      .map((r) => `${r.table_name}.${r.trigger_name}`);
    expect(
      unreviewed,
      'new BEFORE UPDATE row trigger(s) on an org_id table — read each body and add it to ORG_ID_BLOCKING_TRIGGERS (it RAISEs on, or silently reverts, an org_id change), ORG_ID_BENIGN_TRIGGERS (with the reason it does not stop a repoint), or ORG_ID_CONDITIONALLY_BLOCKING_TRIGGERS (blocking in isolation, but discharged by a live blocks-merge or epoch-frozen policy)',
    ).toEqual([]);

    // A map entry whose trigger no longer exists is WARNED about, not failed.
    // The contract only runs one way: an unclassified LIVE trigger is a real
    // hazard (the merge would abort mid-walk), while a leftover entry is
    // merely untidy — it classifies nothing and blocks nothing.
    //
    // Failing on it made this suite environment-dependent, which is strictly
    // worse than untidy: whether migrations 2026-08-01-b/c (which DROP the
    // three config_policy_*_tenant_integrity triggers) have been applied to
    // the database under test decided the trigger inventory, so the same
    // commit passed or failed depending on the age of the local volume. A
    // contract test that reds on migration drift teaches people to distrust
    // it. Stale entries surface as a console.warn for the next reader to
    // prune; only a trigger nobody has classified stops the build.
    const live = new Set(rows.map((r) => `${r.table_name}.${r.trigger_name}`));
    const stale = [
      ...Object.keys(ORG_ID_BLOCKING_TRIGGERS),
      ...Object.keys(ORG_ID_BENIGN_TRIGGERS),
      ...Object.keys(ORG_ID_CONDITIONALLY_BLOCKING_TRIGGERS),
    ].filter((k) => !live.has(k));
    if (stale.length > 0) {
      console.warn(
        `[orgMergeRegistry] trigger classification entries with no live BEFORE UPDATE row trigger (safe to prune): ${stale.join(', ')}`,
      );
    }

    // discharged: see ORG_ID_CONDITIONALLY_BLOCKING_TRIGGERS — a
    // conditionally-blocking table's trigger is deliberately absent from
    // ORG_ID_BLOCKING_TRIGGERS above (it lives only in the third map), so it
    // never reaches this check. Its safety is asserted separately, by the
    // discharge test below.
    const blockingTables = [...new Set(Object.keys(ORG_ID_BLOCKING_TRIGGERS).map(tableOf))];
    const violations = blockingTables
      .filter((table) => {
        const kind = policies.get(table)?.kind;
        if (kind === 'custom' && table in CUSTOM_EXECUTORS_THAT_NEVER_WRITE_ORG_ID) return false;
        return kind !== undefined && !NON_MUTATING.has(kind);
      })
      .map((table) => {
        const entry = Object.entries(ORG_ID_BLOCKING_TRIGGERS).find(([key]) => key.startsWith(`${table}.`))!;
        return `${table} (${policies.get(table)?.kind}) blocked by ${entry[0]} (${entry[1]})`;
      });

    expect(
      violations,
      'these tables are classified with a policy that UPDATEs org_id, but a BEFORE UPDATE trigger stops an org_id change — the merge would abort (or silently no-op) mid-walk. Reclassify them `leave-for-erasure`: there is no bypass available to breeze_app',
    ).toEqual([]);
  });

  /**
   * The third way a policy can be physically impossible (#13217).
   *
   * A row the merge leaves with the loser (`leave-for-erasure`,
   * `epoch-frozen`) keeps its `org_id`. If it also holds a composite
   * `(x_id, org_id) -> parent(id, org_id)` FK, and the merge moves that parent
   * to the survivor, the pair can never match again. Deferral only moves the
   * 23503 to COMMIT. Something has to clear or restamp the pointer first.
   *
   * `action_intents_scope_ticket_org_fk` was this shape: intents stay, tickets
   * repoint, and any merge of an org with a single ticket-scoped intent
   * aborted. The two guards above look at one table at a time, so neither
   * could see it.
   *
   * Parents that are `devices` are exempt. `breeze_cascade_device_org_id()`
   * restamps every `(device_id, org_id)` child with its device, whatever the
   * child's registry policy says.
   *
   * `custom` parents count as moving unless they are listed in
   * CUSTOM_PARENT_STAYS: an executor that leaves the loser's rows where they
   * are cannot strand a child that also stays.
   *
   * A new FK of this shape fails here until it names what discharges it.
   */
  it('every composite org FK from a stay-behind row into a moving parent is discharged', async () => {
    const STAYS = new Set(['leave-for-erasure', 'epoch-frozen']);
    const MOVES = new Set(['repoint', 'repoint-dedupe', 'keep-survivor', 'custom']);
    const CUSTOM_PARENT_STAYS: Record<string, string> = {
      ai_operator_tasks: 'fenced, then left with the loser (moveAiOperatorTasks is a no-op)',
      script_proposals: 'fenced, then left with the loser (moveScriptProposals is a no-op)',
      org_autopay_enrollments: 'cancelled and kept on the loser (autopay/merge.ts)',
      org_payment_methods: 'removed and kept on the loser (autopay/merge.ts)',
      elevation_requests: 'actuated rows stay at their epoch (moveElevationRequests is a no-op); un-actuated rows follow their device, and no stay-behind child points at those',
    };
    const DISCHARGED: Record<string, string> = {
      'action_intents.action_intents_scope_ticket_org_fk':
        'detachLoserTicketScopedIntents (orgMergeIntentScope.ts) clears scope_ticket_id before the walk (#13217)',
      'agent_rollback_events.agent_rollback_events_rollback_identity_fk':
        'the key includes device_id: breeze_cascade_device_org_id() restamps the event with its device and agent_rollback_directives is a plain repoint, so both sides land on the survivor (checked with a real merge while fixing #13217)',
      'ai_operator_task_targets.ai_operator_task_targets_contact_org_fk':
        'fenceAiOperatorTasks nulls contact_id in the resolve phase, before contacts moves',
      'ai_operator_task_target_accounts.ai_operator_task_target_accounts_m365_conn_org_fk':
        'fenceAiOperatorTasks nulls m365_connection_id in the resolve phase',
      'ai_operator_task_target_accounts.ai_operator_task_target_accounts_google_conn_org_fk':
        'fenceAiOperatorTasks nulls google_connection_id in the resolve phase',
    };

    const rows = (await db.execute(sql`
      SELECT child.relname AS child_table, parent.relname AS parent_table, c.conname AS constraint_name
        FROM pg_constraint c
        JOIN pg_class child  ON child.oid  = c.conrelid
        JOIN pg_class parent ON parent.oid = c.confrelid
       WHERE c.contype = 'f'
         AND c.conrelid <> c.confrelid
         AND EXISTS (SELECT 1 FROM unnest(c.conkey) k
                       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
                      WHERE a.attname = 'org_id')
         AND EXISTS (SELECT 1 FROM unnest(c.confkey) k
                       JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k
                      WHERE a.attname = 'org_id')
       ORDER BY 1, 3`)) as unknown as Array<{ child_table: string; parent_table: string; constraint_name: string }>;

    const shaped = rows
      .filter((r) => r.parent_table !== 'devices')
      .filter((r) => !(r.parent_table in CUSTOM_PARENT_STAYS))
      .filter((r) => STAYS.has(policies.get(r.child_table)?.kind ?? '')
        && MOVES.has(policies.get(r.parent_table)?.kind ?? ''))
      .map((r) => `${r.child_table}.${r.constraint_name}`);

    // The query must actually reach the known cases, or an empty result proves nothing.
    expect(shaped).toContain('action_intents.action_intents_scope_ticket_org_fk');
    expect(
      shaped.filter((k) => !(k in DISCHARGED)),
      'these FKs tie a row the merge leaves with the loser to a parent the merge moves. The merge will abort with 23503 at COMMIT unless something clears or restamps the pointer before the walk. Add that step, then list it here',
    ).toEqual([]);
    expect(
      Object.keys(DISCHARGED).filter((k) => !shaped.includes(k)),
      'stale DISCHARGED entries: the FK or the classification changed — remove or update them',
    ).toEqual([]);
    expect(
      Object.keys(CUSTOM_PARENT_STAYS).filter((t) => policies.get(t)?.kind !== 'custom'),
      'CUSTOM_PARENT_STAYS names a table that is no longer `custom` — recheck where its loser rows go',
    ).toEqual([]);
  });

  /**
   * A `repoint`/`repoint-dedupe` policy issues a direct
   * `UPDATE <table> SET org_id = survivor WHERE org_id = loser` as
   * `breeze_app` (buildRepoint / buildRepointDedupe, orgMergeExecutors.ts).
   * If `breeze_app` doesn't hold UPDATE on that table, the statement raises
   * 42501 the instant it runs — even against zero matching rows — aborting
   * the merge after the loser org has already been fenced off. Nothing else
   * in this suite catches that: this file connects as the schema owner (not
   * `breeze_app`), and the repoint-dedupe smoke test below runs inside a
   * rolled-back transaction against throwaway, non-existent org ids, so a
   * REVOKEd UPDATE never actually fires there either — it would only raise
   * against a table the loser org actually owns rows in, in a real merge.
   *
   * `agent_health_observations` and `software_inventory_observations` both
   * had `UPDATE, TRUNCATE` REVOKEd from `breeze_app` in their own append-
   * only-evidence migrations (2026-09-28-100000, 2026-09-28-100002) while
   * their org_id still moves — via the
   * `(device_id, org_id) -> devices(id, org_id) ON UPDATE CASCADE` FK. That
   * is the exact mechanism `partner_export_device_material_state` uses,
   * which is why THAT table is `derived` rather than `repoint`. This
   * assertion is what would have caught the same misclassification here
   * before commit.
   */
  it('every repoint / repoint-dedupe table grants breeze_app UPDATE', async () => {
    const mutating = [...policies]
      .filter(([, p]) => p.kind === 'repoint' || p.kind === 'repoint-dedupe')
      .map(([table]) => table);
    expect(mutating.length).toBeGreaterThan(0);

    const revoked: string[] = [];
    for (const table of mutating) {
      const columnGrantOnly = table in ORG_ID_COLUMN_UPDATE_REPOINT_TABLES;
      const [row] = (await db.execute(sql`
        SELECT has_table_privilege('breeze_app', ${table}, 'UPDATE') AS can_update,
               has_column_privilege('breeze_app', ${table}, 'org_id', 'UPDATE') AS can_update_org_id
      `)) as unknown as Array<{ can_update: boolean; can_update_org_id: boolean }>;
      if (columnGrantOnly) {
        // A plain repoint is the single statement `UPDATE <t> SET org_id = …
        // WHERE org_id = …` (orgMergeExecutors.buildRepoint), so a column-level
        // UPDATE (org_id) grant is sufficient. repoint-dedupe also DELETEs, so
        // the exemption is only valid for 'repoint'; and table-level UPDATE must
        // really be revoked, or the entry is stale and should be removed.
        expect(policies.get(table)?.kind, `${table} is column-grant-only, so it must be a plain 'repoint'`).toBe('repoint');
        expect(row?.can_update, `${table} is listed as column-grant-only but breeze_app holds table-level UPDATE`).toBe(false);
        if (!row?.can_update_org_id) revoked.push(table);
        continue;
      }
      if (!row?.can_update) revoked.push(table);
    }

    expect(
      revoked,
      `these tables are classified 'repoint'/'repoint-dedupe' (a direct UPDATE ... SET org_id as breeze_app) but breeze_app has UPDATE revoked on them — the statement raises 42501 mid-merge, after the loser org is already fenced. Reclassify 'derived' if org_id instead moves via an ON UPDATE CASCADE FK from a repointed parent (see partner_export_device_material_state), or 'leave-for-erasure' if it never moves at all (an append-only 'repoint' table that keeps a column-level UPDATE (org_id) grant belongs in ORG_ID_COLUMN_UPDATE_REPOINT_TABLES): ${revoked.join(', ')}`,
    ).toEqual([]);
  });

  it('every conditionally-blocking trigger is discharged by a live refusing (blocks-merge / epoch-frozen) policy', () => {
    for (const [key, cfg] of Object.entries(ORG_ID_CONDITIONALLY_BLOCKING_TRIGGERS)) {
      expect(policies.get(cfg.dischargedBy)?.kind, `${key} dischargedBy ${cfg.dischargedBy}`).toBe(cfg.requiredPolicyKind);
    }
  });

  it('every repoint-dedupe key matches a real unique index (columns and partial predicate)', async () => {
    for (const [table, policy] of policies) {
      if (policy.kind !== 'repoint-dedupe') continue;
      const declaredKey = new Set(policy.key.map((k) => normalizeSql(stripPlaceholders(k))));
      const declaredWhere = policy.keyWhere ? stripOuterParens(normalizeSql(stripPlaceholders(policy.keyWhere))) : null;
      const indexes = await getUniqueIndexes(table);

      if (KEY_SUPERSET_EXCEPTIONS.has(table)) {
        const match = indexes.find((ix) => isSubset(declaredKey, ix.nonOrgColumns));
        expect(
          match,
          `${table}: expected a unique index whose columns are a SUPERSET of org_id + ${JSON.stringify([...declaredKey])}; found ${JSON.stringify(indexes.map((i) => i.indexname))}`,
        ).toBeDefined();
        continue;
      }

      const columnMatch = indexes.find((ix) => setsEqual(ix.nonOrgColumns, declaredKey));
      expect(
        columnMatch,
        `${table}: expected a unique index on org_id + ${JSON.stringify([...declaredKey])}; found unique indexes: ${JSON.stringify(indexes.map((i) => i.indexname))}`,
      ).toBeDefined();

      if (columnMatch && !PREDICATE_CHECK_EXCEPTIONS.has(table)) {
        expect(columnMatch.whereNormalized, `${table}: keyWhere doesn't match the real partial predicate on ${columnMatch.indexname}`).toBe(declaredWhere);
      }
    }
  });
});

// --- Task 2 smoke test: every repoint-dedupe builder executes against real
// Postgres -----------------------------------------------------------------
//
// The compiled-SQL unit tests (orgMergeExecutors.test.ts) pin the exact text
// PgDialect().sqlToQuery() emits, but "compiles to the right string" isn't
// the same as "runs" — a syntactically-plausible string can still be invalid
// SQL (wrong parenthesization, an identifier Postgres rejects, etc.). This
// executes the DELETE+UPDATE pair every real `repoint-dedupe` registry entry
// builds, against two throwaway (non-existent) org ids, inside a transaction
// that's always rolled back — no seeded rows are needed because with no rows
// matching either loser id, both statements affect zero rows; the point is
// only to prove each statement is syntactically valid against the table's
// real schema and exercises every real key/keyWhere literal, including the
// expression-key forms (`lower({name})`, the tunnel_allowlists COALESCE key)
// and the keyWhere forms. Real Postgres is the arbiter
// here, matching the "compiled-SQL asserts have been wrong before" caveat in
// the task brief.
describe('Org merge repoint-dedupe executors run against real Postgres', () => {
  it('every repoint-dedupe policy statement executes cleanly (rolled back, no rows persist)', async () => {
    const policies = getOrgMergePolicies();
    const dedupeEntries = [...policies].filter(([, policy]) => policy.kind === 'repoint-dedupe');
    // Sanity: fail loudly if the registry somehow has zero repoint-dedupe
    // entries (a silent no-op smoke test proves nothing) rather than just
    // passing trivially.
    expect(dedupeEntries.length).toBeGreaterThan(0);

    const loserId = randomUUID();
    const survivorId = randomUUID();

    await expect(
      withSystemDbAccessContext(async () => {
        for (const [table, policy] of dedupeEntries) {
          if (policy.kind !== 'repoint-dedupe') continue; // narrow for TS
          // buildRepointDedupe returns `SQL[]` per its consumer contract (not
          // a fixed-length tuple), so under `noUncheckedIndexedAccess` a
          // plain destructure types each element as possibly `undefined`;
          // the builder's own contract guarantees exactly [delete, repoint].
          const [del, repoint] = buildRepointDedupe(table, policy.key, policy.keyWhere, loserId, survivorId) as [SQL, SQL];
          // postgres-js's execute() result is an array-like `Result` with a
          // non-enumerable `.count` carrying the real affected-row count
          // (its `.length` is always 0 here since neither statement uses
          // RETURNING) — see the sibling repoint below, which relies on the
          // same shape implicitly by not inspecting it at all.
          const delResult = (await db.execute(del)) as unknown as { count: number };
          expect(delResult.count, `${table}: expected zero rows deleted for throwaway org ids`).toBe(0);
          await db.execute(repoint);
        }
        throw new Error('org-merge-executors-smoke-rollback');
      })
    ).rejects.toThrow('org-merge-executors-smoke-rollback');
  });
});

describe('contract_lines live-block index vs the merge registry (#4547 W03, Open Decision 14)', () => {
  it('contract_lines is a plain repoint, and repointing a second live block onto the same org violates the live-block index — the reason orgMerge refuses such a pair before it fences anything', async () => {
    expect(getOrgMergePolicies().get('contract_lines')).toMatchObject({ kind: 'repoint' });

    const sfx = randomUUID().slice(0, 8);
    const { a, b } = await withSystemDbAccessContext(async () => {
      const [p] = await db.insert(partners).values({ name: `MB ${sfx}`, slug: `mb-${sfx}`, type: 'msp', plan: 'pro', status: 'active' }).returning({ id: partners.id });
      const seed = async (tag: string) => {
        const [o] = await db.insert(organizations).values({ partnerId: p!.id, name: `MB ${tag} ${sfx}`, slug: `mb-${tag}-${sfx}`, currencyCode: 'USD' }).returning({ id: organizations.id });
        const [c] = await db.insert(contracts).values({ partnerId: p!.id, orgId: o!.id, name: 'Block', status: 'draft', intervalMonths: 1, startDate: '2026-12-01', currencyCode: 'USD', billingTiming: 'advance' }).returning({ id: contracts.id });
        const [l] = await db.insert(contractLines).values({
          contractId: c!.id, orgId: o!.id, lineType: 'hour_block', description: 'Block', unitPrice: '1.00', taxable: false,
          includedQuantity: '1.00', overageMode: 'bill', overageUnitPrice: '1.00', rolloverPolicy: 'none', hourBlockFirstPeriodStart: '2026-12-01',
        }).returning({ id: contractLines.id });
        return { orgId: o!.id, lineId: l!.id };
      };
      return { a: await seed('a'), b: await seed('b') };
    });

    // What the registry's plain repoint does to the loser's block (constraints deferred, as the merge walk does).
    // The failed statement aborts the transaction, so the error surfaces when the context
    // exits: catch it outside. Nothing is committed either way.
    const err = await withSystemDbAccessContext(async () => {
      await db.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
      await db.execute(sql`UPDATE contract_lines SET org_id = ${b.orgId}::uuid WHERE id = ${a.lineId}::uuid`);
    }).then(() => null, (e: unknown) => e);
    expect(isPgUniqueViolation(err, 'contract_lines_one_live_hour_block_per_org_uq')).toBe(true);
  });
});

// Gate B15 (#8973 W4): an org that owns a business calendar merges cleanly.
// The loser's calendar and all three children repoint to the survivor (the
// revision/interval immutability triggers exempt an org_id-only restamp; the
// owner guards are DEFERRABLE INITIALLY IMMEDIATE), so a loser ticket's
// snapshotted revision stays valid. org_ticket_settings is keep-survivor.
describe('org merge of an org that owns a business calendar (#8973 W4, Gate B15)', () => {
  it('repoints the calendar, its revisions, intervals and holidays, and keeps the ticket snapshot', async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner!.id });
    const survivor = await createOrganization({ partnerId: partner!.id });
    const actor = await createUser({ partnerId: partner!.id, email: `bc-merge-${randomUUID().slice(0, 8)}@example.com` });

    const seeded = await withSystemDbAccessContext(async () => {
      const own = (orgId: string) => ({ orgId, partnerId: null });
      const [cal] = await db.insert(businessCalendars).values({ ...own(loser!.id), name: 'Loser hours' }).returning();
      const [rev] = await db.insert(businessCalendarRevisions).values({ calendarId: cal!.id, ...own(loser!.id), revision: 1, timezone: 'UTC' }).returning();
      await db.insert(businessCalendarIntervals).values({ revisionId: rev!.id, ...own(loser!.id), weekday: 1, startMinute: 540, endMinute: 1020 });
      await db.insert(businessCalendarHolidays).values({ calendarId: cal!.id, ...own(loser!.id), holidayDate: '2031-01-01', name: 'New Year' });
      // Same name under the survivor: there is no org-axis name unique to collide on.
      const [survCal] = await db.insert(businessCalendars).values({ ...own(survivor!.id), name: 'Loser hours' }).returning();
      await db.insert(orgTicketSettings).values({ orgId: loser!.id, businessCalendarId: cal!.id });
      await db.insert(orgTicketSettings).values({ orgId: survivor!.id, businessCalendarId: survCal!.id });
      const [ticket] = await db.insert(tickets).values({
        orgId: loser!.id, partnerId: partner!.id, ticketNumber: `BCM-${randomUUID().slice(0, 8)}`, subject: 'merge me',
        source: 'api', slaCalendarRevisionId: rev!.id,
      }).returning();
      return { calId: cal!.id, revId: rev!.id, survCalId: survCal!.id, ticketId: ticket!.id };
    });

    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      await executeOrgMerge({
        loserOrgId: loser!.id,
        survivorOrgId: survivor!.id,
        partnerId: partner!.id,
        performedBy: actor.id,
        performedByEmail: actor.email,
      });
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }

    const after = await withSystemDbAccessContext(async () => ({
      cal: (await db.select().from(businessCalendars).where(eq(businessCalendars.id, seeded.calId)))[0],
      revs: await db.select().from(businessCalendarRevisions).where(eq(businessCalendarRevisions.calendarId, seeded.calId)),
      ivals: await db.select().from(businessCalendarIntervals).where(eq(businessCalendarIntervals.revisionId, seeded.revId)),
      hols: await db.select().from(businessCalendarHolidays).where(eq(businessCalendarHolidays.calendarId, seeded.calId)),
      ticket: (await db.select().from(tickets).where(eq(tickets.id, seeded.ticketId)))[0],
      settings: await db.select().from(orgTicketSettings).where(eq(orgTicketSettings.orgId, survivor!.id)),
    }));
    expect(after.cal?.orgId).toBe(survivor!.id);
    expect(after.revs.map((r) => [r.orgId, r.revision, r.timezone])).toEqual([[survivor!.id, 1, 'UTC']]);
    expect(after.ivals.map((i) => i.orgId)).toEqual([survivor!.id]);
    expect(after.hols.map((h) => h.orgId)).toEqual([survivor!.id]);
    expect(after.ticket?.orgId).toBe(survivor!.id);
    expect(after.ticket?.slaCalendarRevisionId).toBe(seeded.revId);
    expect(after.settings.map((r) => r.businessCalendarId)).toEqual([seeded.survCalId]);
  });
});

// #8883 W5: an org that owns routing rules, and is named in a partner-wide
// rule's org allowlist, merges cleanly. Org-owned rules repoint (no org-axis
// unique to collide on); the loser's link repoints and dedupes against the
// survivor's link on the same rule (ticket_routing_rule_org_links_rule_org_uq);
// the deferrable same-partner reference guard checks the final state.
describe('org merge of an org that owns routing rules (#8883 W5)', () => {
  it('repoints org-owned rules and dedupes org links on a partner-wide rule', async () => {
    const partner = await createPartner();
    const loser = await createOrganization({ partnerId: partner!.id });
    const survivor = await createOrganization({ partnerId: partner!.id });
    const actor = await createUser({ partnerId: partner!.id, email: `rr-merge-${randomUUID().slice(0, 8)}@example.com` });

    const seeded = await withSystemDbAccessContext(async () => {
      const [cat] = await db.insert(ticketCategories).values({ partnerId: partner!.id, name: `RR ${randomUUID().slice(0, 8)}` }).returning();
      // Same name and position under both orgs: no org-axis unique exists.
      const [loserRule] = await db.insert(ticketRoutingRules).values({ orgId: loser!.id, partnerId: null, name: 'Escalate', position: 0, setCategoryId: cat!.id }).returning();
      const [survRule] = await db.insert(ticketRoutingRules).values({ orgId: survivor!.id, partnerId: null, name: 'Escalate', position: 0, setPriority: 'high' }).returning();
      const [wide] = await db.insert(ticketRoutingRules).values({ orgId: null, partnerId: partner!.id, name: 'Wide', setPriority: 'urgent' }).returning();
      await db.insert(ticketRoutingRuleOrgLinks).values([{ ruleId: wide!.id, orgId: loser!.id }, { ruleId: wide!.id, orgId: survivor!.id }]);
      const [wide2] = await db.insert(ticketRoutingRules).values({ orgId: null, partnerId: partner!.id, name: 'Wide loser only', setPriority: 'low' }).returning();
      await db.insert(ticketRoutingRuleOrgLinks).values({ ruleId: wide2!.id, orgId: loser!.id });
      return { loserRuleId: loserRule!.id, survRuleId: survRule!.id, wideId: wide!.id, wide2Id: wide2!.id };
    });

    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      await executeOrgMerge({
        loserOrgId: loser!.id,
        survivorOrgId: survivor!.id,
        partnerId: partner!.id,
        performedBy: actor.id,
        performedByEmail: actor.email,
      });
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }

    const after = await withSystemDbAccessContext(async () => ({
      rules: await db.select().from(ticketRoutingRules).where(eq(ticketRoutingRules.orgId, survivor!.id)),
      wideLinks: await db.select().from(ticketRoutingRuleOrgLinks).where(eq(ticketRoutingRuleOrgLinks.ruleId, seeded.wideId)),
      wide2Links: await db.select().from(ticketRoutingRuleOrgLinks).where(eq(ticketRoutingRuleOrgLinks.ruleId, seeded.wide2Id)),
    }));
    expect(after.rules.map((r) => r.id).sort()).toEqual([seeded.loserRuleId, seeded.survRuleId].sort());
    expect(after.wideLinks.map((l) => l.orgId)).toEqual([survivor!.id]);
    expect(after.wide2Links.map((l) => l.orgId)).toEqual([survivor!.id]);
  });
});
