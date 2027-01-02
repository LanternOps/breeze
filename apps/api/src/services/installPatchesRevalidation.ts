/**
 * Delivery-time re-check of queued `install_patches` commands. What is judged
 * depends on where the install came from:
 *  - a job that NAMES its patches: full eligibility, all or nothing (#12493,
 *    next paragraphs);
 *  - a job that does not (schedule, update ring, policy): manual decisions only,
 *    patch by patch (MANUAL DECISIONS below);
 *  - no job (a technician's install on the device, vulnerability remediation):
 *    neither.
 * The requester and the held versions are checked for all of them.
 *
 * A JOB THAT NAMES ITS PATCHES. The AI tool `manage_patches` action `install` creates a patch job with
 * `patches.patchIds`. The executor judges those ids under the device's LIVE
 * patch policy and ring and, for an offline device, queues the install for up
 * to a week (`commandOfflinePolicy.ts`). The approval card and the intent's
 * effect digest pinned that exact set. If, before the device reconnects, a
 * patch is declined, the ring gains a rule that blocks it, or the device moves
 * to a stricter ring, the queued install would otherwise still go out.
 *
 * So at delivery (both legs: the heartbeat claim and the online push, which
 * share `partitionClaimable`), the delivered ids are re-judged with
 * `resolvePatchInstallEligibility`, the same live composition the AI plan and
 * the effect digest use, and the one the executor's evaluation matches:
 *  - every delivered patch still eligible → deliver;
 *  - any not eligible (for any reason, policy or not: declined, blocked,
 *    deferred, superseded, already installed) → cancel the WHOLE command with
 *    `requested_patches_no_longer_eligible`. A subset is a different action
 *    from the one approved; the operator re-runs the install for what is still
 *    eligible. The ids that dropped out ride on the cancelled row's
 *    `result.detail` (`ineligiblePatchIds` and a reason code per id; ids and
 *    codes only, no tenant text);
 *  - a fault in the reads → throw. `partitionClaimable` runs this in a
 *    savepoint and holds the row (`eligibility_check_failed`): never delivered
 *    on an unchecked verdict, never cancelled over a fault. The `reader` reads
 *    are on that savepoint; the resolver reads the ambient `db`, so it gets its
 *    own (`withDbTransaction`) or a SQL fault in it would fail the heartbeat.
 *
 * MANUAL DECISIONS. A job without `patches.patchIds` is not tied to an approved
 * set: it installs what its ring let through on the day it ran. But when somebody
 * declines or defers one of those patches while the device is offline, that
 * person has said no to the patch, and the device follows it when it reconnects.
 * So at delivery every patch of the command is judged by the one rule of
 * `patchManualDecisions.ts`, for the ring the device is in NOW and for all rings:
 *  - a patch that is declined, or deferred with the deferral still running or
 *    open-ended, is left out, and the others are delivered. Unlike the approved
 *    set above, nobody chose this set as a whole, and a computer that was away for
 *    a week still needs its other security updates;
 *  - with nothing left the command is cancelled
 *    (`all_patches_left_out_by_decision`).
 * Only a person's decision about the patch counts here. Everything else that can
 * change meanwhile keeps its own mechanism: the ring's rules (approval, category,
 * deferral days, app rules) were applied when the job ran and apply again at the
 * next run, a queued run being superseded by the next one of its schedule; a
 * deleted or disabled ring cancels its queued installs
 * (updateRingQueuedWork.ts); a maintenance window holds the command at the claim;
 * and a superseded or already installed patch is one the agent finds nothing to do
 * for. Judging them here as well would cancel, at the first check-in, installs
 * that nobody objected to.
 *
 * Leaving a patch out means narrowing the command's own payload: this module only
 * says which payload to deliver, and `partitionClaimable` stores it in the claim's
 * transaction, under the claim's row lock, so the two delivery legs cannot
 * disagree, and records the patch on the job's result rows
 * (`declined` / `deferred_by_decision`). Nothing signs or digests an
 * `install_patches` payload, and what reads it later (the result handlers, the
 * outcome ingest, the reaper, a claim after a failed push) must see what was
 * delivered. What was left out stays on the payload (patchDecisionLeftOut.ts), so
 * it is never read as installed or failed; a patch once left out does not come
 * back when it is approved again before the delivery, the next run installs it.
 *
 * A `patchJobId` whose job row cannot be read is held, not delivered: on the
 * claim connection a deleted job and an invisible one look the same, and
 * delivering would skip the check for exactly the job it could not see.
 * `patch_jobs` rows are removed only by the tenant cascade, so this is a
 * fail-closed guard, not an expected path; the row expires at its deadline.
 *
 * DB CONTEXT. Read-only, and every read stays on the claim's own connection:
 * the heartbeat claim runs under the agent's org-scoped context with
 * `currentPartnerId` set to the device org's partner, which is what the
 * own-partner SELECT branches on `patch_policies`, `patch_approvals` and the
 * partner-wide configuration-policy tables admit, so `readOwnPartnerAxisRows`
 * reads in place instead of borrowing a second pooled connection (#1105).
 * The push leg runs in system context. Proven against real RLS in
 * __tests__/integration/installPatchesDeliveryRevalidation.integration.test.ts.
 * Every caller that can carry a job-backed install runs in one of those two
 * contexts. Any other (no partner axis, or another partner's) would read the
 * device partner's policies, rings and approvals as absent and could cancel a
 * valid install or deliver a blocked one, so it is held instead.
 *
 * REQUESTER. Before eligibility, the install's requester must still hold
 * `devices:execute` for the device's org and site, the rule the other device
 * actions follow (deviceActionCommandRevalidation.ts). The requester is the
 * user the row names (an install from the device's Patches tab or a
 * vulnerability remediation), or else the creator of the patch job the row
 * belongs to (a job started from a configuration policy's Patch tab or by the
 * AI assistant): the executor writes job rows without one. A row with neither
 * (a job the configuration-policy scheduler created) is not re-checked for a
 * requester. A requester who no longer qualifies cancels the command
 * (`scope_changed`, written on the job's result rows); every claim cancel of
 * this type is audited.
 *
 * COST. The re-check runs before the maintenance-window hold (a terminal
 * verdict must not be deferrable), so a listed install held by a window pays
 * one `patch_jobs` read plus the resolver's reads on each heartbeat until it
 * is delivered or cancelled. An unlisted install pays the `patch_jobs` read and one
 * read of the decisions about its patches (`patch_approvals_partner_patch_ring_unique`),
 * none when it names no patch. Only when one of them is declined or deferred, and the
 * ring decides whether that counts, is the device's ring resolved as well.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getCurrentDbAccessContext, hasDbAccessContext, withDbTransaction } from '../db';
import { devices, organizations, patchApprovals, patchJobs, patches } from '../db/schema';
import { requestedPatchIdsSchema } from './patchJobRequestedPatchIds';
import {
  auditClaimCancels,
  registerCommandRevalidation,
  type ClaimCancelReason,
  type CommandRevalidationCancel,
  type CommandRevalidationReader,
  type CommandRevalidationResult,
  type CommandRevalidationRow,
} from './commandClaimEligibility';
import { PERMISSIONS } from './permissions';
import { revalidateRequesterPermission } from './scriptCommandRevalidation';
import {
  ALL_PATCHES_LEFT_OUT_BY_DECISION,
  withoutDecidedPatches,
  type PatchLeftOutReason,
} from './patchDecisionLeftOut';
import { resolveLatestManualDecisions, runningDeferralEnd, type ManualDecisionRow } from './patchManualDecisions';
import { patchProviderKey, providerKeyString, type ProviderKey } from './patchOutcomes/providerKey';
import { heldVersionsOf, loadHeldVersions, normalizeHeldVersion } from './patchHolds/resolver';

export const REQUESTED_PATCHES_NO_LONGER_ELIGIBLE = 'requested_patches_no_longer_eligible' satisfies ClaimCancelReason;
export const HELD_VERSIONS_CHANGED = 'held_versions_changed' satisfies ClaimCancelReason;

/** Packages named on a `held_versions_changed` cancel's detail. */
const MAX_DETAIL_PACKAGES = 20;

