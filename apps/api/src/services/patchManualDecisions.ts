/**
 * Manual patch decisions (`patch_approvals`) — the ONE latest-wins resolution
 * between `approved`, `rejected` and `deferred` rows (#9369, #9485).
 *
 * A partner can hold several decision rows per patch: a blanket row
 * (`ring_id IS NULL`) and one per ring. A decline is a TERMINAL deny — it must
 * beat an older approval — so every reader of `patch_approvals` resolves the
 * rows through `resolveLatestManualDecisions` rather than selecting
 * `status = 'approved'` alone. Readers:
 *
 * A deferral is "not approved until its date" for the ring (or, with no ring, all
 * rings) it was made for. It ends by itself: from `defer_until` on, the row counts
 * for nothing, so an older decision or the ring's own rules decide again and no job
 * rewrites it. A row without a date (older rows, or the assistant given none) waits
 * until somebody decides. Readers that ask in SQL use `approvalStandsSql`.
 *
 *  - `patchEligibility.ts` (ring-aware; scope = the device's ring)
 *  - `readManualInstallApprovedPatchIds` below: the manual-install gate of
 *    `routes/devices/patches.ts` and of `POST /patches/install` (ring-agnostic)
 *  - `vulnerabilityRemediation.ts` (ring-agnostic)
 *  - `installPatchesRevalidation.ts` (scope = the ring the device is in at delivery)
 */
