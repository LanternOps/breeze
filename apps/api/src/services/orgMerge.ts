import { autopayMergeBlockerCount } from './autopay/merge';
/**
 * Org merge engine (org-lifecycle Wave 2, Task 3).
 *
 * Merges one organization (the "loser") into another under the same partner
 * (the "survivor") in three phases:
 *
 *   Phase A — fence.  CAS the loser to `status='merging'` (which drops it out
 *     of `accessibleOrgIds` and `isUsableOrgStatus`, so API ingress and the
 *     agent REST/WS/mTLS gates all stop resolving it), force-close its live
 *     agent sockets, invalidate its cached tenant state, advance its users'
 *     auth epochs, and wait a short drain for in-flight writers. Each step is
 *     its own small system context — none of this belongs in the merge
 *     transaction.
 *
 *   Phase B — re-tenant.  ONE system-context transaction: take the partner's
 *     partner-owned group rows FOR KEY SHARE (#10692), then both orgs'
 *     partner-export advisory locks (UUID-ascending, as that helper demands),
 *     `SET CONSTRAINTS ALL DEFERRED`, walk the merge registry parents-first
 *     TWICE — once resolving collisions, once moving rows (see
 *     `MergePolicyPhase`) — run the post-pass fixups for the array/no-FK
 *     references that no `org_id` UPDATE can reach, and write
 *     `org_merge_events`. A short follow-up transaction then stamps the loser
 *     `deleted_at` while leaving it `status='merging'` as a terminal shell;
 *     `stampTerminalShell` explains why that write cannot live inside Phase B.
 *
 *   Phase C — dispose.  NOT here: the job (Task 4) enqueues the tenant erasure
 *     and writes the completion audits once this function returns.
 *
 * Any Phase-B failure rolls the whole transaction back, unfences the loser
 * back to its prior status, and writes an org-less `org.merge.failed` audit —
 * a partially merged org is never observable.
 *
 * `withSystemDbAccessContext` itself opens the transaction (`db/index.ts`), so
 * Phase B is exactly one such call and never nests `db.transaction`.
 */
import { sql, inArray, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { extractRowCount } from '../db/rowCount';
import { organizations, orgMergeEvents } from '../db/schema';
import { createAuditLog } from './auditService';
import { findUnresolvedIsolations } from './networkIsolation/lifecycle';
import { revalidateTicketAssignee } from './ticketService';
import { advanceUserEpochs, revokeAllRefreshFamilies, runPostCommitCleanup, type Tx } from './authLifecycle';
import { followFoldedAlertRules, type FoldedAlertRule } from './foldedAlertRules';
import { automationNamesFoldedRule, carryFoldedRuleCooldowns, switchedOffAlertRuleCount } from './orgMergeAlertRules';
import {
  buildKeepSurvivor,
  buildKeepSurvivorDropCount,
  buildLinkedPolicyRepoint,
  buildRepoint,
  buildRepointDedupe,
  buildRepointDedupeDropCount,
} from './orgMergeExecutors';
import {
  CUSTOM_EXECUTORS,
  CUSTOM_RESOLVE_EXECUTORS,
  CUSTOM_WOULD_DROP_COUNTS,
  CUSTOM_WOULD_REVOKE_COUNTS,
  CUSTOM_WOULD_REVOKE_SURVIVOR_COUNTS,
  type MergeTableOutcome,
} from './orgMergeCustomExecutors';
import { getOrgMergePolicies, type OrgMergePolicy } from './orgMergeRegistry';
import { captureLoserContacts, finishBindingMerge } from './callerVerification/merge';
import { detachLoserTicketScopedIntents } from './orgMergeIntentScope';
import { applyTicketChildLockOrder } from './ticketOrgMoveLockOrder';
import { acquirePartnerGroupRowLocks } from './deviceGroupOwnership';
import { topologicalCascadeOrder } from './tenantCascade';
import { EVIDENCE_HOLD_LINEAGE_DEPTH_CAP, heldLineageDepth, writeEvidenceHold } from './orgEvidenceHold';
import {
  armOwnershipChange,
  PAM_MOVE_GUARD_CONSTRAINT,
  PAM_MOVE_OPEN_ACTUATION_CONSTRAINT,
  resolvePamEpochTransfer,
} from './pamDeviceMoveGuard';
import { pgErrorNode } from '../utils/pgErrors';
import { MERGE_PRIOR_STATUS_KEY } from './orgSettingsInternalKeys';
import { envInt } from '../utils/envInt';
import { disconnectLiveAgentSocketsForOrgIds } from './tenantLifecycle';
import { invalidateAgentTenantCache, isUsableOrgStatus } from './tenantStatus';
import {
  invalidateAgentOrgSettingsCaches,
  invalidateOrgPamFallbackCache,
  invalidateOrgPolicyProbeCache,
} from './agentOrgSettingsCache';
import { agentCollectorAbsenceCache } from './unifi/unifiCollectorService';
import { prepareTopologyOrgMerge, finalizeTopologyOrgMerge } from './topology/tenantLifecycle';
import { lockPortalEntraOrgMappings } from './portalEntraTenantProof';
// Self-import so `executeOrgMerge` calls the exported bindings through the
// module namespace, letting tests spy on `runPolicy` / `fenceLoser` — the same
// pattern `tenantCascade.ts` uses for `topologicalCascadeOrder`.
import * as self from './orgMerge';
import { lockEnrollmentCredentialsForOrgIds } from './enrollmentCredentialExpiry';
import { invalidateStatusGroupPresence } from './statusGroupPresence';
import { lockFlowSlugsForPartner } from './flows/slugLock';
import { takeDefaultListsLock } from './softwareInventoryDefaultLists';
import { erasureHasBegun } from './orgJobRequests';
import { schedulePatchComplianceMarks } from './patchCompliance/marks';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface OrgMergeCandidate {
  id: string;
  partnerId: string;
  name: string;
  type: string;
  status: string;
  deletedAt: Date | null;
}

export interface OrgMergeCounts {
  moved: number;
  dropped: number;
}

export interface OrgMergePreviewTable {
  table: string;
  policy: string;
  loserRows: number;
  wouldDrop: number;
}

export interface OrgMergePreview {
  tables: OrgMergePreviewTable[];
  totalMovableRows: number;
  verdict: 'ok' | 'too-large' | 'blocked';
  warnings: string[];
  /** Non-empty iff verdict === 'blocked'; operator-facing refusal text. */
  blockers: string[];
  /** Machine-readable reasons behind `blockers` (for localized UI copy). */
  blockerCodes: MergeBlockerCode[];
}

export interface ExecuteOrgMergeInput {
  loserOrgId: string;
  survivorOrgId: string;
  partnerId: string;
  performedBy: string;
  performedByEmail?: string;
}

/**
 * Exactly the shape persisted to `org_merge_events.summary` (jsonb) and
 * returned by `executeOrgMerge`. Named and exported so the job (Task 4), the
 * status route (Task 5) and any UI consume it typed rather than re-deriving
 * the shape from a `Record<string, unknown>` cast.
 */
export interface OrgMergeEventSummary {
  /** Per-table moved/dropped counts, plus `POST_PASS_FIXUPS_SUMMARY_KEY`. */
  tables: Record<string, OrgMergeCounts>;
  /** Operator-review notes: duplicate portal logins / external links, discarded integration connections, revoked capabilities, demotions and role conflicts. */
  warnings: string[];
  /** Present on merges performed after topology foundation rollout. */
  topology?: { rekeyed: number; fenced: number };
  /** Built-in alert rules folded into the survivor's (foldedAlertRules.ts reads them back). */
  foldedAlertRules?: FoldedAlertRule[];
}

export interface OrgMergeResult extends OrgMergeEventSummary {
  /** Alias of `tables`, kept because the task contract names this field `summary`. */
  summary: Record<string, OrgMergeCounts>;
  mergeEventId: string;
  /**
   * Set when Phase B kept the loser as an evidence-hold shell (PAM ownership
   * epochs W5). Informational: Phase C re-reads the hold row itself rather
   * than trusting this field. Absent/null means no hold was written.
   */
  evidenceHold?: 'pam_evidence' | 'transitive' | null;
}

/** Thrown for a refusal the caller can render as a 4xx — never for an engine bug. */
export class MergeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MergeValidationError';
  }
}

export interface MergeBlocker {
  table: string;
  loserRows: number;
}

/**
 * Machine-readable refusal reasons, so a client can render localized copy
 * (the `blockers` strings stay operator-facing English).
 *  - `pam_open_actuation`: PAM transfer is on and a loser actuation is not
 *    closed yet — wait for cleanup and retry.
 *  - `pam_evidence`: PAM transfer is off and the loser has PAM history.
 *  - `payment_in_flight`: an autopay collection is still in flight.
 *  - `lineage_depth`: the held evidence lineage would get too deep.
 *  - `isolation_unresolved`: a loser device's network isolation is not released.
 *  - `entra_tenant_conflict`: the loser's Microsoft tenant mapping is proven and
 *    the survivor holds a mapping too (portal registration W4, plan D8 / OD7) —
 *    `keep-survivor` would drop the proven one.
 */
export type MergeBlockerCode =
  | 'pam_open_actuation'
  | 'pam_evidence'
  | 'payment_in_flight'
  | 'lineage_depth'
  | 'isolation_unresolved'
  | 'entra_tenant_conflict';

/**
 * The `MergeBlocker.table` that carries the `entra_tenant_conflict` refusal. It
 * is not a `blocks-merge` registry table (the mapping is `keep-survivor`); the
 * pair check in {@link collectMergeBlockers} reports it under this name.
 */
const ENTRA_TENANT_CONFLICT_TABLE = 'client_ai_tenant_mappings';
const ENTRA_TENANT_CONFLICT_MESSAGE =
  'Both organizations are linked to a Microsoft tenant and the merged-away one is proven. Remove one tenant link first.';

/** PAM-chain tables whose loser rows a merge leaves at their epoch (registry kind `epoch-frozen`). */
function isPamEpochFrozenTable(table: string): boolean {
  return getOrgMergePolicies().get(table)?.kind === 'epoch-frozen';
}

export function mergeBlockerCodes(
  blockers: MergeBlocker[],
  pamTransfer: boolean,
  lineageBlocked = false,
): MergeBlockerCode[] {
  const codes = new Set<MergeBlockerCode>();
  for (const b of blockers) {
    if (b.table === 'device_network_isolations') codes.add('isolation_unresolved');
    else if (b.table === ENTRA_TENANT_CONFLICT_TABLE) codes.add('entra_tenant_conflict');
    else if (b.table === 'invoice_collection_attempts') codes.add('payment_in_flight');
    else if (isPamEpochFrozenTable(b.table)) codes.add(pamTransfer ? 'pam_open_actuation' : 'pam_evidence');
  }
  if (lineageBlocked) codes.add('lineage_depth');
  return [...codes];
}

/** Operator-facing refusal text; also embedded in previews and audits. Precondition: `blockers` is non-empty — every caller only invokes this once a blocks-merge table has loser rows. */
export function buildMergeBlockedMessage(blockers: MergeBlocker[], pamTransfer = false): string {
  if (blockers.some(b => b.table === 'device_network_isolations')) {
    const others = blockers.filter(b => b.table !== 'device_network_isolations');
    return others.length > 0
      ? `Release network isolation first. ${buildMergeBlockedMessage(others, pamTransfer)}`
      : 'Release network isolation first';
  }
  if (blockers.some(b => b.table === ENTRA_TENANT_CONFLICT_TABLE)) {
    const others = blockers.filter(b => b.table !== ENTRA_TENANT_CONFLICT_TABLE);
    return others.length > 0
      ? `${ENTRA_TENANT_CONFLICT_MESSAGE} ${buildMergeBlockedMessage(others, pamTransfer)}`
      : ENTRA_TENANT_CONFLICT_MESSAGE;
  }
  const paymentBlockers = blockers.filter((b) => b.table === 'invoice_collection_attempts');
  if (paymentBlockers.length > 0) {
    const count = paymentBlockers.reduce((n, b) => n + b.loserRows, 0);
    const paymentMessage = `merge blocked: ${count} payment collection attempt(s) are still in flight. Wait for settlement or cancellation before merging; changing organizations cannot cancel an in-flight bank debit.`;
    const otherBlockers = blockers.filter((b) => b.table !== 'invoice_collection_attempts');
    return otherBlockers.length > 0
      ? `${paymentMessage} ${buildMergeBlockedMessage(otherBlockers, pamTransfer)}`
      : paymentMessage;
  }

  const counts = blockers.map((b) => `${b.loserRows} ${b.table} row(s)`).join(', ');
  if (pamTransfer) {
    return (
      `merge blocked: the merged-away organization has privileged-access (PAM) actuations that are not closed yet (${counts}). `
      + 'An open grant never crosses a tenant boundary: wait until each one has been cleaned up on its device '
      + '(cleanup reported by the endpoint), then retry. Closed PAM evidence does not block a merge; it stays '
      + 'with the merged-away organization under an evidence hold and remains readable from the surviving organization.'
    );
  }
  return (
    `merge blocked: the merged-away organization holds durable PAM lifecycle evidence (${counts}). `
    + 'Privileged-access evidence is never re-tenanted, destroyed, or bypassed by a merge. '
    + 'If the surviving organization is the one without PAM evidence, merge in the opposite direction; '
    + 'otherwise these organizations cannot be merged. Audit-admin retention is not a merge mechanism.'
  );
}

