import { and, eq, isNull } from 'drizzle-orm';
import type { db } from '../../db';
import { reports } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../../services/permissions';
import {
  decodeSiteScope,
  isSiteScopeSubset,
  persistedSiteScopeValues,
  siteScopeFingerprint,
  type PersistedSiteScopeColumns,
  type ReportExecutionAuthority,
  type ReportOwner,
  type SiteScopeV1,
} from '../../services/siteScope';
import { callerMaySetEmailRecipients } from './recipientGate';
import {
  decodeOwnerKey,
  reportOwnerCondition,
  reportOwnerOfRow,
  resolveReportOwnerAuthority,
} from './helpers';

/**
 * A scheduled report runs as its stamped execution user: the worker re-checks
 * that user's live `reports:export` authority before every run and mails the
 * result to the report's recipients. Whoever last changed who receives the
 * report becomes that user, so the person accountable for a delivery list is
 * the person who chose it.
 *
 * - The stamp moves only when the recipient set changes, and only to a caller
 *   who passes the recipient rule (export permission + MFA). Every writer that
 *   adds a recipient already requires that, so a widening always re-stamps; a
 *   narrowing by a caller without export (dropping a contact or the typed
 *   list) leaves the stamp with the user who approved the larger set.
 * - The stored site scope is kept: the caller's live scope already covers it
 *   (every writer refuses a caller whose scope does not), so the report's
 *   content does not change with the stamp. Widening the scope stays the
 *   explicit `POST /reports/:id/reauthorize`.
 * - A series child always runs as its series owner, and a definition stamped
 *   for the platform or a portal user, or never stamped (legacy), is left as
 *   it is.
 * - The new stamp is computed from the row as it stands under its own lock,
 *   never from a copy read earlier, so a reauthorize or another re-stamp that
 *   committed in between is kept. Writers lock the row (`lockReportForRecipientChange`)
 *   before they write a recipient, the order PUT and reauthorize use.
 */

/** Lower-cased, trimmed, de-duplicated and sorted, so case and order never count as a change. */
export function normalizedEmailRecipientSet(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(
    list
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value.length > 0),
  )].sort();
}

export function emailRecipientSetChanged(before: unknown, after: unknown): boolean {
  const left = normalizedEmailRecipientSet(before);
  const right = normalizedEmailRecipientSet(after);
  return left.length !== right.length || left.some((value, index) => value !== right[index]);
}

/**
 * The execution columns for a recipient change by `authority`'s user, keeping
 * the stored scope. Null when the definition keeps its stamp (see above).
 */
export function recipientChangeStamp(
  authority: ReportExecutionAuthority,
  storedScope: SiteScopeV1,
  storedPrincipalKind: string | null | undefined,
): PersistedSiteScopeColumns | null {
  if (authority.principalKind !== 'user') return null;
  if (storedPrincipalKind !== 'user') return null;
  if (storedScope.kind === 'legacy_unscoped') return null;
  return persistedSiteScopeValues({
    principalKind: 'user',
    principalUserId: authority.principalUserId,
    scope: storedScope,
    capturedAt: new Date(),
    fingerprint: siteScopeFingerprint(storedScope),
  });
}

/** The report whose recipients changed: its id and owner columns are enough; the rest is re-read under lock. */
export type RecipientRestampTarget = {
  id: string;
  orgId: string | null;
  partnerId?: string | null;
};

type RestampExecutor = Pick<typeof db, 'select' | 'update'>;

/**
 * Locks the report row for a recipient write. Called first in the writer's
 * transaction, before the recipient row is written, so two writers on one
 * report queue on this lock rather than on each other's foreign-key locks.
 * Answers the row's series id as it stands under the lock (so a writer picks
 * its series-override or standalone path from the current row), or null when
 * the row is gone.
 */
export async function lockReportForRecipientChange(
  executor: Pick<typeof db, 'select'>,
  reportId: string,
): Promise<{ seriesId: string | null } | null> {
  const [locked] = await executor
    .select({ id: reports.id, seriesId: reports.seriesId })
    .from(reports)
    .where(eq(reports.id, reportId))
    .limit(1)
    .for('update');
  return locked ? { seriesId: locked.seriesId ?? null } : null;
}

export type RecipientRestampOutcome =
  | 'restamped'
  /** Series child, legacy, platform- or portal-stamped: it keeps its stamp by design. */
  | 'kept_by_design'
  /** The caller does not pass the recipient rule (export permission + MFA). */
  | 'caller_fails_rule'
  /** The caller has no live write authority over the report, its live scope does not cover the stored scope, or the stored scope cannot be read. */
  | 'caller_cannot_cover'
  | 'not_found';

function lockedExecutionColumns() {
  return {
    seriesId: reports.seriesId,
    executionScopeVersion: reports.executionScopeVersion,
    executionScopeKind: reports.executionScopeKind,
    executionScopeSiteIds: reports.executionScopeSiteIds,
    executionScopeUserId: reports.executionScopeUserId,
    executionScopeFingerprint: reports.executionScopeFingerprint,
    executionScopeCapturedAt: reports.executionScopeCapturedAt,
    executionScopePrincipalKind: reports.executionScopePrincipalKind,
  };
}