/** Why a delivered id was refused, when the eligibility resolver did not say. */
const NOT_REQUESTED_BY_JOB = 'not_requested_by_job';
const INVALID_JOB_PATCH_LIST = 'invalid_job_patch_list';

/** The cancel detail lands on an operator-visible row: bounded, ids and reason codes only. */
const MAX_DETAIL_IDS = 100;
const GUID = z.string().guid();

/** Only the fields this check reads; the rest of the payload is the agent's. */
function payloadRecord(payload: unknown): Record<string, unknown> | null {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>) : null;
}

/**
 * Every patch id the agent would act on. The agent installs from
 * `patchIds` and `patches[].id`; both are judged, so neither can carry a
 * patch past the check. A non-string id is kept (stringified) so it fails the
 * named-id check below instead of being dropped.
 */
function deliveredPatchIds(payload: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  if (Array.isArray(payload.patchIds)) {
    for (const id of payload.patchIds) ids.add(typeof id === 'string' ? id : String(id));
  }
  if (Array.isArray(payload.patches)) {
    for (const p of payload.patches) {
      const id = p && typeof p === 'object' ? (p as { id?: unknown }).id : undefined;
      if (id !== undefined) ids.add(typeof id === 'string' ? id : String(id));
    }
  }
  return [...ids].sort();
}