/**
 * Why a merge is refused:
 * - `blocks_merge`: a `blocks-merge` policy protects loser rows (`blockers`).
 * - `lineage_depth`: merging the loser away would push a held evidence
 *   lineage past `EVIDENCE_HOLD_LINEAGE_DEPTH_CAP` hops, beyond which the
 *   survivor's read branch can no longer reach it (PAM ownership epochs W5,
 *   spec OD7). `blockers` is empty.
 */
export type OrgMergeBlockedReason = 'blocks_merge' | 'lineage_depth';

export const LINEAGE_DEPTH_BLOCKED_MESSAGE =
  `merge blocked: the merged-away organization already carries ${EVIDENCE_HOLD_LINEAGE_DEPTH_CAP} levels of merged-in `
  + 'organizations whose privileged-access evidence is retained, and one more merge would put the oldest of it out of '
  + "the surviving organization's reach. Merge into the organization that holds that history instead.";

/** Refusal for a loser org whose rows a `blocks-merge` policy protects, or whose held evidence lineage is too deep — a 422 at the route, `org.merge.failed` from the engine. Never an engine bug. */
export class OrgMergeBlockedError extends Error {
  readonly code = 'ORG_MERGE_BLOCKED';
  readonly reason: OrgMergeBlockedReason;
  /** Machine-readable reasons (see MergeBlockerCode). */
  readonly blockerCodes: MergeBlockerCode[];
  constructor(
    readonly blockers: MergeBlocker[],
    reason: OrgMergeBlockedReason = 'blocks_merge',
    pamTransfer = false,
    options?: { cause?: unknown },
  ) {
    super(
      reason === 'lineage_depth' ? LINEAGE_DEPTH_BLOCKED_MESSAGE : buildMergeBlockedMessage(blockers, pamTransfer),
      options,
    );
    this.name = 'OrgMergeBlockedError';
    this.reason = reason;
    this.blockerCodes = reason === 'lineage_depth'
      ? ['lineage_depth']
      : mergeBlockerCodes(blockers, pamTransfer);
  }
}

/**
 * Maps the devices PAM move-guard trigger's 23514 (raised mid-walk when an
 * actuation appeared after the Phase-B recheck) to the typed refusal. The
 * constraint name says which mode refused it. Null for any other error.
 */
export function typedPamMergeRefusal(err: unknown): OrgMergeBlockedError | null {
  const node = pgErrorNode(err);
  // oxlint-disable-next-line breeze/no-direct-sqlstate -- Driver node already unwrapped by pgErrorNode.
  if (node?.code !== '23514') return null;
  const transfer = node.constraint_name === PAM_MOVE_OPEN_ACTUATION_CONSTRAINT
    ? true
    : node.constraint_name === PAM_MOVE_GUARD_CONSTRAINT ? false : null;
  if (transfer === null) return null;
  // The trigger refuses per device, so the row count is not known here: one
  // refusing actuation is the floor. The original error stays as `cause`.
  return new OrgMergeBlockedError([{ table: 'pam_actuations', loserRows: 1 }], 'blocks_merge', transfer, { cause: err });
}

/** Phase-B hold writer, exported so the engine calls it through `self` (spyable). */
export async function writeMergeEvidenceHold(input: {
  loserOrgId: string;
  survivorOrgId: string;
  partnerId: string;
  mergeEventId: string;
}): Promise<'pam_evidence' | 'transitive' | null> {
  return writeEvidenceHold(input);
}

/**
 * Refuses (`OrgMergeBlockedError`, reason `lineage_depth`) a merge that would
 * make a held evidence lineage deeper than the read branch walks. Only held
 * lineage counts: a loser with no held shells behind it can always merge.
 * Runs on the ambient connection; the caller supplies a system context (the
 * Phase-B transaction, or a short system context pre-fence and in preview).
 * `survivorOrgId` is part of the contract for symmetry with the other pair
 * checks; the survivor's own held lineage does not get deeper.
 */
export async function assertMergeLineageDepth(loserOrgId: string, survivorOrgId: string): Promise<void> {
  void survivorOrgId;
  const depth = await heldLineageDepth(loserOrgId);
  if (depth > 0 && depth + 1 > EVIDENCE_HOLD_LINEAGE_DEPTH_CAP) {
    throw new OrgMergeBlockedError([], 'lineage_depth');
  }
}

/**
 * Rows that FORBID the merge (policy kind 'blocks-merge'), counted per table.
 * Called fail-closed at three points: preview (verdict 'blocked'),
 * executeOrgMerge pre-fence (refuse without disrupting the loser), and inside
 * the Phase-B transaction (TOCTOU guard). MUST run before the registry walk:
 * the parents-first order repoints `devices` early, and
 * devices_pam_history_move_guard would RAISE a raw 23514 before the walk ever
 * reached pam_actuations — the typed refusal has to come first.
 */