import { and, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../db';
import { readOwnPartnerAxisRows } from '../db/partnerAxisRead';
import { uuidIsOneOf } from '../db/sqlValues';
import { patchApprovals } from '../db/schema';

export interface ManualDecisionRow {
  patchId: string;
  status: string;
  ringId: string | null;
  updatedAt: Date | string | null;
  /** Read for `deferred` rows only; null or absent = no end date. */
  deferUntil?: Date | string | null;
}

/**
 * Which rows apply:
 *  - `{ ringId }` — this ring's rows plus partner-wide (null ring) rows.
 *  - `'any'` — every row, for readers with no ring context. Still latest-wins
 *    across all rings: a decline denies only until a NEWER approval (any ring
 *    or blanket) supersedes it. It is not a permanent per-ring veto; the full
 *    ring-aware verdict lives in `patchEligibility.ts`.
 */
export type ManualDecisionScope = { ringId: string | null } | 'any';

export interface ManualDecisions {
  approved: Set<string>;
  declined: Set<string>;
  /** Waiting patches and when their deferral ends (null = until somebody decides). Always empty for `'any'`. */
  deferred: Map<string, Date | null>;
}

/** The row's deferral as of `now`: when it ends (null = no end), or undefined when it is not a running deferral. */
export function runningDeferralEnd(row: Pick<ManualDecisionRow, 'status' | 'deferUntil'>, now: Date): Date | null | undefined {
  if (row.status !== 'deferred') return undefined;
  if (row.deferUntil === null || row.deferUntil === undefined) return null;
  const until = new Date(row.deferUntil);
  // An unreadable date is no end date: keep waiting rather than install.
  if (!Number.isFinite(until.getTime())) return null;
  return until.getTime() > now.getTime() ? until : undefined;
}

/** On a timestamp tie the more cautious decision wins. */
const TIE_RANK: Record<string, number> = { rejected: 2, deferred: 1, approved: 0 };

/**
 * Latest decision wins (`updatedAt`); a TIE resolves to the decline
 * (fail-closed), then to the deferral. A missing/invalid timestamp counts as
 * time 0 (oldest) — unreachable in practice, `updated_at` is NOT NULL. Rows with
 * another status, and deferrals whose date has come, are ignored.
 *
 * `'any'` ignores deferrals: it is the gate of a technician's install, which a
 * waiting patch does not stop when it is approved (a deferral belongs to a ring's
 * scheduled runs, and this scope knows no ring).
 */
export function resolveLatestManualDecisions(
  rows: readonly ManualDecisionRow[],
  scope: ManualDecisionScope,
  now: Date = new Date(),
): ManualDecisions {
  const latest = new Map<string, { status: string; at: number; until: Date | null }>();
  for (const row of rows) {
    let until: Date | null = null;
    if (row.status === 'deferred') {
      if (scope === 'any') continue;
      const end = runningDeferralEnd(row, now);
      if (end === undefined) continue;
      until = end;
    } else if (row.status !== 'approved' && row.status !== 'rejected') continue;
    if (scope !== 'any' && row.ringId !== scope.ringId && row.ringId !== null) continue;
    const t = row.updatedAt ? new Date(row.updatedAt).getTime() : 0;
    const at = Number.isFinite(t) ? t : 0;
    const prev = latest.get(row.patchId);
    if (!prev || at > prev.at || (at === prev.at && TIE_RANK[row.status]! > TIE_RANK[prev.status]!)) {
      latest.set(row.patchId, { status: row.status, at, until });
    }
  }
  const decisions: ManualDecisions = { approved: new Set(), declined: new Set(), deferred: new Map() };
  for (const [patchId, d] of latest) {
    if (d.status === 'deferred') decisions.deferred.set(patchId, d.until);
    else (d.status === 'rejected' ? decisions.declined : decisions.approved).add(patchId);
  }
  return decisions;
}

/**
 * When the last deferral that a person made of each patch ended, for the ring:
 * its chosen date, or the approval that came before that date (or without one).
 * A deferral that still runs is not here.
 *
 * An approval written over the deferral's own row keeps the end in `defer_until`
 * (`upsertPatchApproval`). An approval of the other scope, partner-wide or the
 * ring's, leaves the deferral's row as it was.
 */
export function endedDeferrals(rows: readonly ManualDecisionRow[], ringId: string | null, now: Date): Map<string, Date> {
  const time = (value: Date | string | null | undefined): number | null => {
    const t = value ? new Date(value).getTime() : NaN;
    return Number.isFinite(t) ? t : null;
  };
  const inScope = rows.filter((row) => row.ringId === null || row.ringId === ringId);
  const ends = new Map<string, Date>();
  for (const row of inScope) {
    let end = time(row.deferUntil);
    if (row.status === 'deferred') {
      const deferredAt = time(row.updatedAt) ?? 0;
      for (const other of inScope) {
        if (other.patchId !== row.patchId || other.status !== 'approved') continue;
        const approvedAt = time(other.updatedAt);
        if (approvedAt !== null && approvedAt > deferredAt && (end === null || approvedAt < end)) end = approvedAt;
      }
    } else if (row.status !== 'approved') continue;
    if (end === null || end > now.getTime()) continue;
    const known = ends.get(row.patchId);
    if (!known || end > known.getTime()) ends.set(row.patchId, new Date(end));
  }
  return ends;
}

/**
 * The status a patch list shows for each patch: its newest row, whatever the
 * status, with the end of a running deferral; a tie resolves as above. A deferral
 * whose date has come is left out, so the patch reads as waiting for a decision
 * again. One ring's deferral does not stand for the other rings: beside another
 * decision it does not count here (the ring's own list shows it).
 */
export function listedApprovals(
  rows: readonly ManualDecisionRow[],
  now: Date = new Date(),
): Map<string, { status: string; deferUntil: string | null }> {
  type Listed = { at: number; status: string; deferUntil: string | null };
  const newest = new Map<string, Listed>();
  const ringDeferrals = new Map<string, Listed>();
  for (const row of rows) {
    const end = runningDeferralEnd(row, now);
    if (row.status === 'deferred' && end === undefined) continue;
    const into = row.status === 'deferred' && row.ringId !== null ? ringDeferrals : newest;
    const t = row.updatedAt ? new Date(row.updatedAt).getTime() : 0;
    const at = Number.isFinite(t) ? t : 0;
    const prev = into.get(row.patchId);
    const rank = (status: string) => TIE_RANK[status] ?? -1;
    if (!prev || at > prev.at || (at === prev.at && rank(row.status) > rank(prev.status))) {
      into.set(row.patchId, { at, status: row.status, deferUntil: end ? end.toISOString() : null });
    }
  }
  return new Map([...ringDeferrals, ...newest].map(([patchId, { status, deferUntil }]) => [patchId, { status, deferUntil }]));
}

/**
 * The same rule for a reader that asks in SQL whether an approval row stands: no
 * decline and no running deferral of the row's patch, partner-wide or for `ringId`,
 * is as new as or newer than the approval. `approval` names the columns of the
 * approval row.
 *
 * `'any'` is for a count that knows no ring. As in `resolveLatestManualDecisions`,
 * the newest decline or approval of all rings wins. A deferral counts when it was
 * made for all rings: one ring's deferral does not make the others wait.
 */
export function approvalStandsSql(
  approval: { partnerId: SQL; patchId: SQL; updatedAt: SQL },
  ringId: SQL | null | 'any',
): SQL {
  const inScope = ringId === 'any'
    ? sql`(newer.ring_id IS NULL OR newer.status = 'rejected')`
    : ringId ? sql`(newer.ring_id IS NULL OR newer.ring_id = ${ringId})` : sql`newer.ring_id IS NULL`;
  return sql`NOT EXISTS (SELECT 1 FROM patch_approvals newer
    WHERE newer.partner_id = ${approval.partnerId} AND newer.patch_id = ${approval.patchId}
      AND ${inScope}
      AND (newer.status = 'rejected' OR (newer.status = 'deferred'
        AND (newer.defer_until IS NULL OR newer.defer_until > (now() AT TIME ZONE 'UTC'))))
      AND newer.updated_at >= ${approval.updatedAt})`;
}

/**
 * The partner's approved/rejected/deferred decision rows for these patches. Returns the
 * query itself so a caller can wrap it (e.g. `readOwnPartnerAxisRows`).
 */
export function selectManualDecisionRows(partnerId: string, patchIds: string[]) {
  return db
    .select({
      patchId: patchApprovals.patchId,
      status: patchApprovals.status,
      ringId: patchApprovals.ringId,
      updatedAt: patchApprovals.updatedAt,
      deferUntil: patchApprovals.deferUntil,
    })
    .from(patchApprovals)
    .where(
      and(
        eq(patchApprovals.partnerId, partnerId),
        uuidIsOneOf(patchApprovals.patchId, patchIds),
        inArray(patchApprovals.status, ['approved', 'rejected', 'deferred']),
      ),
    );
}

/**
 * The patches a technician may install by hand for this partner: the latest
 * manual decision in any ring is an approval. One rule for the device's own
 * install and the bulk install.
 *
 * `patch_approvals` is partner-axis RLS; an organization-scoped caller reads it
 * through the own-partner SELECT branch, on its own connection (#7647).
 * `partnerId` must be server-derived from an access-checked device's
 * organization, never client-supplied.
 */
export async function readManualInstallApprovedPatchIds(partnerId: string, patchIds: string[]): Promise<Set<string>> {
  if (patchIds.length === 0) return new Set();
  const rows = await readOwnPartnerAxisRows(partnerId, () => selectManualDecisionRows(partnerId, patchIds));
  return resolveLatestManualDecisions(rows, 'any').approved;
}

/**
 * Where a ring's winning decision for a patch lives: `'ring'` when a row for
 * this ring carries the winning status, otherwise `'partner'` (the blanket
 * row). Hint for the UI only — the verdict itself is `resolveLatestManualDecisions`.
 */
export function manualDecisionScope(
  rows: readonly ManualDecisionRow[],
  ringId: string,
  patchId: string,
  verdict: 'approved' | 'rejected' | 'deferred',
): 'ring' | 'partner' {
  // The winner is the NEWEST applicable row carrying the winning status (a
  // newer opposite-status row would have changed the verdict). A timestamp tie
  // attributes to the ring's own row.
  let best: { at: number; scope: 'ring' | 'partner' } | null = null;
  for (const r of rows) {
    if (r.patchId !== patchId || r.status !== verdict) continue;
    if (r.ringId !== null && r.ringId !== ringId) continue;
    const t = r.updatedAt ? new Date(r.updatedAt).getTime() : 0;
    const at = Number.isFinite(t) ? t : 0;
    const scope = r.ringId === null ? 'partner' : 'ring';
    if (!best || at > best.at || (at === best.at && scope === 'ring')) best = { at, scope };
  }
  return best?.scope ?? 'partner';
}

/**
 * Ring-view read: this ring's rows PLUS partner-wide (`ring_id IS NULL`) rows,
 * every status, for the partner. Feed the result to `resolveLatestManualDecisions`
 * with `{ ringId }` — the same resolution `patchEligibility.ts` uses — so the
 * ring UI never disagrees with what the evaluator installs (#9633). Rows of
 * OTHER rings are never returned. `patchIds` omitted = the whole partner.
 */
export function selectRingScopedApprovalRows(partnerId: string, ringId: string, patchIds?: string[]) {
  return db
    .select({
      patchId: patchApprovals.patchId,
      status: patchApprovals.status,
      ringId: patchApprovals.ringId,
      updatedAt: patchApprovals.updatedAt,
      deferUntil: patchApprovals.deferUntil,
    })
    .from(patchApprovals)
    .where(
      and(
        eq(patchApprovals.partnerId, partnerId),
        or(eq(patchApprovals.ringId, ringId), isNull(patchApprovals.ringId)),
        ...(patchIds ? [inArray(patchApprovals.patchId, patchIds)] : []),
      ),
    );
}