/**
 * Cancel the whole command. `reasons` maps each refused id to a reason code
 * (the resolver's `PatchIneligibleReason`, or one of the two above). Only
 * uuid-shaped ids are written, capped, so a malformed payload cannot put
 * arbitrary text on the row.
 */
function cancel(
  reasons: ReadonlyMap<string, string>,
  reason: ClaimCancelReason = REQUESTED_PATCHES_NO_LONGER_ELIGIBLE,
): CommandRevalidationCancel {
  const entries = [...reasons].filter(([id]) => GUID.safeParse(id).success).sort(([a], [b]) => a.localeCompare(b));
  const kept = entries.slice(0, MAX_DETAIL_IDS);
  return {
    cancel: reason,
    recordReasonOnOwner: true,
    detail: {
      ineligiblePatchIds: kept.map(([id]) => id),
      reasons: Object.fromEntries(kept),
      ...(entries.length > kept.length || reasons.size > entries.length ? { truncated: true } : {}),
    },
  };
}

function allWith(ids: readonly string[], reason: string): Map<string, string> {
  return new Map(ids.map((id) => [id, reason]));
}

/** The requester's `devices:execute` for the device's org and site, re-derived live; null = still holds it, or no requester. */
async function requesterRefusal(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  requester: string | null,
): Promise<ClaimCancelReason | null> {
  if (!requester) return null;
  return revalidateRequesterPermission(reader, { ...row, createdBy: requester }, PERMISSIONS.DEVICES_EXECUTE);
}

/**
 * HELD VERSIONS (#14133, plan P4). Every `install_patches` command, with or
 * without a job, is checked last: for each `payload.patches[]` winget entry the
 * device org's partner's held versions are read through
 * `breeze_patch_held_versions` on the claim's own connection (`reader`, no
 * second pooled connection); the agent's org context reads its own partner's
 * holds through the table's own-partner SELECT branch. A held version that is neither in that entry's `heldVersions`
 * nor confirmed for it (`payload.confirmedHeld`) means the agent would not know
 * to skip it, and the entry's list is built with the command, not at delivery: the
 * command is cancelled `held_versions_changed` with the packages and versions on the
 * detail (at most 20). A hold released since queueing changes nothing: the
 * agent just skips less. Automatic holds count unless the command was built
 * with them switched off (`payload.followAutomaticHolds === false`, the ring's
 * `hold_failing_versions`). Ids named only in `patchIds` (a CVE
 * remediation queued before #14577, which sent no held list) are installed by the
 * agent unpinned, so any held version of their package cancels. A resolver error throws, which holds the row.
 */