function mergeBlockerCount(table: string, loserOrgId: string, pamTransfer = false): SQL {
  if (table === 'invoice_collection_attempts') return autopayMergeBlockerCount(loserOrgId);
  if (pamTransfer && isPamEpochFrozenTable(table)) {
    // Transfer on (PAM ownership epochs W6, spec §5/§8): only an actuation
    // that is not closed refuses; its results add nothing a refusal needs.
    return table === 'pam_actuations'
      ? sql`SELECT count(*)::int AS n FROM pam_actuations a
             WHERE a.org_id=${uuid(loserOrgId)} AND NOT pam_actuation_is_closed(a)`
      : sql`SELECT 0 AS n`;
  }
  return sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE org_id=${uuid(loserOrgId)}`;
}

/** Policy kinds that can refuse a merge in the pre-walk. */
function isRefusingPolicy(policy: OrgMergePolicy): boolean {
  return policy.kind === 'blocks-merge' || policy.kind === 'epoch-frozen';
}

/**
 * PAM ownership transfer mode for a merge: env flag AND the database switch
 * (`resolvePamEpochTransfer`). Runs on the ambient connection; callers supply
 * a context (system context pre-fence/preview, the Phase-B transaction).
 */
export async function resolveMergePamTransfer(): Promise<boolean> {
  return resolvePamEpochTransfer(dbModule.db);
}

/**
 * The `entra_tenant_conflict` pair check (portal registration W4, plan D8 /
 * OD7, spec §5.4): 1 when the loser's tenant mapping is PROVEN and the survivor
 * holds any mapping, else 0. `client_ai_tenant_mappings` is `keep-survivor`, so
 * without this refusal the walk would drop the loser's proven mapping in favour
 * of the survivor's (perhaps unproven) one and strand the repointed identities.
 * A proven loser mapping with no survivor mapping is adopted, proof intact.
 *
 * `lock` takes both orgs' rows FOR UPDATE (pre-fence and the Phase-B recheck).
 * A tenant proof (services/portalEntraTenantProof.ts) locks the same rows, so
 * it cannot change an EXISTING row between this check and the registry walk.
 * FOR UPDATE cannot lock a row that is absent, so it does not stop a proof or
 * the AI for Office PUT from CREATING the survivor's (or loser's) mapping. In
 * Phase B that is covered by the per-org lock (`lockPortalEntraOrgMappings`),
 * which `executeOrgMerge` takes for both orgs before this recheck runs. The
 * pre-fence read and the preview are advisory. The preview reads without
 * locking.
 */
async function entraTenantConflictRows(loserOrgId: string, survivorOrgId: string, lock: boolean): Promise<number> {
  const rows = (await dbModule.db.execute(sql`
    SELECT org_id::text AS org_id, proven_at IS NOT NULL AS proven
      FROM client_ai_tenant_mappings
     WHERE org_id IN (${uuid(loserOrgId)}, ${uuid(survivorOrgId)})
     ORDER BY id
     ${lock ? sql`FOR UPDATE` : sql``}`)) as unknown as Array<{ org_id: string; proven: boolean }>;
  const loserProven = rows.some((r) => r.org_id === loserOrgId && r.proven);
  const survivorHasMapping = rows.some((r) => r.org_id === survivorOrgId);
  return loserProven && survivorHasMapping ? 1 : 0;
}

/**
 * `survivorOrgId` enables the pair checks (today: `entra_tenant_conflict`).
 * Without it only the loser's own rows are checked, which is what the
 * defense-in-depth callers that know no survivor get.
 */
export async function collectMergeBlockers(
  loserOrgId: string,
  pamTransfer?: boolean,
  survivorOrgId?: string,
): Promise<MergeBlocker[]> {
  const transfer = pamTransfer ?? await self.resolveMergePamTransfer();
  const blockers: MergeBlocker[] = [];
  const isolations = await findUnresolvedIsolations(dbModule.db, { orgId: loserOrgId });
  if (isolations.length > 0) blockers.push({ table: 'device_network_isolations', loserRows: isolations.length });
  if (survivorOrgId) {
    const conflict = await entraTenantConflictRows(loserOrgId, survivorOrgId, true);
    if (conflict > 0) blockers.push({ table: ENTRA_TENANT_CONFLICT_TABLE, loserRows: conflict });
  }
  for (const [table, policy] of getOrgMergePolicies()) {
    if (!isRefusingPolicy(policy)) continue;
    const loserRows = await scalarCount(mergeBlockerCount(table, loserOrgId, transfer));
    if (loserRows > 0) blockers.push({ table, loserRows });
  }
  return blockers.sort((a, b) => a.table.localeCompare(b.table));
}

// ---------------------------------------------------------------------------
// Constants / env
// ---------------------------------------------------------------------------

/** Merging AWAY a suspended duplicate is legal; the survivor must be usable. */
export const MERGEABLE_LOSER_STATUSES: ReadonlySet<string> = new Set(['active', 'trial', 'suspended']);

// Keep the public merge-history API without loading this engine in read-only callers.
export { MERGE_CHAIN_DEPTH_CAP, resolveMergedOrgIds } from './orgMergeProvenance';

/**
 * `summary` is keyed by table name; this one synthetic key carries the
 * post-pass fixups (partner_users.org_ids, config_policy_assignments), which
 * belong to no single cascade table. Underscore-prefixed and exported so
 * consumers rendering the summary can label or filter it rather than
 * mistaking it for a table.
 */
export const POST_PASS_FIXUPS_SUMMARY_KEY = '__post_pass_fixups';

/**
 * Third-party connection tables whose loser row is discarded by a
 * `keep-survivor` / `repoint-dedupe` policy. Losing one of these silently is
 * an outage the operator finds out about weeks later, so every drop is called
 * out by name in `warnings` rather than living only in a per-table count.
 */
export const INTEGRATION_CONNECTION_TABLES: readonly string[] = [
  'google_workspace_connections',
  'client_ai_tenant_mappings',
  'm365_connections',
  'delegant_m365_connections',
];

/**
 * Dual-axis (org XOR partner) settings tables registered `keep-survivor`. Their
 * org-override row is unique per org only through a PARTIAL index
 * (`WHERE org_id IS NOT NULL`), so the generic keep-survivor executor does not
 * apply. The loser's override is always DROPPED in the resolve phase — never
 * adopted by the survivor — so a merge never silently changes the survivor
 * org's effective policy; the survivor keeps its own override, or inherits
 * its partner default as before. Partner-default rows (org_id NULL) are never
 * touched.
 */
const DROP_LOSER_OVERRIDE_SETTINGS_TABLES: ReadonlySet<string> = new Set([
  'billing_payment_settings',
  // #4617 customer work approval policy.
  'ticket_approval_settings',
  // W3 #11380 portal sign-in policy: survivor keeps its own override or inherits the partner default.
  'portal_access_policies',
]);

/** Policy kinds that issue DML. Everything else is a documented no-op. */
const DML_POLICY_KINDS: ReadonlySet<OrgMergePolicy['kind']> = new Set([
  'repoint',
  'keep-survivor',
  'repoint-dedupe',
  'custom',
]);

const DEFAULT_FENCE_DRAIN_MS = 30_000;
const DEFAULT_MAX_ROWS = 500_000;
/**
 * Exported so `tenantOffboarding.ts`'s sweeper backstop (Task 4) can build
 * the identical `settings->>'mergePriorStatus'` / jsonb-key-delete SQL this
 * module's own `unfenceLoser` uses, instead of hand-duplicating the key
 * string.
 */
export { MERGE_PRIOR_STATUS_KEY }; // declared in orgSettingsInternalKeys.ts (a leaf module)

/**
 * Drain window between fencing the loser and opening the merge transaction,
 * for in-flight requests and queued workers still writing under its context.
 * `0` is honored verbatim (integration tests set it) — only garbage and
 * negatives fall back to the default.
 */
export function getFenceDrainMs(): number {
  // `envInt`, not a hand-rolled read (#2823): compose threads every variable in
  // as `VAR: ${VAR:-}`, so an UNSET variable reaches the container SET to an
  // empty string. `??` does not fire on `''`, which is how the obvious reader
  // silently yields 0. `envInt` treats `''` as absent. The `>= 0` guard stays
  // on top of it because a NEGATIVE drain is garbage the helper would happily
  // return verbatim, while `0` is a legitimate value the integration suite
  // relies on — hence `>= 0` rather than `> 0`.
  const raw = envInt('ORG_MERGE_FENCE_DRAIN_MS', DEFAULT_FENCE_DRAIN_MS);
  return raw >= 0 ? raw : DEFAULT_FENCE_DRAIN_MS;
}

function getMaxMovableRows(): number {
  // Same reasoning as above, and here the empty-string trap is the dangerous
  // one in the other direction: a cap of 0 would make `previewOrgMerge` return
  // `too-large` for every merge with a single movable row, blocking the feature
  // outright on any self-host that did not set the variable.
  const raw = envInt('ORG_MERGE_MAX_ROWS', DEFAULT_MAX_ROWS);
  return raw > 0 ? raw : DEFAULT_MAX_ROWS;
}

/**
 * `previewOrgMerge`'s verdict precedence, pulled out as its own pure
 * function so it has a seam a unit test can drive without replaying the
 * ~260-table registry walk through a mocked `db.execute` queue.
 *
 * `blocked` always wins over `too-large`: a merge a `blocks-merge` policy
 * refuses can never succeed regardless of row count, so reporting it as
 * merely oversized would suggest raising `ORG_MERGE_MAX_ROWS` could fix it.
 */
export function computeMergeVerdict(
  mergeBlockers: readonly MergeBlocker[],
  totalMovableRows: number,
): OrgMergePreview['verdict'] {
  if (mergeBlockers.length > 0) return 'blocked';
  return totalMovableRows > getMaxMovableRows() ? 'too-large' : 'ok';
}

const uuid = (v: string) => sql`${v}::uuid`;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Pure pair validation. Returns a human-readable refusal reason, or `null`
 * when the pair is mergeable. Callers turn a non-null result into a 4xx.
 */
export function validateMergePair(loser: OrgMergeCandidate, survivor: OrgMergeCandidate): string | null {
  if (loser.id === survivor.id) {
    return 'An organization cannot be merged into itself';
  }
  if (loser.partnerId !== survivor.partnerId) {
    return 'Both organizations must belong to the same partner';
  }
  if (loser.type === 'quick_support' || survivor.type === 'quick_support') {
    return 'quick_support organizations cannot be merged';
  }
  if (loser.type === 'unassigned_pool' || survivor.type === 'unassigned_pool') {
    return 'The unassigned-device holding area cannot be merged';
  }
  if (loser.deletedAt) {
    return 'The organization being merged away has already been deleted';
  }
  if (survivor.deletedAt) {
    return 'The surviving organization has been deleted';
  }
  if (!MERGEABLE_LOSER_STATUSES.has(loser.status)) {
    return `An organization with status '${loser.status}' cannot be merged away (expected active, trial or suspended)`;
  }
  if (!isUsableOrgStatus(survivor.status)) {
    return `The surviving organization must be active or trial (it is '${survivor.status}')`;
  }
  return null;
}

export const DUAL_LIVE_HOUR_BLOCK_MESSAGE = 'Both organizations have a live block of hours; retire one first';

/**
 * #4547 W03 (index Open Decision 14). `contract_lines` merges by plain repoint and
 * contract_lines_one_live_hour_block_per_org_uq is on (org_id): two orgs that each
 * hold a live block would 23505 mid-walk, after the loser was fenced. A PAIR
 * property (loser-only collectMergeBlockers cannot see it), so it joins the pair
 * validators. One side live, or one side retired, is fine. Runs in a system
 * context (contract_lines is org-axis; the caller wraps it or is already in the
 * merge transaction).
 */
export async function assertNotBothHaveLiveHourBlock(loserOrgId: string, survivorOrgId: string): Promise<void> {
  const result = (await dbModule.db.execute(sql`
    SELECT DISTINCT org_id
      FROM contract_lines
     WHERE line_type = 'hour_block'
       AND hour_block_retired_at IS NULL
       AND org_id IN (${uuid(loserOrgId)}, ${uuid(survivorOrgId)})`)) as unknown;
  // Fail CLOSED: a result shape we cannot read must never be taken as "no live blocks".
  const rows = Array.isArray(result) ? result : (result as { rows?: unknown } | null | undefined)?.rows;
  if (!Array.isArray(rows)) throw new Error('Unreadable result from the live hour-block check; refusing to merge');
  if (rows.length >= 2) throw new MergeValidationError(DUAL_LIVE_HOUR_BLOCK_MESSAGE);
}

async function assertNoErasureHasBegun(loserOrgId: string, survivorOrgId: string): Promise<void> {
  if (await erasureHasBegun([loserOrgId, survivorOrgId])) {
    throw new MergeValidationError('One of the organizations is being erased');
  }
}

/** Load both orgs under a system context and validate the pair. Throws `MergeValidationError`. */
export async function loadAndValidate(
  input: Pick<ExecuteOrgMergeInput, 'loserOrgId' | 'survivorOrgId' | 'partnerId'>,
): Promise<{ loser: OrgMergeCandidate; survivor: OrgMergeCandidate }> {
  const rows = await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () =>
      dbModule.db
        .select({
          id: organizations.id,
          partnerId: organizations.partnerId,
          name: organizations.name,
          type: organizations.type,
          status: organizations.status,
          deletedAt: organizations.deletedAt,
        })
        .from(organizations)
        .where(inArray(organizations.id, [input.loserOrgId, input.survivorOrgId])),
    ),
  );

  const loser = rows.find((r) => r.id === input.loserOrgId);
  const survivor = rows.find((r) => r.id === input.survivorOrgId);
  if (!loser) throw new MergeValidationError(`Organization ${input.loserOrgId} not found`);
  if (!survivor) throw new MergeValidationError(`Organization ${input.survivorOrgId} not found`);

  // The caller's partner claim is the trust anchor: never merge on the row's
  // own partner_id alone, or a caller could name two orgs under a partner
  // they have no access to.
  if (loser.partnerId !== input.partnerId || survivor.partnerId !== input.partnerId) {
    throw new MergeValidationError('Both organizations must belong to the requesting partner');
  }

  const reason = validateMergePair(loser, survivor);
  if (reason) throw new MergeValidationError(reason);
  await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () => {
      await assertNotBothHaveLiveHourBlock(loser.id, survivor.id);
      // Before the fence, which cuts off the devices and users of the loser.
      await assertNoErasureHasBegun(loser.id, survivor.id);
    }),
  );
  return { loser, survivor };
}

// ---------------------------------------------------------------------------
// Phase A — fence
// ---------------------------------------------------------------------------

/**
 * CAS the loser into `merging`, stashing the prior status in
 * `settings.mergePriorStatus` so both `unfenceLoser` and the offboarding
 * sweeper (Task 4) can restore it. The `WHERE status = <prior>` guard is what
 * makes a concurrent status change lose the race rather than get clobbered.
 */
export async function fenceLoser(loser: OrgMergeCandidate): Promise<void> {
  const fenced = await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () =>
      extractRowCount(
        await dbModule.db.execute(sql`
          UPDATE organizations
             SET status = 'merging',
                 settings = jsonb_set(
                   COALESCE(settings, '{}'::jsonb),
                   '{${sql.raw(MERGE_PRIOR_STATUS_KEY)}}',
                   to_jsonb(${loser.status}::text),
                   true
                 ),
                 updated_at = now()
           WHERE id = ${uuid(loser.id)}
             AND status::text = ${loser.status}
             AND deleted_at IS NULL`),
      ),
    ),
  );
  if (fenced !== 1) {
    throw new MergeValidationError(
      `Organization ${loser.id} changed state before the merge could fence it (expected status '${loser.status}')`,
    );
  }

  // Past this point the org IS fenced, so any failure below must put it back
  // itself rather than leaving it stranded in `merging` for the Task-4
  // sweeper's two-hour backstop to notice. A failed CAS above is deliberately
  // NOT unfenced — nothing was changed, and the org may be legitimately
  // mid-merge from another attempt.
  try {
    // An established agent connection is re-checked against its tenant only
    // at its next lease, so the status flip alone leaves it writing under the
    // loser until then. Every loser device's socket is evicted on whichever
    // instance holds it, once this small transaction commits (#4142); the
    // eviction is not awaited, and the fence drain below covers its latency.
    await dbModule.runOutsideDbContext(() =>
      dbModule.withSystemDbAccessContext(() =>
        disconnectLiveAgentSocketsForOrgIds([loser.id], 'organization merge in progress'),
      ),
    );
    await invalidateAgentTenantCache([loser.id]);
    await bumpLoserAuthEpochs(loser.id);
    await purgeLoserPortalSessions(loser.id);

    const drainMs = self.getFenceDrainMs();
    if (drainMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, drainMs));
    }
  } catch (err) {
    try {
      await self.unfenceLoser(loser);
    } catch (unfenceErr) {
      console.error(`[orgMerge] failed to unfence org ${loser.id} after a failed fence:`, unfenceErr);
    }
    throw err;
  }
}

/**
 * Advance `auth_epoch` for everyone attached to the loser org so already-minted
 * access tokens fail the epoch gate in `middleware/auth.ts` immediately, and
 * durably revoke their refresh families in the SAME transaction (rollback
 * undoes both). `runPostCommitCleanup` then does the Redis cutoff, permission
 * cache clear and OAuth grant sweep — the same three steps
 * `revokeOrganizationTenantAccess` performs for a suspended tenant.
 *
 * Deliberately NOT `revokeOrganizationTenantAccess` itself: that also calls
 * `severAgentCredentialsForOrgIds`, which stamps `agent_token_suspended_at` on
 * every device. Those devices move to the survivor and must keep working, so
 * suspending their tokens would leave the merged fleet dark.
 */
async function bumpLoserAuthEpochs(loserOrgId: string): Promise<number> {
  const userIds = await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () => {
      const rows = (await dbModule.db.execute(sql`
        SELECT id FROM users WHERE org_id = ${uuid(loserOrgId)}
        UNION
        SELECT user_id AS id FROM organization_users WHERE org_id = ${uuid(loserOrgId)}`)) as unknown as Array<{
        id: string;
      }>;
      return rows.map((r) => r.id);
    }),
  );
  if (userIds.length === 0) return 0;

  // `withSystemDbAccessContext` IS the transaction (db/index.ts opens
  // `baseDb.transaction`), so the epoch advance and the refresh-family
  // revocation are already atomic together — a nested `db.transaction` here
  // would only add a savepoint and contradict the wave's own "one call = one
  // transaction, never nest" constraint. `advanceUserEpochs` takes the ambient
  // context's transactional db.
  await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () => {
      const tx = dbModule.db as unknown as Tx;
      for (const userId of userIds) {
        await advanceUserEpochs(tx, userId, { auth: true });
        await revokeAllRefreshFamilies(tx, userId, 'organization merge');
      }
    }),
  );

  // Best-effort, post-commit, per user — never lets a Redis hiccup undo the
  // durable epoch advance above.
  for (const userId of userIds) {
    await runPostCommitCleanup(userId);
  }
  return userIds.length;
}

/**
 * Drop the loser org's live portal sessions (C2a). Portal principals are NOT
 * covered by the auth-epoch bump above — they hold opaque Redis sessions, not
 * JWTs — so without this a portal user keeps writing under the loser through
 * the drain and into Phase B, and those writes are then either stranded by the
 * re-tenant or destroyed by the erasure that follows.
 *
 * A portal user has TWO independent session namespaces, and both must be swept
 * from the same `portal_users` id list:
 *   - `portal:session:*`      — the customer portal (routes/portal)
 *   - `clientai:session:*`    — the Office add-ins (/client-ai), which open an
 *                               org-scoped WRITE context of their own
 * Sweeping only the first leaves an Excel add-in writing `ai_messages` and
 * `ai_sessions` under the loser for the whole merge. Each purge lives in the
 * module that MINTS those sessions and owns the key layout, so neither can
 * drift from its index.
 *
 * Best-effort by construction. The durable half of this fix is the org-status
 * gate on `portalAuthMiddleware` AND `clientAiAuthMiddleware`, either of which
 * rejects a surviving session on its very next request; this call just makes
 * the cutoff immediate rather than one-request-late.
 *
 * Dynamically imported: a static service -> routes edge risks an import cycle.
 */
async function purgeLoserPortalSessions(loserOrgId: string): Promise<number> {
  try {
    const portalUserIds = await dbModule.runOutsideDbContext(() =>
      dbModule.withSystemDbAccessContext(async () => {
        const rows = (await dbModule.db.execute(
          sql`SELECT id FROM portal_users WHERE org_id = ${uuid(loserOrgId)}`,
        )) as unknown as Array<{ id: string }>;
        return rows.map((r) => r.id);
      }),
    );
    if (portalUserIds.length === 0) return 0;

    const [{ purgePortalSessionsForUsers }, { purgeClientAiSessionsForUsers }, { getRedis }] =
      await Promise.all([
        import('../routes/portal/helpers'),
        import('./clientAiExchange'),
        import('./redis'),
      ]);

    let purged = await purgePortalSessionsForUsers(portalUserIds);
    const redis = getRedis();
    if (redis) {
      purged += await purgeClientAiSessionsForUsers(redis, portalUserIds);
    }
    return purged;
  } catch (err) {
    console.error('[orgMerge] failed to purge portal sessions for the fenced org:', {
      loserOrgId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/**
 * Restore the loser from `settings.mergePriorStatus` and drop the key. The
 * status whitelist is deliberate: a hand-edited or absent value falls back to
 * `suspended` (the same default the Task-4 sweeper uses) rather than raising
 * an enum cast error inside a failure path.
 */
export async function unfenceLoser(loser: OrgMergeCandidate): Promise<void> {
  await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () => {
      await dbModule.db.execute(sql`
        UPDATE organizations
           SET status = (
                 CASE
                   WHEN settings->>${MERGE_PRIOR_STATUS_KEY} IN ('active', 'trial', 'suspended')
                     THEN settings->>${MERGE_PRIOR_STATUS_KEY}
                   ELSE 'suspended'
                 END
               )::org_status,
               settings = COALESCE(settings, '{}'::jsonb) - ${MERGE_PRIOR_STATUS_KEY},
               updated_at = now()
         WHERE id = ${uuid(loser.id)}
           AND status = 'merging'
           AND deleted_at IS NULL`);
    }),
  );
}

// ---------------------------------------------------------------------------
// Phase B — the registry walk
// ---------------------------------------------------------------------------

/**
 * Step 1 of the Phase B lock order (see `executeOrgMerge`): FOR KEY SHARE on
 * the partner's partner-owned groups as of this read. Not a complete set: a
 * group created after the read is not locked (the residual gap noted there).
 */
export async function lockMergePartnerGroupRows(partnerId: string): Promise<void> {
  const rows = await dbModule.db.execute<{ id: string }>(sql`
    SELECT id FROM device_groups
     WHERE org_id IS NULL AND partner_id = ${uuid(partnerId)}`);
  await acquirePartnerGroupRowLocks(rows.map(({ id }) => id));
}

/**
 * Step 1b of the Phase B lock order: the loser's Jobs, then its flows, the
 * order a conversion, switch and revert lock them in. The walk moves both
 * later. The survivor's Jobs that name an alert rule about to be combined are
 * locked with them: the walk rewrites those (orgMergeAlertRules.ts). Jobs FOR NO KEY UPDATE, the strength of that move and of a
 * conversion's lock, which lets a flow admission's KEY SHARE through; flows FOR
 * UPDATE, as the walk's flows executor takes them.
 */
export async function lockMergeJobAndFlowRows(loserOrgId: string, survivorOrgId: string): Promise<void> {
  await dbModule.db.execute(sql`
    SELECT id FROM automations
     WHERE org_id = ${uuid(loserOrgId)}
        OR (org_id = ${uuid(survivorOrgId)} AND ${automationNamesFoldedRule(loserOrgId, survivorOrgId)})
     ORDER BY created_at, id FOR NO KEY UPDATE`);
  await dbModule.db.execute(sql`
    SELECT id FROM flows WHERE org_id = ${uuid(loserOrgId)} ORDER BY created_at, id FOR UPDATE`);
}

/**
 * Step 1d of the Phase B lock order: the loser's software policies, at the
 * strength of the move that follows. A writer of the two default lists takes
 * them by name, not by id. The fence lets no new one in, but the drain is a time
 * and not a lock, so one that outlasts it is waited for at its own lock.
 */
export async function lockMergeSoftwarePolicies(loserOrgId: string): Promise<void> {
  await takeDefaultListsLock(dbModule.db, loserOrgId);
  await dbModule.db.execute(sql`SELECT id FROM software_policies WHERE org_id = ${uuid(loserOrgId)} ORDER BY id FOR NO KEY UPDATE`);
}

/**
 * Re-read both orgs inside the merge transaction, `FOR NO KEY UPDATE`, and re-assert
 * the pair is still mergeable (I2). Must run after the advisory locks and
 * before any row write.
 *
 * The survivor is locked because it is the one that was NEVER fenced — it
 * stays fully live and writable while the loser drains, so its status,
 * `deleted_at` and `partner_id` are all still mutable right up to this point.
 * `FOR NO KEY UPDATE` blocks concurrent row updates and deletion for the rest
 * of the transaction, so the check cannot be invalidated after it passes. It
 * permits FK KEY SHARE checks from an in-flight topology publisher whose site
 * state the merge must acquire next; FOR UPDATE would deadlock that publisher's
 * alias-audit insert against this transaction's state wait.
 *
 * The loser is re-checked differently: `validateMergePair` would reject it
 * (its status is now `merging`, deliberately), so it is asserted directly to
 * still be the row this merge fenced — `merging` and not yet soft-deleted.
 * That catches a concurrent second merge attempt or a sweeper unfence.
 */
export async function assertPairStillMergeable(
  loser: OrgMergeCandidate,
  survivor: OrgMergeCandidate,
): Promise<void> {
  const rows = (await dbModule.db.execute(sql`
    SELECT id, partner_id, name, type::text AS type, status::text AS status, deleted_at
      FROM organizations
     WHERE id IN (${uuid(loser.id)}, ${uuid(survivor.id)})
     ORDER BY id
     FOR NO KEY UPDATE`)) as unknown as Array<{
    id: string;
    partner_id: string;
    name: string;
    type: string;
    status: string;
    deleted_at: Date | null;
  }>;

  const freshLoser = rows.find((r) => r.id === loser.id);
  const freshSurvivor = rows.find((r) => r.id === survivor.id);
  if (!freshLoser || !freshSurvivor) {
    throw new MergeValidationError(
      'One of the organizations disappeared between validation and the merge transaction',
    );
  }

  if (freshLoser.status !== 'merging' || freshLoser.deleted_at) {
    throw new MergeValidationError(
      `Organization ${loser.id} is no longer fenced for this merge (status '${freshLoser.status}'`
      + `${freshLoser.deleted_at ? ', soft-deleted' : ''}) — another merge or a sweeper changed it`,
    );
  }
  if (freshLoser.partner_id !== survivor.partnerId) {
    throw new MergeValidationError('The organizations no longer belong to the same partner');
  }

  // Re-run the FULL pair validation against the survivor's live row, with the
  // loser presented at its pre-fence status so the shared predicate applies
  // unchanged rather than being partially re-implemented here.
  const reason = validateMergePair(
    { ...loser, status: 'active' },
    {
      id: freshSurvivor.id,
      partnerId: freshSurvivor.partner_id,
      name: freshSurvivor.name,
      type: freshSurvivor.type,
      status: freshSurvivor.status,
      deletedAt: freshSurvivor.deleted_at,
    },
  );
  if (reason) {
    throw new MergeValidationError(`${reason} (re-checked inside the merge transaction)`);
  }
  await assertNotBothHaveLiveHourBlock(loser.id, survivor.id);
  // An erasure that has begun checked this organization under its row lock, so
  // from here either it sees this merge or this merge sees it.
  await assertNoErasureHasBegun(loser.id, survivor.id);
}

async function exec(statement: SQL): Promise<number> {
  return extractRowCount(await dbModule.db.execute(statement));
}

async function scalarCount(statement: SQL): Promise<number> {
  const rows = (await dbModule.db.execute(statement)) as unknown as Array<{ n: number | string }>;
  return Number(rows[0]?.n ?? 0);
}

/**
 * A FRESH literal per call, never a shared constant. The engine does
 * `notes.push(...outcome.notes)` and consumers are free to keep the object;
 * one shared instance would let a single stray mutation leak into every
 * no-op table's outcome for the rest of the merge.
 */
const noOpOutcome = (): MergeTableOutcome => ({ moved: 0, dropped: 0, notes: [] });

/**
 * The registry walk runs TWICE, in these two phases, and the split is a
 * correctness requirement rather than a tidiness one.
 *
 * `resolve` runs every collision-resolution DELETE — and nothing else — while
 * every row is still under the loser. `move` then re-points whatever survived.
 *
 * Why they cannot be one pass: 97 of the merge's tables do NOT get their
 * `org_id` from their own policy at all. They get it from their parent, either
 * through an `(child_key, org_id) -> parent(id, org_id) ON UPDATE CASCADE` FK
 * or through `breeze_cascade_device_org_id()`. Postgres creates the *action*
 * trigger behind `ON UPDATE CASCADE` as NON-DEFERRABLE even when the
 * constraint itself is `DEFERRABLE INITIALLY DEFERRED` (only the *check*
 * triggers honour deferral), so `SET CONSTRAINTS ALL DEFERRED` does not hold
 * it back: the instant `UPDATE sites SET org_id = <survivor>` runs, every
 * `discovered_assets` row under that site is dragged into the survivor org —
 * including the ones whose `(org_id, ip_address)` duplicates a survivor row.
 * The child's own `repoint-dedupe` DELETE, which would have removed exactly
 * those, is still hundreds of tables away in a parents-first walk, so the
 * cascade raises 23505 and aborts the whole merge.
 *
 * Three tables sit in that trap today — `discovered_assets`,
 * `device_mtls_certificates` and `remediation_suggestions`, the only
 * cascade-re-tenanted children that are not plain repoints — and a shared
 * gateway IP or a duplicated remediation suggestion is enough to trigger it.
 * Hoisting the DELETEs makes the walk immune to it for any table, present or
 * future, without the engine needing to know which tables ride a cascade.
 *
 * `custom` executors run whole in the `move` phase by DEFAULT, because
 * splitting one means splitting a hand-written executor whose resolve and move
 * halves share local state (the role-conflict report, the array union). A
 * custom table that IS a cascade-re-tenanted child has no such choice, and
 * declares a resolve half in `CUSTOM_RESOLVE_EXECUTORS` instead —
 * `discovered_assets` is the one such table today: it became `custom` when the
 * final review found its dedupe DELETE aborts on `snmp_devices` /
 * `network_monitors` / `unifi_*` children, and it still rides `sites`'
 * ON UPDATE CASCADE, so its collision resolution still has to be hoisted.
 */
export type MergePolicyPhase = 'resolve' | 'move';

/**
 * Execute one table's merge policy for one phase. Must be called inside the
 * Phase-B transaction. Throws on an unknown policy kind — a registry that
 * grows a new kind must fail loudly here rather than silently stranding a
 * table's rows under the dead loser org.
 */
export async function runPolicy(
  table: string,
  policy: OrgMergePolicy,
  loserOrgId: string,
  survivorOrgId: string,
  phase: MergePolicyPhase,
): Promise<MergeTableOutcome> {
  switch (policy.kind) {
    // No-ops, each for a documented reason (see the registry's notes):
    // the loser shell itself, append-only tables that die with it, tables
    // whose org_id arrives via an ON UPDATE CASCADE FK or a trigger, and
    // tables with no org_id whose rows travel with their repointed parent.
    case 'loser-shell':
    case 'leave-for-erasure':
    case 'derived':
    case 'follows-parent':
      return noOpOutcome();

    case 'repoint':
      return phase === 'move'
        ? { moved: await exec(buildRepoint(table, loserOrgId, survivorOrgId)), dropped: 0, notes: [] }
        : noOpOutcome();

    case 'keep-survivor': {
      if (DROP_LOSER_OVERRIDE_SETTINGS_TABLES.has(table)) {
        return phase === 'resolve'
          ? { moved: 0, dropped: await exec(sql`DELETE FROM ${sql.identifier(table)} WHERE org_id=${uuid(loserOrgId)}`), notes: [] }
          : noOpOutcome();
      }

      const [del, repoint] = buildKeepSurvivor(table, loserOrgId, survivorOrgId) as [SQL, SQL];
      return phase === 'resolve'
        ? { moved: 0, dropped: await exec(del), notes: [] }
        : { moved: await exec(repoint), dropped: 0, notes: [] };
    }

    case 'repoint-dedupe': {
      const [del, repoint] = buildRepointDedupe(
        table,
        policy.key,
        policy.keyWhere,
        loserOrgId,
        survivorOrgId,
      ) as [SQL, SQL];
      return phase === 'resolve'
        ? { moved: 0, dropped: await exec(del), notes: [] }
        : { moved: await exec(repoint), dropped: 0, notes: [] };
    }

    case 'custom': {
      if (phase === 'resolve') {
        // Almost every custom executor runs whole in `move`. The exception is a
        // custom table that is itself a cascade-re-tenanted child (today:
        // `discovered_assets` via `sites`), whose collisions MUST be resolved
        // before its parent's UPDATE drags them into the survivor — the same
        // reason the generic dedupe DELETEs are hoisted. Such a table declares a
        // resolve half in CUSTOM_RESOLVE_EXECUTORS; everything else no-ops here.
        const resolver = CUSTOM_RESOLVE_EXECUTORS[table];
        return resolver ? resolver(loserOrgId, survivorOrgId) : noOpOutcome();
      }
      const executor = CUSTOM_EXECUTORS[table];
      if (!executor) {
        throw new Error(
          `[orgMerge] table '${table}' is classified 'custom' (${policy.note}) but has no executor in orgMergeCustomExecutors.ts`,
        );
      }
      return executor(loserOrgId, survivorOrgId);
    }

    case 'blocks-merge': {
      const rows = await scalarCount(mergeBlockerCount(table, loserOrgId));
      if (rows > 0) throw new OrgMergeBlockedError([{ table, loserRows: rows }]);
      if (table === 'invoice_collection_attempts' && phase === 'move') {
        return CUSTOM_EXECUTORS.invoice_collection_attempts!(loserOrgId, survivorOrgId);
      }
      return noOpOutcome();
    }

    case 'epoch-frozen': {
      // Non-mutating: the rows stay at the loser's org and epoch (held shell).
      // Re-check the refusal in the walk too — fail-closed, same predicate as
      // the pre-walk (the transfer mode is re-read in this transaction).
      const pamTransfer = await self.resolveMergePamTransfer();
      const rows = await scalarCount(mergeBlockerCount(table, loserOrgId, pamTransfer));
      if (rows > 0) throw new OrgMergeBlockedError([{ table, loserRows: rows }], 'blocks_merge', pamTransfer);
      return noOpOutcome();
    }

    default: {
      const unreachable: never = policy;
      throw new Error(
        `[orgMerge] unknown merge policy kind for table '${table}': ${JSON.stringify(unreachable)}`,
      );
    }
  }
}

/**
 * Fixups for references that no `org_id` UPDATE can reach: an org id embedded
 * in an array column, and a polymorphic `target_id` with no FK.
 *
 * Exported so the integration suite drives the real statements rather than a
 * hand-copied transcription of them, which is how a "covered" fixup silently
 * stops matching what production runs.
 */
export async function runPostPassFixups(
  loserOrgId: string,
  survivorOrgId: string,
  partnerId: string,
): Promise<{ moved: number; dropped: number }> {
  // partner_users.org_ids is a uuid[] scoping list. array_replace swaps the
  // loser for the survivor; the unnest/array_agg pass then collapses the
  // duplicate a staffer who already had BOTH orgs would otherwise end up with.
  const partnerUsersFixed = await exec(sql`
    UPDATE partner_users
       SET org_ids = (
             SELECT array_agg(DISTINCT u.x)
               FROM unnest(array_replace(org_ids, ${uuid(loserOrgId)}, ${uuid(survivorOrgId)})) AS u(x)
           )
     WHERE partner_id = ${uuid(partnerId)}
       AND ${uuid(loserOrgId)} = ANY(org_ids)`);

  // config_policy_assignments has no org_id (it is keyed by a polymorphic
  // level/target_id pair) so the registry never sees it, but an
  // organization-level assignment targeting the loser must follow it. Unique
  // key is config_assignments_unique (config_policy_id, level, target_id):
  // drop the loser-target row when the same policy is already assigned to the
  // survivor, then repoint the rest.
  const assignmentsDropped = await exec(sql`
    DELETE FROM config_policy_assignments AS a
     WHERE a.level = 'organization'
       AND a.target_id = ${uuid(loserOrgId)}
       AND EXISTS (
         SELECT 1 FROM config_policy_assignments AS b
          WHERE b.config_policy_id = a.config_policy_id
            AND b.level = 'organization'
            AND b.target_id = ${uuid(survivorOrgId)}
       )`);
  const assignmentsMoved = await exec(sql`
    UPDATE config_policy_assignments
       SET target_id = ${uuid(survivorOrgId)}
     WHERE level = 'organization'
       AND target_id = ${uuid(loserOrgId)}`);
  // The survivor's own devices can get another patch policy from these. The ones that
  // move are marked by a trigger when their organization changes.
  if (assignmentsMoved > 0) schedulePatchComplianceMarks({ kind: 'policy-owner', owner: { orgId: survivorOrgId } });

  // accounting_entity_mappings (QuickBooks Phase B) is polymorphic the same way
  // config_policy_assignments is — (breeze_entity_type, breeze_entity_id), no
  // org_id column, no FK — so the registry never classifies it and the walk
  // (which iterates topologicalCascadeOrder(), i.e. org_id tables only) never
  // reaches it. Here is the only place an org merge can act on it.
  //
  // DELETED, not repointed. A repoint would collide with
  // `accounting_entity_mappings_breeze_uniq` whenever the survivor already has
  // its own mapping, and — worse — a surviving loser row keeps its claim on a
  // real QuickBooks Customer: `listMappingProposals` filters every claimed
  // remote id out of the candidate pool, the survivor's backfill INSERT is
  // swallowed by `onConflictDoNothing` against
  // `accounting_entity_mappings_remote_uniq`, and a manual confirm 409s
  // forever, with the offending row invisible in the UI because its org is
  // gone. Dropping it lets the survivor reconcile fresh against QuickBooks on
  // the next proposal load, which is the recoverable state.
  //
  // Only 'org' rows are keyed by an organization id ('catalog_item' rows are
  // partner-scoped and must survive).
  const accountingMappingsDropped = await exec(sql`
    DELETE FROM accounting_entity_mappings
     WHERE breeze_entity_type = 'org'
       AND breeze_entity_id = ${uuid(loserOrgId)}`);

  // Phase C's 'invoice'/'payment' rows need NO org-keyed drop here: invoices
  // and invoice_payments are both plain entries in REPOINT_TABLES
  // (orgMergeRegistry.ts), so the registry walk (which runs BEFORE this
  // post-pass fixup — see executeOrgMerge) already repointed the loser's
  // invoices/payments onto the survivor's org_id in place, same row id. The
  // mapping's (breeze_entity_type, breeze_entity_id) pair is keyed on that
  // unchanged id, so it stays valid without any action here.
  //
  // What this DOES need to guard is a mapping row that has gone orphaned —
  // its invoice or payment deleted through some other path (not by this
  // merge; nothing in the merge engine deletes invoices — see voidPayment in
  // invoiceService.ts and the full-refund arm in stripeReversalState.ts for
  // where a payment mapping COULD orphan once Phase D writes 'payment' rows).
  // A stale orphan would sit invisible in the UI forever, so sweep both
  // entity types the same defensive way.
  //
  // Scoped to THIS merge's partner: accounting_entity_mappings is
  // partner-axis (the row still carries partner_id even once its org is
  // gone — an orphan belongs to no ORG, not to no PARTNER), so an unscoped
  // sweep would fold another partner's orphans into this merge's dropped
  // count and delete rows this merge has no business touching. The scope
  // also lets both DELETEs ride accounting_entity_mappings_partner_status_idx
  // instead of a whole-table scan.
  const orphanInvoiceMappingsDropped = await exec(sql`
    DELETE FROM accounting_entity_mappings m
     WHERE m.partner_id = ${uuid(partnerId)}
       AND m.breeze_entity_type = 'invoice'
       AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.id = m.breeze_entity_id)`);
  //
  // The payment sweep EXCLUDES a row that still owes QuickBooks a delete
  // (`pending_op = 'delete'`, Phase D2). Such a row is orphaned by
  // construction — the void or full refund that flipped it deleted the
  // `invoice_payments` row in the same transaction — so an unqualified sweep
  // hit every in-flight owed delete for the WHOLE partner, not just this
  // merge's, and discarded a QuickBooks removal Breeze had promised. Nothing
  // could recreate them either: the `entity_partner_guard` trigger refuses an
  // INSERT whose payment row is gone. `deletePaymentInAccounting` removes them
  // itself once QuickBooks confirms, or drops them loudly after
  // PAYMENT_DELETE_UNRESOLVED_GRACE_MS, so they are bounded in time; the count
  // left behind is logged.
  const orphanPaymentMappingsDropped = await exec(sql`
    DELETE FROM accounting_entity_mappings m
     WHERE m.partner_id = ${uuid(partnerId)}
       AND m.breeze_entity_type = 'payment'
       AND m.pending_op IS DISTINCT FROM 'delete'
       AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.id = m.breeze_entity_id)`);
  const owedPaymentDeletesKept = await scalarCount(sql`
    SELECT count(*)::int AS n FROM accounting_entity_mappings m
     WHERE m.partner_id = ${uuid(partnerId)}
       AND m.breeze_entity_type = 'payment'
       AND m.pending_op = 'delete'
       AND NOT EXISTS (SELECT 1 FROM invoice_payments p WHERE p.id = m.breeze_entity_id)`);
  if (owedPaymentDeletesKept > 0) {
    console.warn(
      `[orgMerge] partner=${partnerId}: kept ${owedPaymentDeletesKept} accounting_entity_mappings row(s) `
      + 'that still owe QuickBooks a payment delete; the delete worker removes them once QuickBooks confirms',
    );
  }

  return {
    moved: partnerUsersFixed + assignmentsMoved,
    dropped:
      assignmentsDropped +
      accountingMappingsDropped +
      orphanInvoiceMappingsDropped +
      orphanPaymentMappingsDropped,
  };
}

interface DuplicateReport {
  duplicatePortalEmails: Array<{ email: string; count: number }>;
  duplicateExternalLinkSystems: Array<{ system: string; count: number }>;
}

/**
 * Duplicates an operator has to resolve by hand. Called with `[survivor]`
 * after a merge commits, and with `[loser, survivor]` from the preview to
 * predict the same state beforehand.
 */
export async function collectDuplicates(orgIds: string[]): Promise<DuplicateReport> {
  const ids = sql.join(orgIds.map(uuid), sql`, `);
  const portal = (await dbModule.db.execute(sql`
    SELECT lower(email) AS email, count(*)::int AS n
      FROM portal_users
     WHERE org_id IN (${ids})
     GROUP BY 1
    HAVING count(*) > 1
     ORDER BY 1`)) as unknown as Array<{ email: string; n: number }>;
  const links = (await dbModule.db.execute(sql`
    SELECT system, count(*)::int AS n
      FROM organization_external_links
     WHERE org_id IN (${ids})
     GROUP BY 1
    HAVING count(*) > 1
     ORDER BY 1`)) as unknown as Array<{ system: string; n: number }>;
  return {
    duplicatePortalEmails: portal.map((r) => ({ email: r.email, count: Number(r.n) })),
    duplicateExternalLinkSystems: links.map((r) => ({ system: r.system, count: Number(r.n) })),
  };
}

export interface MergeWarningInput extends DuplicateReport {
  connectionDrops: Array<{ table: string; dropped: number }>;
  /** Free-form notes from the custom executors (demotions, deactivations, folds). */
  notes: string[];
}

/** Pure shaping of the operator-review warning list. */
export function buildMergeWarnings(input: MergeWarningInput): string[] {
  const warnings: string[] = [];
  for (const { email, count } of input.duplicatePortalEmails) {
    warnings.push(
      `duplicate portal_users email under the survivor: '${email}' now has ${count} portal logins — merge or disable the extras before re-inviting`,
    );
  }
  for (const { system, count } of input.duplicateExternalLinkSystems) {
    warnings.push(
      `duplicate organization_external_links system under the survivor: '${system}' now has ${count} links — a re-import may bind to the wrong external record`,
    );
  }
  for (const { table, dropped } of input.connectionDrops) {
    if (dropped <= 0) continue;
    warnings.push(
      `discarded ${dropped} third-party integration connection from ${table} (the survivor's connection was kept) — re-authorize under the surviving organization if the discarded one was the live tenant`,
    );
  }
  warnings.push(...input.notes);
  return warnings;
}

