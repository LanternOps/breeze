/**
 * Partner membership lock order, shared by both evaluators:
 * 1. ALL partner group rows, ordered by id, FOR KEY SHARE.
 * 2. ALL distinct (group, org) advisory keys in signed bigint order (for the
 *    per-device writer, its org-owned candidates' keys too; see below).
 * 3. Read/evaluate the diff. Only for a nonempty diff, acquire the org export
 *    lock BEFORE any membership/log/device row write, then recheck insert orgs.
 *    (The per-device job first tries the shared keys of the org groups that
 *    reference a changing group; see below, #13918.)
 * 4. Write memberships/logs. No group/advisory lock follows a membership write.
 *
 * The per-device writer (evaluateDeviceGroupMemberships) first takes its
 * device's re-evaluation key (deviceMembershipDiff.ts), holding nothing, then
 * steps 1-2. Its step 3 evaluates every candidate group before the export
 * lock; under it, it rechecks the device and the planned groups and evaluates
 * a changed group again over the already-locked set only (#13870).
 *
 * Org group lock order (#13917). The per-device writer takes the shared
 * (group, device org) key of EVERY candidate, org-owned and partner-wide, in
 * one statement after the partner rows are locked (step 2), then reads the
 * candidates again. An org group save that may change members takes the
 * exclusive keys of the saved group and of every group whose rule references
 * it, in one statement, as its FIRST lock, holding nothing:
 *   save:  (group, org) keys X, sorted -> group rows FOR NO KEY UPDATE, id order
 *          -> org export lock -> membership rows -> stamp of its own group rows
 *   job:   device key (1000401) -> partner group rows KEY SHARE -> (group, org)
 *          keys S, sorted -> read phase -> keys S of the org groups that
 *          reference a changing group, TRIED (a miss rolls the job back for a
 *          retry; #13918) -> org export lock
 *          -> membership rows -> device row (touch trigger)
 *   sweep: group row FOR NO KEY UPDATE -> org export lock -> membership rows
 *          (no key: it evaluates the stored rule, which only a save changes,
 *          and the group row already orders it against saves)
 * A save waiting for a key holds no lock, so nothing waits on it. A job holds
 * its keys while it waits for the export lock; the export lock holder (a save
 * past its keys, a sweep, a lifecycle writer) never requests a (group, org) key.
 * The saved-filter conversion holds its organization's row when it reaches
 * this point, so it only tries the keys and retries the row later on a miss.
 *
 * Per-device writers hold shared advisory keys; a whole-group writer holds the
 * keys of its groups exclusively (ONE for a partner-wide group's evaluation).
 * Every multi-key holder takes its keys in one statement in ascending signed
 * bigint order and never WAITS for another key after them (the job's later
 * keys are only tried), so advisory waits are acyclic.
 * KEY SHARE protects deletion/key changes without conflicting with
 * non-key filter revision updates.
 *
 * Export locks precede membership row locks, matching executeOrgMerge's Phase B (orgMerge.ts) and
 * moveDeviceOrgInTransaction's breeze_rehome_device_custom_field_values call.
 * Those lifecycle writers can therefore finish while an evaluator waits on
 * export admission: it holds no membership/device row locks yet. A moved
 * device is excluded by the post-lock org recheck; deletes include the org.
 * One org per fresh transaction prevents descending export locks across orgs.
 * Discovery closes its context before evaluation; finalization has its own
 * short transaction. Never acquire advisory keys inside an org export context.
 */
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { deviceGroupMemberships, deviceGroups, devices, groupMembershipLog, organizations } from '../db/schema';
import { acquireGroupOrgMembershipLocks, acquireMembershipExportOrgLock, acquirePartnerGroupRowLocks } from './deviceGroupOwnership';
import { GroupEvaluationError, resolveEffectiveGroupMembers, schedulePeripheralMembershipChanges } from './groupMembership';
import { excludeQuickSupportOrgs } from './quickSupportOrg';
import { beginStatusGroupEvaluation } from './statusGroupPresence';
import { notHoldingOrgCondition } from './unassignedPool/selectorPredicate';

export const PARTNER_GROUP_ORG_PAGE_SIZE = 50;

export interface PartnerGroupOrgResult {
  orgId: string;
  ok: boolean;
  status: 'evaluated' | 'failed' | 'superseded' | 'gone' | 'skipped';
  added: number;
  removed: number;
  matched: number;
  filterMs: number;
  error?: string;
}

/** Cursor pagination deliberately has no partner-wide organization count cap. */
export async function listPartnerGroupEvaluationOrgIds(
  partnerId: string,
  afterOrgId: string | null,
  limit = PARTNER_GROUP_ORG_PAGE_SIZE,
): Promise<string[]> {
  return runOutsideDbContext(() => withSystemDbAccessContext(async () => {
    const rows = await db.select({ id: organizations.id }).from(organizations).where(and(
      eq(organizations.partnerId, partnerId),
      excludeQuickSupportOrgs(),
      notHoldingOrgCondition(),
      afterOrgId ? gt(organizations.id, afterOrgId) : undefined,
    )).orderBy(asc(organizations.id)).limit(limit);
    return rows.map(({ id }) => id);
  }, 'partnerGroupEvaluation.discover'));
}