/**
 * Whether the caller's live authority covers `report`'s stored scope, read
 * under the report row's lock: the check the recipient routes make (through
 * `getReportWithOwnerCheck`) before they let a caller change who receives a
 * report. A series child keeps its series owner's stamp, so a recipient
 * change on one is never re-stamped, but it still needs this check.
 * Reads and locks; writes nothing.
 */
export async function callerCoversReportScope(
  executor: Pick<typeof db, 'select'>,
  report: RecipientRestampTarget,
  auth: AuthContext,
): Promise<boolean> {
  const owner = reportOwnerOfRow(report);
  if (!owner) return false;
  const [locked] = await executor
    .select(lockedExecutionColumns())
    .from(reports)
    .where(and(eq(reports.id, report.id), reportOwnerCondition(owner)))
    .limit(1)
    .for('update');
  if (!locked) return false;

  const live = await resolveReportOwnerAuthority(auth, owner, 'write');
  if (!live.ok || live.authority.scope.kind === 'legacy_unscoped') return false;
  try {
    const storedScope = decodeSiteScope(locked as unknown as PersistedSiteScopeColumns, decodeOwnerKey(owner));
    return isSiteScopeSubset(storedScope, live.authority.scope);
  } catch {
    return false;
  }
}

/**
 * What a recipient change by the caller would do to `report`'s stamp, decided
 * under the report row's lock and written by `applyRecipientRestamp`. Split so
 * a writer that re-stamps several reports can check every one of them before
 * it writes any (a refusal answered inside the request transaction commits
 * whatever was written before it).
 */
export type RecipientRestampPlan =
  | { outcome: 'restamp'; reportId: string; owner: ReportOwner; stamp: PersistedSiteScopeColumns }
  | { outcome: Exclude<RecipientRestampOutcome, 'restamped'> };

/** Reads and locks; writes nothing. */
export async function planRecipientRestamp(
  executor: Pick<typeof db, 'select'>,
  report: RecipientRestampTarget,
  auth: AuthContext,
  permissions: UserPermissions | undefined,
): Promise<RecipientRestampPlan> {
  if (!callerMaySetEmailRecipients(auth, permissions)) return { outcome: 'caller_fails_rule' };
  const owner = reportOwnerOfRow(report);
  if (!owner) return { outcome: 'not_found' };

  const [locked] = await executor
    .select(lockedExecutionColumns())
    .from(reports)
    .where(and(eq(reports.id, report.id), reportOwnerCondition(owner)))
    .limit(1)
    .for('update');
  if (!locked) return { outcome: 'not_found' };

  // The caller's live scope must cover the stored scope whatever happens to
  // the stamp: a definition that keeps its stamp by design (series child,
  // legacy, platform- or portal-stamped) still has its recipients changed by
  // this caller. The same check as callerCoversReportScope.
  const live = await resolveReportOwnerAuthority(auth, owner, 'write');
  if (!live.ok || live.authority.scope.kind === 'legacy_unscoped') return { outcome: 'caller_cannot_cover' };

  let storedScope: SiteScopeV1;
  try {
    storedScope = decodeSiteScope(locked as unknown as PersistedSiteScopeColumns, decodeOwnerKey(owner));
  } catch {
    return { outcome: 'caller_cannot_cover' };
  }
  if (!isSiteScopeSubset(storedScope, live.authority.scope)) return { outcome: 'caller_cannot_cover' };

  if (typeof locked.seriesId === 'string') return { outcome: 'kept_by_design' };
  const stamp = recipientChangeStamp(live.authority, storedScope, locked.executionScopePrincipalKind);
  if (!stamp) return { outcome: 'kept_by_design' };
  return { outcome: 'restamp', reportId: report.id, owner, stamp };
}

/** Writes a stamp `planRecipientRestamp` decided, in the transaction that still holds the row's lock. */
export async function applyRecipientRestamp(
  executor: Pick<typeof db, 'update'>,
  plan: Extract<RecipientRestampPlan, { outcome: 'restamp' }>,
): Promise<void> {
  await executor
    .update(reports)
    .set({ ...plan.stamp, updatedAt: new Date() })
    .where(and(
      eq(reports.id, plan.reportId),
      reportOwnerCondition(plan.owner),
      isNull(reports.seriesId),
    ));
}

/**
 * Re-stamps `report` to the caller after a recipient change the caller has
 * just written (or is about to write) in the same transaction.
 */
export async function restampForRecipientChange(
  executor: RestampExecutor,
  report: RecipientRestampTarget,
  auth: AuthContext,
  permissions: UserPermissions | undefined,
): Promise<RecipientRestampOutcome> {
  const plan = await planRecipientRestamp(executor, report, auth, permissions);
  if (plan.outcome !== 'restamp') return plan.outcome;
  await applyRecipientRestamp(executor, plan);
  return 'restamped';
}

/** `restampForRecipientChange`, answering only whether the stamp moved. */
export async function restampAfterRecipientChange(
  executor: RestampExecutor,
  report: RecipientRestampTarget,
  auth: AuthContext,
  permissions: UserPermissions | undefined,
): Promise<boolean> {
  return (await restampForRecipientChange(executor, report, auth, permissions)) === 'restamped';
}