/**
 * The parents-first table walk both the merge transaction and the preview
 * use: `topologicalCascadeOrder()` (children-before-parents, i.e. erasure
 * order) reversed, then corrected so the ticket child tables land in the
 * SAME relative order the ticket/device org-move axes lock them in
 * (#4748) — see `applyTicketChildLockOrder` for why the correction is
 * necessary and why it's always FK-safe to apply here.
 */
async function getOrgMergeWalkOrder(): Promise<string[]> {
  return applyTicketChildLockOrder([...(await topologicalCascadeOrder())].reverse());
}

// ---------------------------------------------------------------------------
// Execute
// ---------------------------------------------------------------------------

/**
 * Must run in Phase B after the export locks and assertPairStillMergeable.
 * `survivorOrgId` keys the pair checks (`entra_tenant_conflict`); the engine
 * always passes it, after it has taken both orgs' per-org portal Entra locks.
 */
export async function assertMergeIsolationSafe(orgId: string, pamTransfer: boolean, survivorOrgId?: string): Promise<void> {
  // Existing org NO KEY UPDATE is compatible with start's FK KEY SHARE. Never
  // upgrade it: wait on devices (id order), then read committed episodes. The
  // already-held export org lock blocks the devices INSERT trigger from committing,
  // so no new device can become visible to a start after this scan.
  await dbModule.db.execute(sql`SELECT id FROM devices WHERE org_id = ${uuid(orgId)} ORDER BY id FOR NO KEY UPDATE`);
  const blockers = await self.collectMergeBlockers(orgId, pamTransfer, survivorOrgId);
  if (blockers.length > 0) throw new OrgMergeBlockedError(blockers, 'blocks_merge', pamTransfer);
}