/** Always opens a fresh transaction, never an ambient transaction's savepoint. */
export async function evaluatePartnerGroupForOrg(
  groupId: string,
  orgId: string,
  opts: { expectedRevision?: number } = {},
): Promise<PartnerGroupOrgResult> {
  const empty = { orgId, added: 0, removed: 0, matched: 0, filterMs: 0 };
  let filterMs = 0;
  try {
    return await runOutsideDbContext(() => withSystemDbAccessContext(async (): Promise<PartnerGroupOrgResult> => {
      await acquirePartnerGroupRowLocks([groupId]);
      const [group] = await db.select().from(deviceGroups).where(eq(deviceGroups.id, groupId)).limit(1);
      // A NULL filter resolves to "matches nothing"; diffing that would delete
      // every unpinned member in every org. Write nothing, exactly as the
      // org-group evaluator (evaluateGroupMembership) returns early.
      if (!group || group.orgId !== null || group.partnerId === null || group.type !== 'dynamic'
        || group.filterConditions === null) {
        return { ...empty, ok: true, status: 'gone' };
      }
      if (opts.expectedRevision !== undefined && group.filterRevision !== opts.expectedRevision) {
        return { ...empty, ok: true, status: 'superseded' };
      }
      const [org] = await db.select({ id: organizations.id }).from(organizations).where(and(
        eq(organizations.id, orgId), eq(organizations.partnerId, group.partnerId),
        excludeQuickSupportOrgs(), notHoldingOrgCondition(),
      )).limit(1);
      if (!org) return { ...empty, ok: true, status: 'skipped' };

      await acquireGroupOrgMembershipLocks([{ groupId, orgId }], 'exclusive');
      // KEY SHARE admits filter edits. A writer that waited for membership
      // admission must observe the definition committed by the preceding
      // writer, rather than undoing its result with the pre-wait snapshot.
      const [freshGroup] = await db.select().from(deviceGroups).where(eq(deviceGroups.id, groupId)).limit(1);
      if (!freshGroup || freshGroup.orgId !== null || freshGroup.partnerId === null
        || freshGroup.type !== 'dynamic' || freshGroup.filterConditions === null) {
        return { ...empty, ok: true, status: 'gone' };
      }
      if (opts.expectedRevision !== undefined && freshGroup.filterRevision !== opts.expectedRevision) {
        return { ...empty, ok: true, status: 'superseded' };
      }
      // Before any device is read (see evaluateGroupMembership, #13956).
      await beginStatusGroupEvaluation(orgId);
      const started = performance.now();
      let effective;
      try {
        effective = await resolveEffectiveGroupMembers(freshGroup, orgId);
      } finally {
        filterMs = performance.now() - started;
      }
      filterMs = effective.filterMs;
      const current = await db.select({ deviceId: deviceGroupMemberships.deviceId, isPinned: deviceGroupMemberships.isPinned })
        .from(deviceGroupMemberships).where(and(
          eq(deviceGroupMemberships.groupId, groupId), eq(deviceGroupMemberships.orgId, orgId),
        ));
      const existingIds = new Set(current.map(({ deviceId }) => deviceId));
      const toAdd = [...effective.matched].filter((id) => !existingIds.has(id));
      const toRemove = current.filter(({ deviceId, isPinned }) => !isPinned && !effective.matched.has(deviceId))
        .map(({ deviceId }) => deviceId);
      const added: string[] = [];
      const removed: string[] = [];
      if (toAdd.length > 0 || toRemove.length > 0) {
        await acquireMembershipExportOrgLock(orgId);
      }
      if (toAdd.length > 0) {
        // Export admission may have waited for an org move/merge. Its commits
        // are now visible; never reinsert the old org from the filter snapshot.
        const eligible = await db.select({ id: devices.id }).from(devices).where(and(
          eq(devices.orgId, orgId), inArray(devices.id, toAdd),
        ));
        if (eligible.length > 0) {
          const inserted = await db.insert(deviceGroupMemberships).values(eligible.map(({ id }): typeof deviceGroupMemberships.$inferInsert => ({
            deviceId: id, groupId, orgId, addedBy: 'dynamic_rule',
          }))).onConflictDoNothing().returning({ deviceId: deviceGroupMemberships.deviceId });
          added.push(...inserted.map(({ deviceId }) => deviceId));
        }
      }
      if (toRemove.length > 0) {
        const deleted = await db.delete(deviceGroupMemberships).where(and(
          eq(deviceGroupMemberships.groupId, groupId), eq(deviceGroupMemberships.orgId, orgId),
          inArray(deviceGroupMemberships.deviceId, toRemove),
        )).returning({ deviceId: deviceGroupMemberships.deviceId });
        removed.push(...deleted.map(({ deviceId }) => deviceId));
      }
      const logs: (typeof groupMembershipLog.$inferInsert)[] = [
        ...added.map((deviceId): typeof groupMembershipLog.$inferInsert => ({
          deviceId, groupId, orgId, action: 'added', reason: 'filter_match',
        })),
        ...removed.map((deviceId): typeof groupMembershipLog.$inferInsert => ({
          deviceId, groupId, orgId, action: 'removed', reason: 'filter_unmatch',
        })),
      ];
      if (logs.length > 0) {
        await db.insert(groupMembershipLog).values(logs);
        await schedulePeripheralMembershipChanges([...added, ...removed], 'dynamic_membership_changed');
      }
      return { orgId, ok: true, status: 'evaluated', added: added.length, removed: removed.length,
        matched: effective.matched.size, filterMs };
    }, 'partnerGroupEvaluation.org'));
  } catch (error) {
    // Caught OUTSIDE the context, so any partial write has rolled back. Only an
    // org-local, deterministic evaluation failure (invalid filter, filter
    // engine error/timeout) becomes a per-org `failed` that keeps the previous
    // members. Anything else (40P01, connection loss, RLS, a bug) is rethrown
    // so BullMQ retries the page; per-org work is idempotent.
    if (!(error instanceof GroupEvaluationError)) throw error;
    console.error(`[partnerGroupEvaluation] group ${groupId} org ${orgId} not evaluated (${error.reason}):`, error.cause ?? error);
    return { ...empty, filterMs, ok: false, status: 'failed', error: error.message };
  }
}
