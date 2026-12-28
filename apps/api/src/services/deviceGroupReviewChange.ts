/**
 * A group save that moves a group into or out of review (#13824, contract C7).
 *
 * A group is reviewed when the execution-target judge refuses it only because
 * a field the device reports decides who is in it: jobs on it run on the
 * devices a person admitted. A rule edit can move the saved group, and every
 * group whose rule references it, into review (its jobs then run on nothing
 * until a person admits devices) or out of it (its jobs run on its members
 * again, and the admissions end). Either way the save needs a confirmation
 * bound to each changed group's revision; only a person in an interactive
 * session may confirm leaving review.
 *
 * `deviceGroupSave.ts` takes a snapshot of the saved group and its
 * referencing groups before it writes, writes, takes another, and asks
 * {@link decideReviewChanges} what the save may do.
 */
import { sql } from 'drizzle-orm';
import { ERROR_CODES, type GroupReviewChange, type GroupReviewChangeConfirmation } from '@breeze/shared';
import { db, runAfterDbContextCommit } from '../db';
import { createAuditLogAsync } from './auditService';
import { buildAuditLogParams, ANONYMOUS_ACTOR_ID, requestLikeFromSnapshot, type RequestLike } from './auditEvents';
import { runOutsideAuditRequestTracking } from './auditRequestTracking';
import { groupExecutionKinds, groupRunCounts, type GroupExecutionKind } from './executionGroupMembers';
import { createRuleAloneScan } from './executionTargetGating';
import { listGroupExecutionConsumers, type ConsumerReader } from './groupConsumers';

export { confirmReviewChangeSchema } from './deviceGroupReviewChangeSchema';

const key = (id: string) => id.toLowerCase();


export type ReviewDirection = 'enter' | 'exit';

export interface ReviewChange { groupId: string; direction: ReviewDirection }

/** What the caller sent and who it is. */
export interface ReviewChangeOptions {
  /** `confirmReviewChange` from the request. */
  confirm?: readonly GroupReviewChangeConfirmation[];
  /** A person in an interactive session: only then may a save leave review. */
  interactive: boolean;
  /** Who saves, for the review audit rows; absent: a system actor. */
  actor?: { userId: string; email?: string; request: RequestLike; requestId?: string };
  /**
   * Who reads the 409's consumer lists: a consumer is named only when this
   * caller could read it through its own API. Absent: none is named.
   */
  consumerReader?: ConsumerReader;
}

/** The groups whose reviewability differs between two snapshots, in `groupIds` order. */
export function reviewChangesBetween(
  groupIds: readonly string[],
  before: ReadonlyMap<string, GroupExecutionKind>,
  after: ReadonlyMap<string, GroupExecutionKind>,
): ReviewChange[] {
  const changes: ReviewChange[] = [];
  for (const groupId of groupIds) {
    const was = before.get(key(groupId)) === 'admissions';
    const is = after.get(key(groupId)) === 'admissions';
    if (was !== is) changes.push({ groupId, direction: is ? 'enter' : 'exit' });
  }
  return changes;
}

export type ReviewDecision =
  | { kind: 'confirmed' }
  | { kind: 'confirmation_required' }
  | { kind: 'revision_changed'; groupId: string; currentRevision: number }
  | { kind: 'exit_requires_person' };

/**
 * What a save may do with `changes`, given the caller's confirmations and each
 * group's revision before the save (lower-case ids).
 */
export function decideReviewChanges(
  changes: readonly ReviewChange[],
  confirm: readonly GroupReviewChangeConfirmation[],
  revisions: ReadonlyMap<string, number>,
  interactive: boolean,
): ReviewDecision {
  if (changes.length === 0) return { kind: 'confirmed' };
  let missing = false;
  for (const change of changes) {
    const confirmation = confirm.find((c) => key(c.groupId) === key(change.groupId) && c.direction === change.direction);
    if (!confirmation) {
      missing = true;
      continue;
    }
    const current = revisions.get(key(change.groupId));
    // A confirmation binds to the revision the person saw: with none read, it binds to nothing.
    if (current === undefined) {
      missing = true;
      continue;
    }
    if (confirmation.revision !== current) {
      return { kind: 'revision_changed', groupId: change.groupId, currentRevision: current };
    }
  }
  if (missing) return { kind: 'confirmation_required' };
  if (!interactive && changes.some((change) => change.direction === 'exit')) return { kind: 'exit_requires_person' };
  return { kind: 'confirmed' };
}

/** One group's state as a save sees it before or after it writes. */
export interface ReviewSnapshot {
  kinds: Map<string, GroupExecutionKind>;
  revisions: Map<string, number>;
  members: Map<string, number>;
  admitted: Map<string, number>;
}

/**
 * The saved group and the groups whose rules reference it, read in the save's
 * transaction. `byRuleAlone`: each group is judged by its current rules alone,
 * its stored field list left out: the state a partner-wide group heads to
 * once its queued evaluation narrows that list (`createRuleAloneScan`).
 */
export async function readReviewSnapshot(groupIds: readonly string[], options: { byRuleAlone?: boolean } = {}): Promise<ReviewSnapshot> {
  const ids = [...new Map(groupIds.map((id) => [key(id), id])).values()];
  const kinds = await groupExecutionKinds(ids, options.byRuleAlone ? { scan: await createRuleAloneScan(ids) } : {});
  const revisionRows = ids.length === 0 ? [] : Array.from(await db.execute<{ id: string; filter_revision: number }>(sql`
    SELECT id, filter_revision FROM device_groups WHERE id = ANY(${sql.param(ids)}::uuid[])
  `));
  const { members, admitted } = await groupRunCounts(ids);
  return { kinds, revisions: new Map(revisionRows.map((row) => [key(row.id), row.filter_revision])), members, admitted };
}