/**
 * W05 (#8144): drop both orgs' agent hot-path cache entries on every API
 * instance. A merge re-points automation_policies (policy probe), devices and
 * unifi_collectors from the loser to the survivor, and keeps the survivor's
 * pam_org_config, so per-org values cached for either org can be wrong after
 * it. Call INSIDE the merge transaction: `invalidateAroundCommit` drops locally
 * now and publishes cluster-wide only once that transaction commits.
 */
export function invalidateMergedOrgHotPathCaches(loserId: string, survivorId: string): void {
  for (const orgId of [loserId, survivorId]) {
    invalidateAgentOrgSettingsCaches(orgId);
    invalidateOrgPolicyProbeCache(orgId);
    invalidateOrgPamFallbackCache(orgId);
  }
  // Keys are `${orgId}:${deviceId}`; the merge turns loser keys into survivor keys.
  agentCollectorAbsenceCache.invalidateAroundCommit();
}

export async function executeOrgMerge(input: ExecuteOrgMergeInput): Promise<OrgMergeResult> {
  const { loser, survivor } = await self.loadAndValidate(input);

  // blocks-merge refusal BEFORE the fence: a merge that can never succeed
  // must not close agent sockets, bump auth epochs, or drain the loser. The
  // in-transaction recheck below is the authoritative copy of this check.
  //
  // This call site must supply its own db-access context: collectMergeBlockers
  // itself stays context-agnostic (runPolicy's in-tx usage and Phase B's
  // recheck run it on the live transaction connection), so without wrapping
  // here it runs on the bare `breeze_app` pool with `breeze_current_scope()
  // = 'none'`, which forces RLS on the pam tables and silently returns zero
  // rows — the refusal never fires.
  const { preFenceBlockers, preFencePamTransfer } = await dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () => {
      const transfer = await self.resolveMergePamTransfer();
      return {
        preFenceBlockers: await self.collectMergeBlockers(loser.id, transfer, survivor.id),
        preFencePamTransfer: transfer,
      };
    }),
  );
  // Held-lineage depth (PAM ownership epochs W5): refused pre-fence too, and
  // re-checked inside Phase B below.
  const preFenceDepthRefusal = preFenceBlockers.length > 0
    ? null
    : await dbModule.runOutsideDbContext(() =>
      dbModule.withSystemDbAccessContext(() => self.assertMergeLineageDepth(loser.id, survivor.id)),
    ).then(() => null, (err: unknown) => {
      if (err instanceof OrgMergeBlockedError) return err;
      throw err;
    });
  if (preFenceBlockers.length > 0 || preFenceDepthRefusal) {
    const blocked = preFenceDepthRefusal
      ?? new OrgMergeBlockedError(preFenceBlockers, 'blocks_merge', preFencePamTransfer);
    await self.writeMergeAudit(input, {
      action: 'org.merge.failed',
      result: 'failure',
      details: {
        loserOrgId: loser.id,
        loserOrgName: loser.name,
        survivorOrgId: survivor.id,
        error: blocked.message,
        reason: blocked.reason,
        blockers: preFenceBlockers,
      },
    });
    throw blocked;
  }

  await self.fenceLoser(loser);

  let foldedAlertRules: FoldedAlertRule[] = [];
  let result: OrgMergeResult;
  try {
    result = await dbModule.runOutsideDbContext(() =>
      dbModule.withSystemDbAccessContext(async () => {
        // Phase B lock order (#10692):
        // 0. Both orgs' per-org portal Entra locks, id-ascending
        //    (lockPortalEntraOrgMappings, portal registration W4 D8 / OD7).
        //    The entra_tenant_conflict recheck below locks the EXISTING
        //    mapping rows. This lock covers the absent ones: a tenant proof or
        //    the AI for Office PUT takes it before it creates either org's
        //    mapping, so neither can add a survivor mapping between the recheck
        //    and the keep-survivor walk. It is taken first, while this
        //    transaction holds no other lock. Those writers take only their
        //    per-tenant lock before it, which the merge never takes. So none of
        //    them can wait on this lock while holding something the merge needs.
        // 1. All of the partner's partner-owned group rows FOR KEY SHARE,
        //    id-ascending via acquirePartnerGroupRowLocks. The deferred
        //    membership owner check takes KEY SHARE on the group at COMMIT,
        //    i.e. after the export locks, while a partner-group delete
        //    (deleteDeviceGroup) takes FOR UPDATE on the group THEN the export
        //    locks. Taking the row here first makes the two orders agree. The
        //    W2b evaluators (partnerGroupEvaluation.ts / groupMembership.ts)
        //    also take the group row before the export lock; their KEY SHARE
        //    never conflicts with ours. Every partner group is locked, not just
        //    those with loser memberships: the membership set is only stable
        //    under the export locks, which come after. The cost is that a
        //    delete (or owner change) of any of the partner's groups queues
        //    behind the merge.
        // 1b. The loser's Job rows and the survivor's that name a combined alert
        //    rule, then the loser's flow rows (lockMergeJobAndFlowRows,
        //    #12444). A Job edit, and a flow enable, disable, pause or draft
        //    save, locks its row and then, through the export triggers, the
        //    export locks; a conversion locks the Job, takes the export locks
        //    with its draft, and a switch locks Job then flow. The walk needs
        //    those rows after step 2.
        // 1c. The partner's flow slug lock (lockFlowSlugsForPartner), after the
        //    flow rows as in enable and switch. A draft create or conversion in
        //    ANY of the partner's orgs, the survivor included, takes it, inserts
        //    its slug and only then takes the export locks. Under step 2 the
        //    merge could not see that slug and would wait for it in the walk.
        //    With this lock no such slug is in flight, and none is added before
        //    the merge ends.
        // 1d. The lock of the loser's default software lists, then its software
        //    policies (lockMergeSoftwarePolicies, #15435).
        //    The software remediation job holds its policy FOR SHARE and then
        //    locks the device; "keep removing" takes the two in that order too.
        //    The walk moves both, the devices (step 4) first.
        // 2. Both orgs' exclusive partner-export locks, UUID-ascending:
        //    breeze_partner_export_lock_orgs_exclusive raises P0001 on
        //    out-of-order acquisition (migrations/2026-07-22-partner-export-lock-
        //    upgrade-hardening.sql). Taken before any row write so the export
        //    triggers' lock hierarchy cannot deadlock against us mid-merge.
        // 3. Both org rows FOR NO KEY UPDATE in assertPairStillMergeable.
        // 4. Source devices FOR NO KEY UPDATE, in id order, then isolation
        //    blockers. Keep step 3 compatible with starts' org FK KEY SHARE.
        // 5. Registry walk and ticket child row locks (getOrgMergeWalkOrder /
        //    applyTicketChildLockOrder), then deferred triggers at COMMIT,
        //    including the membership owner check's KEY SHARE held since 1.
        //
        // NOTE: step 2 also takes the partner's SHARED export lock, which is
        // exactly why `organizations` itself is NOT written in this
        // transaction — see `stampTerminalShell`.
        //
        // Residual gap: a partner group CREATED after step 1's read is not
        // locked. It matters only if a membership writer (evaluator or manual
        // assign) gives it a loser-org membership before step 2 is granted,
        // including any time spent waiting on the export lock, and the group is
        // then deleted before this merge commits. That can still 40P01;
        // Postgres aborts one side. If it is the merge, it rolls back and
        // unfences as for any Phase B failure; if it is the delete, the caller
        // sees 40P01.
        // Portal registration W5 (#11382, plan D3): exempt this transaction's
        // customer_email_domains repoint from the clear-on-repoint trigger, so
        // a verified domain keeps its verification across the merge (same
        // partner, same customer). Transaction-local; ends with Phase B. If
        // Phase B ever splits into two transactions, set it in each.
        // #12490: the same flag defers the configuration-assignment owner
        // check to COMMIT. The walk moves configuration_policies and their
        // site/group/device targets in separate statements, so an org-owned
        // policy and its target sit in different orgs between them. The
        // config_policy_assignment_owner_row_check constraint triggers
        // re-validate every moved row at commit, after runPostPassFixups has
        // re-pointed organization-level assignments (migration
        // 2027-01-29-120000-config-assignment-owner-check-deferred-in-org-merge.sql).
        // orgMergeGucContract.test.ts pins that only this file sets it.
        await dbModule.db.execute(sql`SELECT set_config('breeze.org_merge', 'on', true)`);
        await lockPortalEntraOrgMappings([loser.id, survivor.id]);
        await self.lockMergePartnerGroupRows(input.partnerId);
        await self.lockMergeJobAndFlowRows(loser.id, survivor.id);
        await lockFlowSlugsForPartner(input.partnerId);
        await self.lockMergeSoftwarePolicies(loser.id);
        const locked = [loser.id, survivor.id].sort();
        await dbModule.db.execute(
          sql`SELECT public.breeze_partner_export_lock_orgs_exclusive(ARRAY[${sql.join(
            locked.map(uuid),
            sql`, `,
          )}]::uuid[])`,
        );
        // TOCTOU close-out. `loadAndValidate` ran BEFORE the fence, the drain
        // and the lock wait — a window of 30s+ in which the survivor could
        // have been suspended, archived, soft-deleted or moved to another
        // partner. Nothing fences the SURVIVOR (it stays live and writable by
        // design), so its state must be re-read here, under the advisory lock
        // and FOR NO KEY UPDATE, and re-validated. Merging into a suspended or
        // deleted org would strand the loser's whole dataset somewhere the
        // partner can no longer reach.
        await self.assertPairStillMergeable(loser, survivor);
        // 3b. The loser's live enrollment keys and the parent keys of its live
        //     installer tokens, FOR NO KEY UPDATE in id order (the first step
        //     of expireEnrollmentCredentialsForOrgIds, which the walk's
        //     enrollment_keys executor runs later). An installer redemption
        //     holds its parent key FOR SHARE and then locks its site through
        //     the child key's foreign key; the walk moves sites long before it
        //     reaches enrollment_keys. Taking the parent keys here, before any
        //     site or device row, makes the merge wait for such a redemption
        //     instead of deadlocking with it.
        await lockEnrollmentCredentialsForOrgIds([loser.id]);

        // Wave 1 made every composite FK referencing an org_id column
        // DEFERRABLE; deferring them lets parent and child org_id move in
        // separate statements without a mid-transaction FK violation.
        await dbModule.db.execute(sql`SET CONSTRAINTS ALL DEFERRED`);

        // TOCTOU recheck of the blocks-merge refusal, inside the transaction
        // and BEFORE the walk — parents-first order repoints `devices` early,
        // and devices_pam_history_move_guard would abort mid-walk with a raw
        // 23514 instead of this typed refusal.
        //
        // PAM ownership epochs W6 (#8208): the transfer mode is re-read here and
        // armed as transaction-local GUCs before any devices row moves — the
        // epoch cause (org_merge) labels each new survivor epoch and lets the
        // devices restamp trigger carry un-actuated elevation requests; the
        // transfer opt-in lets devices_pam_history_move_guard accept closed
        // actuations. Armed always (cause) — with transfer off the guard keeps
        // refusing any PAM history, which the recheck below already enforces.
        const pamTransfer = await self.resolveMergePamTransfer();
        await armOwnershipChange(dbModule.db, 'org_merge', pamTransfer);
        await self.assertMergeIsolationSafe(loser.id, pamTransfer, survivor.id);
        await self.assertMergeLineageDepth(loser.id, survivor.id);

        const topologyMerge = await prepareTopologyOrgMerge(loser.id, survivor.id);

        // Capture before the device cascade can re-home its tickets. Eligibility
        // must wait until the whole walk has also moved membership/site grants.
        const assignedTickets = await dbModule.db.execute(sql`
          SELECT id FROM tickets WHERE org_id = ${uuid(loser.id)} AND assigned_to IS NOT NULL
        `) as unknown as Array<{ id: string }>;

        // Caller verification (#6354): snapshot loser contacts before `contacts`
        // repoints so the post-pass grant revocation can still find them.
        const callerContactIds = await captureLoserContacts(loser.id);

        const policies = getOrgMergePolicies();
        // topologicalCascadeOrder is children-before-parents (erasure order);
        // reversed it is parents-first, with `organizations` (loser-shell,
        // a no-op) leading. getOrgMergeWalkOrder() then corrects the ticket
        // child tables' relative order to match the movers' lock order
        // (#4748) — see its doc comment.
        const order = await getOrgMergeWalkOrder();

        const summary: Record<string, OrgMergeCounts> = {};
        const notes: string[] = [];
        const connectionDrops: Array<{ table: string; dropped: number }> = [];

        // #13217: the loser's ticket-scoped intents stay with the loser while
        // their tickets repoint, so clear their ticket pointer before any
        // table moves. See orgMergeIntentScope.ts.
        const intentScopes = await detachLoserTicketScopedIntents(loser.id);
        notes.push(...intentScopes.notes);

        // Two passes, `resolve` before `move` — see MergePolicyPhase for why
        // one pass is not merely slower but wrong.
        for (const phase of ['resolve', 'move'] as const) {
          if (phase === 'move') {
            // Policies and what they name move together, ahead of the walk,
            // which then finds none of these rows left (LINKED_POLICY_TABLES).
            const linked = await dbModule.db.execute(buildLinkedPolicyRepoint(loser.id, survivor.id)) as unknown as Array<{ name: string; moved: number }>;
            for (const { name, moved } of linked) {
              if (moved > 0) summary[name] = { moved, dropped: summary[name]?.dropped ?? 0 };
            }
          }
          for (const table of order) {
            const policy = policies.get(table);
            if (!policy) {
              throw new Error(
                `[orgMerge] no merge policy registered for '${table}' — add one to orgMergeRegistry.ts (the registry has no default)`,
              );
            }
            const outcome = await self.runPolicy(table, policy, loser.id, survivor.id, phase);
            if (outcome.moved > 0 || outcome.dropped > 0) {
              const running = summary[table] ?? { moved: 0, dropped: 0 };
              summary[table] = {
                moved: running.moved + outcome.moved,
                dropped: running.dropped + outcome.dropped,
              };
            }
            notes.push(...outcome.notes);
            if (outcome.foldedAlertRules) foldedAlertRules = outcome.foldedAlertRules;
            if (INTEGRATION_CONNECTION_TABLES.includes(table) && outcome.dropped > 0) {
              connectionDrops.push({ table, dropped: outcome.dropped });
            }
          }
        }

        await finishBindingMerge(callerContactIds, survivor.id);

        const fixups = await self.runPostPassFixups(loser.id, survivor.id, input.partnerId);
        if (fixups.moved > 0 || fixups.dropped > 0) {
          summary[POST_PASS_FIXUPS_SUMMARY_KEY] = fixups;
        }
        const topology = await finalizeTopologyOrgMerge(loser.id, survivor.id, topologyMerge.siteIds);

        for (const ticket of assignedTickets) {
          await revalidateTicketAssignee(ticket.id, { kind: 'user' as const, userId: input.performedBy });
        }

        const warnings = self.buildMergeWarnings({
          ...(await self.collectDuplicates([survivor.id])),
          connectionDrops,
          notes,
        });

        const eventSummary: OrgMergeEventSummary = {
          tables: summary, warnings, topology, ...(foldedAlertRules.length > 0 ? { foldedAlertRules } : {}),
        };
        const [event] = await dbModule.db
          .insert(orgMergeEvents)
          .values({
            partnerId: input.partnerId,
            loserOrgId: loser.id,
            loserOrgName: loser.name,
            survivorOrgId: survivor.id,
            actorUserId: input.performedBy,
            summary: eventSummary,
            // The time of this insert, not of the start of the transaction: an
            // erasure confirmed in between must see that the merge came after it
            // (adminErasureRefusal in orgJobRequests.ts).
            createdAt: sql`clock_timestamp()`,
          })
          .returning({ id: orgMergeEvents.id });
        if (!event) throw new Error('[orgMerge] org_merge_events insert returned no row');

        // Evidence hold (PAM ownership epochs W5): AFTER the walk, so rows a
        // policy repointed to the survivor do not count, and after the event
        // insert, which the hold references. Same transaction: a merge that
        // leaves PAM evidence behind can never commit without its hold.
        const evidenceHold = await self.writeMergeEvidenceHold({
          loserOrgId: loser.id,
          survivorOrgId: survivor.id,
          partnerId: input.partnerId,
          mergeEventId: event.id,
        });

        // W05 (#8144): last, after every repoint. Inside this transaction, so
        // each cache's cluster publish runs only if the merge commits.
        self.invalidateMergedOrgHotPathCaches(loser.id, survivor.id);

        return { ...eventSummary, summary, mergeEventId: event.id, evidenceHold };
      }),
    );
  } catch (caught) {
    // The device trigger is the TOCTOU backstop for the PAM refusal (spec §9):
    // an actuation created after the in-transaction recheck makes the devices
    // repoint raise 23514. Surface it as the typed refusal, never the raw
    // constraint error.
    const typed = typedPamMergeRefusal(caught);
    if (typed) {
      const node = pgErrorNode(caught);
      console.warn(
        `[orgMerge] PAM move guard refused the devices repoint of org ${loser.id} mid-walk (an actuation appeared after the recheck): `
        + `${node?.message ?? 'no message'}${node?.detail ? ` — ${node.detail}` : ''}`,
      );
    }
    const err = typed ?? caught;
    // Order matters: restore the org first (that is what unblocks the
    // partner), then record. Neither cleanup step may mask the original
    // failure, which is the thing the caller and the job must see.
    try {
      await self.unfenceLoser(loser);
    } catch (unfenceErr) {
      console.error(`[orgMerge] failed to unfence org ${loser.id} after a failed merge:`, unfenceErr);
    }
    await self.writeMergeAudit(input, {
      action: 'org.merge.failed',
      result: 'failure',
      details: {
        loserOrgId: loser.id,
        loserOrgName: loser.name,
        survivorOrgId: survivor.id,
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof OrgMergeBlockedError ? { reason: err.reason, blockerCodes: err.blockerCodes } : {}),
        ...(typed ? { observedVia: 'device_trigger_backstop' } : {}),
      },
    });
    throw err;
  }

  // Phase B is committed and irreversible from here — never unfence past this
  // point, whatever the stamp does.
  //
  // The merge repointed groups and devices without a whole-group evaluation,
  // so end what was recorded about either org's status groups (#13956): the
  // survivor may now hold the loser's status groups, and a queued status job
  // still carries the loser's org id. Never throws.
  await Promise.all([
    invalidateStatusGroupPresence(loser.id),
    invalidateStatusGroupPresence(survivor.id),
  ]);
  await self.stampTerminalShell(input, loser);
  await carryFoldedRuleCooldowns(foldedAlertRules);
  const left = await followFoldedAlertRules({ partnerId: input.partnerId, survivorOrgId: survivor.id, rules: foldedAlertRules });
  if (left.length > 0) {
    result.warnings.push(
      `settings: these still name an alert rule that was combined: ${left.join(', ')} — Breeze keeps trying for a day`,
    );
  }

  return result;
}