async function heldVersionsRefusal(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  payload: Record<string, unknown>,
): Promise<CommandRevalidationResult> {
  // Entries the agent was handed with a held list: `patches[]` (the executor, the device route).
  const listed: Array<{ id: string; key: ProviderKey; known: Set<string> }> = [];
  const listedIds = new Set<string>();
  for (const raw of Array.isArray(payload.patches) ? payload.patches : []) {
    const entry = payloadRecord(raw);
    if (!entry) continue;
    if (typeof entry.id === 'string') listedIds.add(entry.id);
    if (typeof entry.source !== 'string') continue;
    const externalId = typeof entry.externalId === 'string' ? entry.externalId : null;
    const key = patchProviderKey({ source: entry.source, externalId });
    if (!key) continue;
    const known = new Set<string>();
    if (Array.isArray(entry.heldVersions)) {
      for (const v of entry.heldVersions) if (typeof v === 'string') known.add(normalizeHeldVersion(v));
    }
    listed.push({ id: typeof entry.id === 'string' ? entry.id : '', key, known });
  }
  if (Array.isArray(payload.confirmedHeld)) {
    for (const raw of payload.confirmedHeld) {
      const c = payloadRecord(raw);
      if (!c || typeof c.patchId !== 'string' || typeof c.version !== 'string') continue;
      for (const e of listed) if (e.id === c.patchId) e.known.add(normalizeHeldVersion(c.version));
    }
  }

  // Ids named only in `patchIds`, with no held list at all: the payload of a CVE remediation
  // queued before #14577 (`{ patchIds, restorePoint? }`; now it sends `patches` too). The agent installs those on its legacy, unpinned path
  // (whatever winget offers then) and cannot skip a held version it was never told about, so any
  // held version of the package cancels (security review on #14602).
  const bareIds = Array.isArray(payload.patchIds)
    ? [...new Set(payload.patchIds.filter((id): id is string => typeof id === 'string' && !listedIds.has(id) && GUID.safeParse(id).success))]
    : [];
  const bare: Array<{ id: string; key: ProviderKey }> = [];
  if (bareIds.length > 0) {
    const patchRows = await reader
      .select({ id: patches.id, source: patches.source, externalId: patches.externalId })
      .from(patches)
      .where(inArray(patches.id, bareIds))
      .limit(bareIds.length);
    for (const p of patchRows) {
      const key = patchProviderKey({ source: p.source, externalId: p.externalId });
      if (key) bare.push({ id: p.id, key });
    }
  }
  if (listed.length === 0 && bare.length === 0) return null;

  // The device's CURRENT org, on the claim connection.
  const [device] = await reader
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(eq(devices.id, row.deviceId))
    .limit(1);
  if (!device) {
    throw new Error(`install_patches ${row.id}: device ${row.deviceId} is not readable on the claim connection; not checking holds`);
  }

  const index = await loadHeldVersions(device.orgId, [...listed, ...bare].map((e) => e.key), {
    includeAutomatic: payload.followAutomaticHolds !== false,
    executor: reader,
  });

  const changed = new Map<string, { packageId: string; version: string }>();
  const note = (key: ProviderKey, h: { packageId: string; version: string }) =>
    changed.set(`${providerKeyString(key)}\u0000${normalizeHeldVersion(h.version)}`, { packageId: h.packageId, version: h.version });
  for (const e of listed) {
    for (const h of heldVersionsOf(index, e.key)) {
      if (!e.known.has(normalizeHeldVersion(h.version))) note(e.key, h);
    }
  }
  for (const b of bare) {
    for (const h of heldVersionsOf(index, b.key)) note(b.key, h);
  }
  if (changed.size === 0) return null;
  const packagesChanged = [...changed.values()].sort((a, b) =>
    a.packageId.localeCompare(b.packageId) || a.version.localeCompare(b.version));
  return {
    cancel: HELD_VERSIONS_CHANGED,
    recordReasonOnOwner: true,
    detail: {
      packages: packagesChanged.slice(0, MAX_DETAIL_PACKAGES),
      ...(packagesChanged.length > MAX_DETAIL_PACKAGES ? { truncated: true } : {}),
    },
  };
}