/** How many devices a group runs on in a snapshot. */
function runsOn(snapshot: ReviewSnapshot, groupId: string): number {
  const kind = snapshot.kinds.get(key(groupId));
  if (kind === 'members') return snapshot.members.get(key(groupId)) ?? 0;
  if (kind === 'admissions') return snapshot.admitted.get(key(groupId)) ?? 0;
  return 0;
}

/**
 * The body of 409 GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED. An entry starts
 * with no admissions (every entry starts a fresh set), so it runs on none; an
 * exit runs on the group's members as the save leaves them. Each change names
 * the consumers `reader` may read and counts the others by kind
 * (`consumersHidden`, absent when there are none).
 */
export async function reviewChangeBody(
  changes: readonly ReviewChange[],
  before: ReviewSnapshot,
  after: Pick<ReviewSnapshot, 'kinds' | 'members'> & Partial<Pick<ReviewSnapshot, 'admitted'>>,
  reader: ConsumerReader | undefined,
): Promise<Record<string, unknown>> {
  const listed: GroupReviewChange[] = [];
  for (const change of changes) {
    const { consumers, total, hidden } = await listGroupExecutionConsumers(change.groupId, reader);
    const afterKind = after.kinds.get(key(change.groupId));
    listed.push({
      groupId: change.groupId,
      direction: change.direction,
      revision: before.revisions.get(key(change.groupId)) ?? 0,
      effect: {
        runsOnBefore: runsOn(before, change.groupId),
        runsOnAfter: change.direction === 'enter' || afterKind !== 'members' ? 0 : after.members.get(key(change.groupId)) ?? 0,
        consumers,
        consumersTotal: total,
        ...(Object.keys(hidden).length > 0 ? { consumersHidden: hidden } : {}),
      },
    });
  }
  return {
    error: 'This change moves a device group into or out of review. Jobs on a group in review run only on the devices a person admits. '
      + 'Confirm each change to save.',
    code: ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED,
    changes: listed,
  };
}

export const REVIEW_EXIT_REQUIRES_PERSON_BODY = {
  error: 'Only a person signed in to the dashboard can take a device group out of review.',
  code: ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON,
} as const;

/**
 * The save would move a group the caller cannot read and write into or out of
 * review. The answer names no group and lists no change, consumer or count:
 * someone with access to every affected group makes the change.
 */
export const REVIEW_CHANGE_OUTSIDE_ACCESS_BODY = {
  error: 'This change would move a device group you do not have access to into or out of review, so nothing was saved. '
    + 'Ask someone with access to every affected group to make it.',
  code: ERROR_CODES.GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS,
} as const;

export function reviewRevisionChangedBody(groupId: string, currentRevision: number): Record<string, unknown> {
  return {
    error: 'A device group changed after you confirmed this change, so nothing was saved. Reload it and save again.',
    code: ERROR_CODES.GROUP_REVISION_CHANGED,
    groupId,
    currentRevision,
  };
}

/** Deletes a group's admissions in the save's transaction; returns how many rows ended, per organization. */
export async function clearGroupAdmissions(groupId: string): Promise<Map<string, number>> {
  const rows = Array.from(await db.execute<{ org_id: string; n: number }>(sql`
    WITH gone AS (DELETE FROM device_group_admissions WHERE group_id = ${groupId}::uuid RETURNING org_id)
    SELECT org_id, count(*)::int AS n FROM gone GROUP BY org_id
  `));
  return new Map(rows.map((row) => [row.org_id, Number(row.n)]));
}

/** What a confirmed save did to one group, for its audit rows. */
export interface AppliedReviewChange extends ReviewChange {
  /** The group's owner: its organization, or (a partner-wide group) its partner. */
  orgId: string | null;
  partnerId: string | null;
  revision: number;
  /** Admissions the save ended, per organization. */
  cleared: Map<string, number>;
}

/**
 * `device_group.review.entered` / `.left` per changed group and
 * `device_group.admission.cleared` per organization whose admissions ended,
 * written once the save's transaction commits (none on a rollback).
 */
export function auditAppliedReviewChanges(applied: readonly AppliedReviewChange[], actor: ReviewChangeOptions['actor']): void {
  if (applied.length === 0) return;
  const rows = applied.flatMap((change) => {
    const base = {
      actorType: actor ? 'user' as const : 'system' as const,
      actorId: actor?.userId ?? ANONYMOUS_ACTOR_ID,
      actorEmail: actor?.email,
      resourceType: 'device_group',
      resourceId: change.groupId,
      result: 'success' as const,
    };
    const requestId = actor?.requestId ? { requestId: actor.requestId } : {};
    return [
      {
        ...base,
        orgId: change.orgId,
        ...(change.orgId === null && change.partnerId ? { partnerId: change.partnerId } : {}),
        action: change.direction === 'enter' ? 'device_group.review.entered' : 'device_group.review.left',
        details: { ...requestId, revision: change.revision },
      },
      ...[...change.cleared].map(([orgId, count]) => ({
        ...base,
        orgId,
        action: 'device_group.admission.cleared',
        details: { ...requestId, count, cause: change.direction === 'enter' ? 'review_entered' : 'review_left' },
      })),
    ];
  });
  const request = actor?.request ?? requestLikeFromSnapshot({});
  runAfterDbContextCommit('deviceGroup.reviewChange.audit', () =>
    runOutsideAuditRequestTracking(() => Promise.all(rows.map((row) => createAuditLogAsync(buildAuditLogParams(request, row))))));
}