/**
 * Stamp the merged-away org as a terminal shell — `deleted_at` set, `status`
 * deliberately left `merging` so the Task-4 sweeper can tell "merge committed,
 * erasure pending" apart from "fence set, job died".
 *
 * IN ITS OWN TRANSACTION, and that is forced by the schema rather than chosen.
 * `organizations` carries the statement trigger
 * `breeze_partner_export_organizations_update`, which takes the partner's
 * EXCLUSIVE export lock. Phase B necessarily holds that partner's SHARED
 * export lock long before it could reach this write: `breeze_partner_export_
 * lock_orgs_exclusive` takes it, and so does every `sites`/`devices` UPDATE
 * trigger in the walk. `breeze_partner_export_lock_partners_exclusive` REFUSES
 * a shared -> exclusive upgrade ('partner export shared partner lock keys
 * cannot be upgraded to exclusive', P0001, migrations/2026-07-22-partner-
 * export-lock-upgrade-hardening.sql), so writing `organizations` inside Phase B
 * aborted EVERY merge after the entire re-tenant had already run.
 *
 * Nor can it simply be hoisted to the front of Phase B: the trigger then locks
 * the loser org first and pins `partner_export_org_lock_max` to it, and the
 * walk's next `sites` UPDATE fails 'organization locks must be acquired in
 * ascending UUID order' whenever the survivor's uuid sorts BELOW the loser's —
 * half of all merges, decided by nothing but `gen_random_uuid()`. Acquiring the
 * exclusive partner lock up front is not open to us either: EXECUTE on that
 * helper is revoked from PUBLIC and held by the schema owner, so the
 * SECURITY DEFINER export triggers are the only callers. `tenantCascade` hit
 * the same wall and answers it the same way — it deletes the `organizations`
 * row in a transaction of its own.
 *
 * Retried a few times: the statement is a single idempotent row UPDATE guarded
 * by `deleted_at IS NULL`, so re-running it is free, and the failures worth
 * surviving here (a connection reset, a momentary pool exhaustion between two
 * transactions) are exactly the transient kind a short backoff clears.
 *
 * Never throws. Phase B has already committed, so reporting failure here would
 * make the job treat a durable, successful merge as a failed one. A stamp
 * failure is recorded as its own audit and leaves the loser at
 * `status='merging'` with `deleted_at IS NULL` — visibly wrong, still empty,
 * and picked up by the offboarding sweeper's case 3, which stamps it and hands
 * it to erasure (`tenantOffboarding.ts`). That sweeper case is why the
 * `org_merge_events` row written inside Phase B matters: it is the only thing
 * distinguishing this state from "fence set, job died", which must be UNFENCED
 * rather than stamped.
 */