export async function revalidateInstallPatchesForDelivery(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<CommandRevalidationResult> {
  const earlier = await revalidateRequesterAndJob(reader, row);
  const narrowed = typeof earlier === 'object' && earlier !== null && 'narrowedPayload' in earlier && !('cancel' in earlier)
    ? earlier
    : null;
  if (earlier !== null && !narrowed) return earlier;
  // On what would be delivered: a held version of a patch left out matters to nobody.
  const held = await heldVersionsRefusal(reader, row, narrowed?.narrowedPayload ?? payloadRecord(row.payload) ?? {});
  if (held === null) return narrowed;
  // The rest is cancelled for the hold; the patches left out keep their own reason.
  return narrowed && typeof held === 'object' && 'cancel' in held ? { ...held, ...narrowed } : held;
}

/**
 * MANUAL DECISIONS (module comment): the command without the patches somebody
 * declined or deferred since it was queued. Null = nobody did.
 *
 * One statement reads the job organization's partner and that partner's
 * decisions; the partner is on every row, also when there is no decision, because
 * outside system scope only a context of that partner sees them. Without it "no
 * decision" could mean "not visible", so the command is held.
 */
async function narrowByDecisions(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
  payload: Record<string, unknown>,
  jobOrgId: string,
): Promise<CommandRevalidationResult> {
  const patchIds = deliveredPatchIds(payload).filter((id) => GUID.safeParse(id).success);
  if (patchIds.length === 0) return null;
  const ctx = getCurrentDbAccessContext();
  if (!ctx || !hasDbAccessContext()) {
    throw new Error(`install_patches ${row.id}: no DB context on the claim; not judging decisions`);
  }
  const read = await reader
    .select({
      partnerId: organizations.partnerId,
      patchId: patchApprovals.patchId,
      status: patchApprovals.status,
      ringId: patchApprovals.ringId,
      updatedAt: patchApprovals.updatedAt,
      deferUntil: patchApprovals.deferUntil,
    })
    .from(organizations)
    .leftJoin(patchApprovals, and(
      eq(patchApprovals.partnerId, organizations.partnerId),
      inArray(patchApprovals.patchId, patchIds),
      inArray(patchApprovals.status, ['approved', 'rejected', 'deferred']),
    ))
    .where(eq(organizations.id, jobOrgId));
  const partnerId = read[0]?.partnerId;
  if (!partnerId || (ctx.scope !== 'system' && ctx.currentPartnerId !== partnerId)) {
    throw new Error(`install_patches ${row.id}: claim context cannot read the device partner's patch decisions; not judging them`);
  }

  const now = new Date();
  const decisions = read.flatMap(({ patchId, status, ...decision }): ManualDecisionRow[] =>
    (patchId && status ? [{ ...decision, patchId, status }] : []));
  // Only a patch with a decline or a running deferral somewhere can be left out.
  const objected = new Set(decisions
    .filter((d) => d.status === 'rejected' || runningDeferralEnd(d, now) !== undefined)
    .map((d) => d.patchId));
  if (objected.size === 0) return null;
  const rows = decisions.filter((d) => objected.has(d.patchId));

  let ringId: string | null = null;
  if (rows.some((d) => d.ringId !== null)) {
    // DYNAMIC and in its own savepoint, both for the reasons given in
    // `revalidateRequesterAndJob` below. A policy without a usable ring resolves
    // to none: the decisions for all rings still count.
    const { resolveDevicePatchEvaluation } = await import('./patchEligibility');
    ringId = (await withDbTransaction(() => resolveDevicePatchEvaluation(row.deviceId))).config.ringId;
  }
  const { declined, deferred } = resolveLatestManualDecisions(rows, { ringId }, now);
  const leftOut = new Map<string, PatchLeftOutReason>([
    ...[...declined].map((id) => [id, 'declined'] as const),
    ...[...deferred.keys()].map((id) => [id, 'deferred_by_decision'] as const),
  ]);
  if (leftOut.size === 0) return null;
  const narrowedPayload = withoutDecidedPatches(payload, leftOut);
  return deliveredPatchIds(narrowedPayload).length > 0
    ? { narrowedPayload }
    : { ...cancel(leftOut, ALL_PATCHES_LEFT_OUT_BY_DECISION), narrowedPayload };
}

/** The requester and, for an install from a job, what the job's kind is judged for. */
async function revalidateRequesterAndJob(
  reader: CommandRevalidationReader,
  row: CommandRevalidationRow,
): Promise<CommandRevalidationResult> {
  const payload = payloadRecord(row.payload) ?? {};
  if (payload.patchJobId === undefined || payload.patchJobId === null) {
    // Not from a job: only the requester the row names, if any, is re-checked.
    return requesterRefusal(reader, row, row.createdBy ?? null);
  }
  // The executor writes the job's uuid. Anything else is not a row it wrote;
  // held rather than looked up (a cast error would hold it anyway, louder).
  const patchJobId = GUID.safeParse(payload.patchJobId);
  if (!patchJobId.success) {
    throw new Error(`install_patches ${row.id}: payload.patchJobId is not a uuid`);
  }

  // DYNAMIC on purpose, like commandCancelPropagation's patch branch: this
  // module is loaded by commandDispatch (both claim legs), and patchEligibility
  // pulls in the config-policy resolver and the vendor-lane reader. A static
  // edge would put that graph on the claim module's load path, where a cycle
  // back to commandDispatch / commandQueue would leave a binding in its
  // temporal dead zone at registration time.
  const { resolvePatchInstallEligibility } = await import('./patchEligibility');

  const [job] = await reader
    .select({ orgId: patchJobs.orgId, patches: patchJobs.patches, createdBy: patchJobs.createdBy })
    .from(patchJobs)
    .where(eq(patchJobs.id, patchJobId.data))
    .limit(1);
  if (!job) {
    // Held through the caller's savepoint catch; see the module comment.
    throw new Error(`install_patches ${row.id}: patch job ${patchJobId.data} is not readable on the claim connection`);
  }

  // The requester first (module comment): the row's own, else the job's creator.
  const refused = await requesterRefusal(reader, row, row.createdBy ?? job.createdBy ?? null);
  if (refused) return { cancel: refused, detail: {}, recordReasonOnOwner: true };

  const jobPatches = payloadRecord(job.patches);
  if (!jobPatches) {
    // Not "no list": an unreadable snapshot could be a listed job's.
    throw new Error(`install_patches ${row.id}: patch job ${patchJobId.data} has a malformed patches snapshot`);
  }
  // No list: a scheduled, ring-driven or config-policy job.
  if (jobPatches.patchIds === undefined) return narrowByDecisions(reader, row, payload, job.orgId);

  const delivered = deliveredPatchIds(payload);
  const requested = requestedPatchIdsSchema.safeParse(jobPatches.patchIds);
  // The executor never dispatches a job with a malformed list (it skips the
  // device with `invalid_patch_ids`), and never an empty payload. Either one
  // here is a row that is not what was approved: refuse it whole.
  if (!requested.success || delivered.length === 0) return cancel(allWith(delivered, INVALID_JOB_PATCH_LIST));

  // Belt and braces over the executor's own narrowing: a delivered id the job
  // did not name was never approved.
  const named = new Set(requested.data);
  const unnamed = delivered.filter((id) => !named.has(id));
  if (unnamed.length > 0) return cancel(allWith(unnamed, NOT_REQUESTED_BY_JOB));

  // Partner-axis visibility is what makes the verdict trustworthy (module
  // comment). Outside system scope the context's partner must be the job
  // org's partner: any other context reads that partner's policies, rings and
  // approvals as absent, and would judge on rows it cannot see. Held instead.
  const ctx = getCurrentDbAccessContext();
  if (!ctx || !hasDbAccessContext()) {
    throw new Error(`install_patches ${row.id}: no DB context on the claim; not judging eligibility`);
  }
  if (ctx.scope !== 'system') {
    const [org] = await reader
      .select({ partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, job.orgId))
      .limit(1);
    if (!org?.partnerId || !ctx.currentPartnerId || ctx.currentPartnerId !== org.partnerId) {
      throw new Error(`install_patches ${row.id}: claim context cannot read the device partner's patch policy; not judging eligibility`);
    }
  }

  // Every id here is a named uuid (checked above). The resolver reads through
  // the ambient `db`, NOT `reader`: the caller's `tx.transaction(sp => ...)`
  // savepoint does not redirect the ambient `db`, which still points at the
  // claim's outer transaction. A failed statement there is remembered by
  // postgres.js and rethrown when that transaction ends, so the caller's catch
  // would hold the row and the heartbeat would still fail (and fail again on
  // every beat while the fault lasts). `withDbTransaction` runs the resolver in
  // its own savepoint with the ambient `db` bound to it, so a failure rolls
  // back there and reaches the caller's catch as a plain throw: the row is
  // held and the rest of the batch is delivered (docs/agents/tenancy-rls.md,
  // "A catch around a query needs `withDbTransaction`"). The check above
  // guarantees a held context, which `withDbTransaction` requires. The catch
  // stays outside, in `partitionClaimable`. Same connection, same RLS context
  // and GUCs; read-only, so the savepoint never writes.
  const verdict = await withDbTransaction(() =>
    resolvePatchInstallEligibility({ deviceId: row.deviceId, orgId: job.orgId, patchIds: delivered }),
  );
  const eligible = new Set(verdict.eligible.map((e) => e.patchId));
  const why = new Map(verdict.ineligible.map((e) => [e.patchId, e.reason as string]));
  const dropped = new Map<string, string>();
  for (const id of delivered) {
    if (!eligible.has(id)) dropped.set(id, why.get(id) ?? 'not_outstanding');
  }
  return dropped.size > 0 ? cancel(dropped) : null;
}

registerCommandRevalidation('install_patches', revalidateInstallPatchesForDelivery);
// A refused install names its reason on the audit log, like the other device actions.
auditClaimCancels(['install_patches']);