const STAMP_ATTEMPTS = 3;
const STAMP_RETRY_BASE_MS = 100;

export async function stampTerminalShell(
  input: ExecuteOrgMergeInput,
  loser: OrgMergeCandidate,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= STAMP_ATTEMPTS; attempt++) {
    try {
      const stamped = await dbModule.runOutsideDbContext(() =>
        dbModule.withSystemDbAccessContext(async () =>
          extractRowCount(
            await dbModule.db.execute(sql`
              UPDATE organizations
                 SET deleted_at = now(), updated_at = now()
               WHERE id = ${uuid(loser.id)}
                 AND deleted_at IS NULL`),
          ),
        ),
      );
      if (stamped === 0) {
        // Not fatal — the guard makes a retry after a partial failure a no-op,
        // and the sweeper's case-3 backstop stamps the same row. But it is
        // never EXPECTED on a first attempt, and a silent zero here is the
        // difference between "already stamped" and "wrong org id".
        console.warn(
          `[orgMerge] terminal-shell stamp for org ${loser.id} matched no row on attempt ${attempt}`
          + ' — it was already soft-deleted (an earlier attempt or the offboarding sweeper got there first)',
        );
      }
      return;
    } catch (err) {
      lastError = err;
      if (attempt < STAMP_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, STAMP_RETRY_BASE_MS * attempt));
      }
    }
  }

  console.error(
    `[orgMerge] merge of ${loser.id} into ${input.survivorOrgId} COMMITTED but the terminal-shell stamp`
    + ` failed after ${STAMP_ATTEMPTS} attempts:`,
    lastError,
  );
  await self.writeMergeAudit(input, {
    action: 'org.merge.shell_stamp_failed',
    result: 'failure',
    details: {
      loserOrgId: loser.id,
      loserOrgName: loser.name,
      survivorOrgId: input.survivorOrgId,
      attempts: STAMP_ATTEMPTS,
      note: 'the merge itself committed; the merged-away organization was left status=merging with deleted_at unset — the offboarding sweeper stamps it and enqueues erasure',
      error: lastError instanceof Error ? lastError.message : String(lastError),
    },
  });
}

/**
 * Org-less (`orgId: null`) audit, mirroring `tenant.erasure.*`: the loser's
 * own audit rows are erased with it, so a merge record scoped to the loser
 * would not survive Phase C. Never throws — a lost audit must not turn a
 * successful merge into a failed one, nor mask a real failure.
 */
export async function writeMergeAudit(
  input: ExecuteOrgMergeInput,
  entry: { action: string; result: 'success' | 'failure'; details: Record<string, unknown> },
): Promise<void> {
  try {
    await createAuditLog({
      orgId: null,
      actorType: 'user',
      actorId: input.performedBy,
      actorEmail: input.performedByEmail,
      action: entry.action,
      resourceType: 'organization',
      resourceId: input.loserOrgId,
      details: entry.details,
      result: entry.result,
    });
  } catch (auditErr) {
    console.error(`[orgMerge] failed to write '${entry.action}' audit:`, auditErr);
  }
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

/**
 * Read-only walk of the same registry the merge executes, one `count(*)` per
 * table plus the count mirrors of each policy's DELETE. Advisory only: the
 * merge recomputes every collision inside its own transaction.
 *
 * Tables with zero loser rows are omitted from `tables` — a ~260-entry payload
 * of zeros is noise, and `totalMovableRows` is unaffected by their absence.
 */
export async function previewOrgMerge(
  loserOrgId: string,
  survivorOrgId: string,
  partnerId: string,
): Promise<OrgMergePreview> {
  // Defense in depth (I3). The route gates this too, but preview reads row
  // counts across ~260 tables for two orgs — it must never run for a pair the
  // caller's partner doesn't own, and it must refuse a pair that could not be
  // merged anyway rather than rendering a plan for an impossible operation.
  await self.loadAndValidate({ loserOrgId, survivorOrgId, partnerId });

  return dbModule.runOutsideDbContext(() =>
    dbModule.withSystemDbAccessContext(async () => {
      const policies = getOrgMergePolicies();
      // Same walk order the merge transaction actually applies (#4748) — a
      // preview computed from a different order could show tables in an
      // order the real merge would never use.
      const order = await getOrgMergeWalkOrder();

      const tables: OrgMergePreviewTable[] = [];
      const connectionDrops: Array<{ table: string; dropped: number }> = [];
      let totalMovableRows = 0;
      let destroyedRows = 0;
      const mergeBlockers: MergeBlocker[] = [];
      const isolations = await findUnresolvedIsolations(dbModule.db, { orgId: loserOrgId });
      if (isolations.length > 0) mergeBlockers.push({ table: 'device_network_isolations', loserRows: isolations.length });
      // Same pair check as collectMergeBlockers, read without row locks, so a
      // preview never shows a mergeable pair the merge then refuses.
      const entraConflict = await entraTenantConflictRows(loserOrgId, survivorOrgId, false);
      if (entraConflict > 0) mergeBlockers.push({ table: ENTRA_TENANT_CONFLICT_TABLE, loserRows: entraConflict });
      const pamTransfer = await self.resolveMergePamTransfer();
      let heldPamRows = 0;

      for (const table of order) {
        const policy = policies.get(table);
        if (!policy) continue;

        if (policy.kind === 'epoch-frozen') {
          // PAM ownership epochs W6: never moved. Refusing rows (any row with
          // transfer off, a not-closed actuation with it on) block; the rest
          // are reported as staying with the merged-away org under a hold.
          const totalRows = await scalarCount(
            sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE org_id = ${uuid(loserOrgId)}`,
          );
          if (totalRows === 0) continue;
          tables.push({ table, policy: policy.kind, loserRows: totalRows, wouldDrop: 0 });
          const refusing = await scalarCount(mergeBlockerCount(table, loserOrgId, pamTransfer));
          if (refusing > 0) mergeBlockers.push({ table, loserRows: refusing });
          else heldPamRows += totalRows;
          continue;
        }

        if (policy.kind === 'blocks-merge') {
          const loserRows = await scalarCount(mergeBlockerCount(table, loserOrgId));
          if (table === 'invoice_collection_attempts' && loserRows === 0) {
            const historyRows = await scalarCount(sql`SELECT count(*)::int AS n FROM invoice_collection_attempts WHERE org_id=${uuid(loserOrgId)}`);
            if (historyRows > 0) {
              tables.push({ table, policy: policy.kind, loserRows: historyRows, wouldDrop: 0 });
              totalMovableRows += historyRows;
            }
            continue;
          }
          if (loserRows === 0) continue;
          tables.push({ table, policy: policy.kind, loserRows, wouldDrop: 0 });
          mergeBlockers.push({ table, loserRows });
          continue;
        }

        // `leave-for-erasure` tables are counted but NOT skipped (I4). Those
        // rows do not move and are not "dropped by a collision" — they are
        // destroyed outright when the loser shell is erased in Phase C. A
        // preview that silently omits them tells the operator the merge is
        // lossless when it is about to permanently delete the merged org's
        // entire audit trail. Reported with loserRows == wouldDrop so the
        // destruction is visible in the same column as every other loss.
        const isDestroyed = policy.kind === 'leave-for-erasure';
        if (!isDestroyed && !DML_POLICY_KINDS.has(policy.kind)) continue;

        const loserRows = await scalarCount(
          sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE org_id = ${uuid(loserOrgId)}`,
        );
        if (loserRows === 0) continue;

        if (isDestroyed) {
          tables.push({ table, policy: policy.kind, loserRows, wouldDrop: loserRows });
          destroyedRows += loserRows;
          continue;
        }

        const wouldDrop = await countWouldDrop(table, policy, loserOrgId, survivorOrgId);
        tables.push({ table, policy: policy.kind, loserRows, wouldDrop });
        totalMovableRows += loserRows;
        if (INTEGRATION_CONNECTION_TABLES.includes(table) && wouldDrop > 0) {
          connectionDrops.push({ table, dropped: wouldDrop });
        }
      }

      const notes: string[] = [];
      if (destroyedRows > 0) {
        notes.push(
          `the merged-away organization's audit and provenance trail is PERMANENTLY DESTROYED by this merge: ${destroyedRows} row(s) across `
          + `${tables.filter((t) => t.policy === 'leave-for-erasure').map((t) => t.table).join(', ')} `
          + 'cannot be re-tenanted (each is immutable at the database layer — per-org hash chains, append-only guards, or a column-level org_id lock) '
          + 'and are erased with the org shell — export them first if you need to retain them. '
          + 'This includes any pending or approved action intents and agent-run history belonging to the merged-away organization',
        );
      }

      // Capability revocations are invisible in the `wouldDrop` column by
      // construction — `api_keys` and `enrollment_keys` rows all MOVE, they
      // just stop working (controller ruling R2: org-bound capabilities are
      // revoked, not repointed). A preview that reports only drops therefore
      // reads as "nothing is lost" while the merge is about to take down every
      // integration and enrollment flow bound to the merged-away org.
      const revokedKeys = await scalarCount(CUSTOM_WOULD_REVOKE_COUNTS.api_keys!(loserOrgId));
      if (revokedKeys > 0) {
        notes.push(
          `this merge will REVOKE ${revokedKeys} live API key belonging to the merged-away organization — they are org-bound capabilities and do not transfer, so any integration still using one stops authenticating; re-issue under the surviving organization first if you need continuity`,
        );
      }
      const expiredKeys = await scalarCount(CUSTOM_WOULD_REVOKE_COUNTS.enrollment_keys!(loserOrgId));
      if (expiredKeys > 0) {
        notes.push(
          `this merge will EXPIRE ${expiredKeys} still-valid enrollment key belonging to the merged-away organization — pending installers using one will stop enrolling; mint a replacement under the surviving organization`,
        );
      }
      const expiredTokens = await scalarCount(CUSTOM_WOULD_REVOKE_COUNTS.installer_bootstrap_tokens!(loserOrgId));
      if (expiredTokens > 0) {
        notes.push(
          `this merge will EXPIRE ${expiredTokens} outstanding installer belonging to the merged-away organization — an installer downloaded for it stops enrolling instead of enrolling into the surviving organization; download a new installer from the surviving organization`,
        );
      }
      // Revocations on the SURVIVOR's side (today: its Wisp promotions).
      for (const survivorRevoke of Object.values(CUSTOM_WOULD_REVOKE_SURVIVOR_COUNTS)) {
        const revokedOnSurvivor = await scalarCount(survivorRevoke.count(survivorOrgId));
        if (revokedOnSurvivor > 0) notes.push(survivorRevoke.note(revokedOnSurvivor));
      }
      const switchedOff = await scalarCount(switchedOffAlertRuleCount(loserOrgId, survivorOrgId));
      if (switchedOff > 0) {
        notes.push(
          `this merge will SWITCH OFF ${switchedOff} built-in alert rule(s) of the surviving organization — the merged-away organization has the same rule switched off, and the combined rule stays off; switch it on again after the merge if you want these alerts`,
        );
      }
      const fencedTasks = await scalarCount(CUSTOM_WOULD_REVOKE_COUNTS.ai_operator_tasks!(loserOrgId));
      if (fencedTasks > 0) {
        notes.push(
          `this merge will STOP ${fencedTasks} live AI Operator task belonging to the merged-away organization — its agents repoint to the surviving organization while the task record stays behind as source-org history, so the Operator fences the task (state -> stopping) rather than let it keep acting under a dead tenant; re-delegate anything still needed under the surviving organization`,
        );
      }

      const warnings = self.buildMergeWarnings({
        ...(await self.collectDuplicates([loserOrgId, survivorOrgId])),
        connectionDrops,
        notes,
      });

      const lineageBlocked = await self.assertMergeLineageDepth(loserOrgId, survivorOrgId).then(
        () => false,
        (err: unknown) => {
          if (err instanceof OrgMergeBlockedError) return true;
          throw err;
        },
      );
      if (heldPamRows > 0 && mergeBlockers.length === 0) {
        warnings.push(
          `the merged-away organization's closed privileged-access (PAM) evidence (${heldPamRows} row(s)) is never re-tenanted: `
          + 'it stays under the merged-away organization, which is kept as an evidence-hold shell (everything else in it is '
          + 'erased), and remains readable from the surviving organization until PAM evidence retention or erasure of the '
          + 'surviving organization releases it',
        );
      }
      const blockers = [
        ...(mergeBlockers.length > 0 ? [buildMergeBlockedMessage(mergeBlockers, pamTransfer)] : []),
        ...(lineageBlocked ? [LINEAGE_DEPTH_BLOCKED_MESSAGE] : []),
      ];
      const verdict = lineageBlocked ? 'blocked' : self.computeMergeVerdict(mergeBlockers, totalMovableRows);
      return {
        tables,
        totalMovableRows,
        verdict,
        warnings,
        blockers,
        blockerCodes: mergeBlockerCodes(mergeBlockers, pamTransfer, lineageBlocked),
      };
    }),
  );
}

async function countWouldDrop(
  table: string,
  policy: OrgMergePolicy,
  loserOrgId: string,
  survivorOrgId: string,
): Promise<number> {
  if (DROP_LOSER_OVERRIDE_SETTINGS_TABLES.has(table)) {
    return scalarCount(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)} WHERE org_id=${uuid(loserOrgId)}`);
  }
  switch (policy.kind) {
    case 'keep-survivor':
      return scalarCount(buildKeepSurvivorDropCount(table, loserOrgId, survivorOrgId));
    case 'repoint-dedupe':
      return scalarCount(
        buildRepointDedupeDropCount(table, policy.key, policy.keyWhere, loserOrgId, survivorOrgId),
      );
    case 'custom': {
      const counter = CUSTOM_WOULD_DROP_COUNTS[table];
      // Absent means the executor never deletes (contacts, backup_configs,
      // audit_baselines, fleet_findings all demote/deactivate instead).
      return counter ? scalarCount(counter(loserOrgId, survivorOrgId)) : 0;
    }
    default:
      return 0;
  }
}
