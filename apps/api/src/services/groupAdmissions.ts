/**
 * A person's decisions about a reviewed device group's members (#13824,
 * contract C6): the review list (`GET /groups/:id/admissions`) and the
 * decisions themselves (`POST /groups/:id/admissions`, `routes/groupsAdmissions.ts`).
 *
 * A reviewed group is one the execution-target judge refuses only because a
 * field the device reports decides who is in it (`reviewable`,
 * `deviceGroupTargetJudge.ts`). Its rule proposes; a person admits. Jobs run
 * on the admitted devices (`executionGroupMembers.ts`).
 *
 * Decisions run in the caller's request context, in one savepoint: the group
 * row is locked (FOR SHARE, so a save that changes the rule waits, or is seen
 * at its new revision), its revision and reviewability are checked, the
 * named devices are locked (FOR SHARE) and re-read, each device gets an
 * outcome, and the rows and their audit rows are written. A failure of any
 * write, the audit rows included, undoes all of it.
 *
 * A partner-wide group (#13824 A4a) holds devices of every organization of its
 * partner: its review list spans the organizations the caller can see, and a
 * decision covers devices of several organizations, with one audit row per
 * organization. Who may decide is the route's check (`canManagePartnerWidePolicies`).
 */
import { eq, sql, type SQL } from 'drizzle-orm';
import type {
  GroupAdmissionAction,
  GroupAdmissionCounts,
  GroupAdmissionDevice,
  GroupAdmissionOrgCounts,
  GroupAdmissionOutcome,
  GroupAdmissionState,
} from '@breeze/shared';
import { ERROR_CODES } from '@breeze/shared';
import { db, withDbTransaction } from '../db';
import { auditLogs, deviceGroups } from '../db/schema';
import { buildAuditLogParams, type RequestLike } from './auditEvents';
import { markRequestAuditWritten } from './auditRequestTracking';
import { reviewableGroupIds } from './executionGroupMembers';
import { schedulePeripheralReconcileForGroupStanding } from './peripheralLinkReconcileTrigger';
import { createRuleAloneScan } from './executionTargetGating';
import { evaluateFilter, FilterQueryTimeoutError, FilterValueError, type FilterConditionGroup } from './filterEngine';
import { parseGroupFilterShape } from './deviceGroupFilterShape';

/**
 * A device group as the admission paths read it: an organization's group
 * (`orgId`), or a partner-wide group (`orgId` null, `partnerId`), whose
 * members are devices of the partner's organizations.
 */
export type AdmissionGroup = {
  id: string;
  siteId: string | null;
  name: string;
  type: 'static' | 'dynamic';
  filterConditions: unknown;
} & ({ orgId: string; partnerId?: null } | { orgId: null; partnerId: string });

/** The group row an admission path starts from (any owner), or null when it is not visible here. */
export async function readAdmissionGroup(groupId: string): Promise<typeof deviceGroups.$inferSelect | null> {
  const [row] = await db.select().from(deviceGroups).where(eq(deviceGroups.id, groupId)).limit(1);
  return row ?? null;
}

/** Who decides, and what they may see. */
export interface AdmissionCaller {
  userId: string;
  userEmail?: string;
  /** The caller's site ceiling (`permissions.allowedSiteIds`); null or absent: every site. */
  allowedSiteIds?: readonly string[] | null;
  /** For the audit rows: the request's address and user agent. */
  request: RequestLike;
  requestId?: string;
}

export interface AdmissionRefusal {
  status: 404 | 409;
  body: Record<string, unknown>;
}

export type AdmissionDecisionResult =
  | { ok: true; results: Array<{ deviceId: string; outcome: GroupAdmissionOutcome }>; groupRevision: number }
  | { ok: false; refusal: AdmissionRefusal };

/** Audit action per request action (string literals, as the group routes write theirs). */
export const ADMISSION_AUDIT_ACTIONS: Record<GroupAdmissionAction, string> = {
  admit: 'device_group.admission.admitted',
  dismiss: 'device_group.admission.dismissed',
  remove: 'device_group.admission.removed',
  undismiss: 'device_group.admission.undismissed',
  keep: 'device_group.admission.kept',
};

/** Most device ids one audit row names; `count` carries the total. */
export const AUDIT_DEVICE_ID_CAP = 200;

const GROUP_NOT_FOUND: AdmissionRefusal = { status: 404, body: { error: 'Group not found' } };

export function groupNotReviewedRefusal(): AdmissionRefusal {
  return {
    status: 409,
    body: {
      error: 'This group\'s members are not reviewed: its jobs run on its members as they are, so there is nothing to admit.',
      code: ERROR_CODES.GROUP_NOT_REVIEWED,
    },
  };
}

export function revisionChangedRefusal(currentRevision: number): AdmissionRefusal {
  return {
    status: 409,
    body: {
      error: 'This group\'s rule changed after you loaded it, so nothing was saved. Reload the list and decide again.',
      code: ERROR_CODES.GROUP_REVISION_CHANGED,
      currentRevision,
    },
  };
}

/** The group is one a person reviews: the judge refuses it only for device-reported fields. */
export async function isReviewableGroup(groupId: string): Promise<boolean> {
  // A group whose current rule's review state a save settled is judged by
  // that rule alone: a partner-wide group still holds the old rule's fields
  // until its evaluation narrows them, and between a confirmed exit and that
  // narrowing it reads as reviewed but takes no admission (#13824 C7).
  const [row] = Array.from(await db.execute<{ filter_revision: number; review_settled_revision: number | null }>(sql`
    SELECT filter_revision, review_settled_revision FROM device_groups WHERE id = ${groupId}::uuid
  `));
  const settled = row !== undefined && row.review_settled_revision === row.filter_revision;
  const options = settled ? { scan: await createRuleAloneScan([groupId]) } : {};
  return (await reviewableGroupIds([groupId], options)).has(groupId.toLowerCase());
}

type LockedDevice = {
  id: string;
  org_id: string;
  /** The partner of the device's organization. */
  partner_id: string | null;
  site_id: string | null;
  status: string;
  is_member: boolean;
  state: 'admitted' | 'dismissed' | null;
};

function siteAllowed(allowedSiteIds: readonly string[] | null | undefined, siteId: string | null): boolean {
  if (!allowedSiteIds) return true;
  return siteId !== null && allowedSiteIds.includes(siteId);
}

/** The device is in the group's organization, or in an organization of the group's partner. */
function inGroupOwner(group: AdmissionGroup, device: LockedDevice): boolean {
  return group.orgId !== null ? device.org_id === group.orgId : device.partner_id === group.partnerId;
}

/** What `action` does to one device, from its locked row (or none: not visible here). */
function outcomeFor(
  action: GroupAdmissionAction,
  group: AdmissionGroup,
  device: LockedDevice | undefined,
  caller: AdmissionCaller,
): GroupAdmissionOutcome {
  if (group.orgId === null) {
    // A partner-wide group: the caller sees every organization of the partner
    // (the route's check), so a device it cannot see, or one of another
    // partner's organization, is simply not in the group, whatever the action,
    // as an unknown id is.
    if (!device || !inGroupOwner(group, device)) return 'not_member';
  }
  // Not visible in the caller's organizations, or outside the caller's sites.
  if (!device || !siteAllowed(caller.allowedSiteIds, device.site_id)) return 'no_access';
  switch (action) {
    case 'admit':
    case 'dismiss': {
      // Only a device the group holds now, in its owner and site, that is still managed.
      const holds = device.is_member && inGroupOwner(group, device) && device.status !== 'decommissioned'
        && (group.siteId === null || device.site_id === group.siteId);
      return holds ? 'ok' : 'not_member';
    }
    case 'remove':
    case 'keep':
      return device.state === 'admitted' ? 'ok' : 'not_admitted';
    case 'undismiss':
      return device.state === 'dismissed' ? 'ok' : 'not_dismissed';
  }
}

/**
 * Apply one decision to `deviceIds` of `group`. Runs inside the caller's DB
 * access context (the route's request). `groupRevision` is the
 * `filter_revision` the person saw; another one answers 409
 * GROUP_REVISION_CHANGED and nothing is written.
 */
export async function decideGroupAdmissions(
  group: AdmissionGroup,
  input: { action: GroupAdmissionAction; deviceIds: readonly string[]; groupRevision: number },
  caller: AdmissionCaller,
): Promise<AdmissionDecisionResult> {
  const requested = [...new Map(input.deviceIds.map((id) => [id.toLowerCase(), id])).values()];
  return withDbTransaction(async (): Promise<AdmissionDecisionResult> => {
    // The group row first: a save that changes the rule holds it FOR NO KEY
    // UPDATE, so one of the two waits, and this read sees the revision that
    // committed.
    const [locked] = Array.from(await db.execute<{ filter_revision: number }>(sql`
      SELECT filter_revision FROM device_groups WHERE id = ${group.id}::uuid FOR SHARE
    `));
    if (!locked) return { ok: false, refusal: GROUP_NOT_FOUND };
    if (locked.filter_revision !== input.groupRevision) {
      return { ok: false, refusal: revisionChangedRefusal(locked.filter_revision) };
    }
    if (!(await isReviewableGroup(group.id))) return { ok: false, refusal: groupNotReviewedRefusal() };

    // The devices, locked so a concurrent org move, site move or decommission
    // either finishes first (and is seen here) or waits for this decision
    // (and then ends it, as it ends every admission).
    const rows = Array.from(await db.execute<LockedDevice>(sql`
      SELECT d.id, d.org_id, o.partner_id, d.site_id, d.status::text AS status,
             (m.device_id IS NOT NULL) AS is_member,
             a.state::text AS state
        FROM devices d
        LEFT JOIN organizations o ON o.id = d.org_id
        LEFT JOIN device_group_memberships m ON m.group_id = ${group.id}::uuid AND m.device_id = d.id
        LEFT JOIN device_group_admissions a ON a.group_id = ${group.id}::uuid AND a.device_id = d.id
       WHERE d.id = ANY(${sql.param(requested)}::uuid[])
         FOR SHARE OF d
    `));
    const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
    const results = requested.map((deviceId) => ({
      deviceId,
      outcome: outcomeFor(input.action, group, byId.get(deviceId.toLowerCase()), caller),
    }));
    const decided = results.filter((r) => r.outcome === 'ok').map((r) => byId.get(r.deviceId.toLowerCase())!);
    if (decided.length > 0) {
      await writeDecisions(group, input.action, decided, input.groupRevision, caller);
      await writeDecisionAudit(group, input.action, decided, input.groupRevision, caller);
      // Admitting, dismissing or removing changes whether a member executes in
      // the group, and with it how the group's peripheral rule applies to it.
      if (input.action === 'admit' || input.action === 'dismiss' || input.action === 'remove') {
        schedulePeripheralReconcileForGroupStanding(group.id, `group_admission_${input.action}`, decided.map((d) => d.id));
      }
    }
    return { ok: true, results, groupRevision: locked.filter_revision };
  });
}

async function writeDecisions(
  group: AdmissionGroup,
  action: GroupAdmissionAction,
  devices: readonly LockedDevice[],
  revision: number,
  caller: AdmissionCaller,
): Promise<void> {
  const ids = sql.param(devices.map((d) => d.id));
  const orgIds = sql.param(devices.map((d) => d.org_id));
  switch (action) {
    case 'admit':
    case 'dismiss': {
      const state = action === 'admit' ? 'admitted' : 'dismissed';
      // A new decision replaces the old one; a new admission is no longer "kept".
      await db.execute(sql`
        INSERT INTO device_group_admissions (group_id, device_id, org_id, state, decided_by, decided_at, group_revision, kept_at)
        SELECT ${group.id}::uuid, d.device_id, d.org_id, ${state}::device_group_admission_state, ${caller.userId}::uuid, now(), ${revision}, NULL
          FROM unnest(${ids}::uuid[], ${orgIds}::uuid[]) AS d(device_id, org_id)
        ON CONFLICT (group_id, device_id) DO UPDATE
          SET state = EXCLUDED.state, decided_by = EXCLUDED.decided_by, decided_at = EXCLUDED.decided_at,
              group_revision = EXCLUDED.group_revision, kept_at = NULL
      `);
      return;
    }
    case 'remove':
      await db.execute(sql`
        DELETE FROM device_group_admissions
         WHERE group_id = ${group.id}::uuid AND state = 'admitted' AND device_id = ANY(${ids}::uuid[])
      `);
      return;
    case 'undismiss':
      await db.execute(sql`
        DELETE FROM device_group_admissions
         WHERE group_id = ${group.id}::uuid AND state = 'dismissed' AND device_id = ANY(${ids}::uuid[])
      `);
      return;
    case 'keep':
      await db.execute(sql`
        UPDATE device_group_admissions SET kept_at = now()
         WHERE group_id = ${group.id}::uuid AND state = 'admitted' AND device_id = ANY(${ids}::uuid[])
      `);
      return;
  }
}

/** One audit row per organization of the decided devices, in the decision's transaction. */
async function writeDecisionAudit(
  group: AdmissionGroup,
  action: GroupAdmissionAction,
  devices: readonly LockedDevice[],
  revision: number,
  caller: AdmissionCaller,
): Promise<void> {
  const byOrg = new Map<string, string[]>();
  for (const device of devices) byOrg.set(device.org_id, [...(byOrg.get(device.org_id) ?? []), device.id]);
  for (const [orgId, deviceIds] of byOrg) {
    const { trigger: _trigger, ...row } = buildAuditLogParams(caller.request, {
      orgId,
      actorType: 'user',
      actorId: caller.userId,
      actorEmail: caller.userEmail,
      action: ADMISSION_AUDIT_ACTIONS[action],
      resourceType: 'device_group',
      resourceId: group.id,
      resourceName: group.name,
      result: 'success',
      details: {
        ...(caller.requestId ? { requestId: caller.requestId } : {}),
        groupRevision: revision,
        count: deviceIds.length,
        deviceIds: deviceIds.slice(0, AUDIT_DEVICE_ID_CAP),
      },
    });
    await db.insert(auditLogs).values({ ...row, actorType: row.actorType ?? 'user' });
  }
  // These rows are the request's audit; the generic fallback adds none.
  markRequestAuditWritten();
}

// ---------------------------------------------------------------------------
// The review list
// ---------------------------------------------------------------------------

type ReviewRow = {
  device_id: string;
  org_id: string;
  site_id: string | null;
  is_member: boolean;
  by_hand: boolean;
  state: 'admitted' | 'dismissed' | null;
  kept: boolean;
};

/** Each device's state, from its membership and decision rows and whether the rule matches it. */
export function admissionStateOf(row: Pick<ReviewRow, 'is_member' | 'state' | 'kept'>, ruleMatches: boolean): GroupAdmissionState | null {
  if (row.state === 'dismissed') return 'dismissed';
  if (row.state === 'admitted') return !row.kept && !ruleMatches ? 'removal_proposed' : 'admitted';
  if (!row.is_member) return null;
  return ruleMatches ? 'proposed' : 'pinned_unmatched';
}

const EMPTY_COUNTS = (): GroupAdmissionCounts => ({ admitted: 0, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0 });
const COUNT_KEY: Record<GroupAdmissionState, keyof GroupAdmissionCounts> = {
  admitted: 'admitted', proposed: 'proposed', removal_proposed: 'removalProposed', dismissed: 'dismissed', pinned_unmatched: 'pinnedUnmatched',
};

/** A membership `m` a person pinned or added: only such a row is compared with the group's rule. */
const MEMBER_BY_HAND = sql`COALESCE(m.added_by::text <> 'dynamic_rule' OR m.is_pinned, false)`;

/** A device's state from its row, given the hand-held members the rule matches ({@link ruleMatchingDevices}). */
function classifyReviewRow(
  row: Pick<ReviewRow, 'device_id' | 'is_member' | 'by_hand' | 'state' | 'kept'>,
  matches: ReadonlySet<string>,
): { state: GroupAdmissionState | null; ruleMatches: boolean } {
  const ruleMatches = row.is_member && (!row.by_hand || matches.has(row.device_id.toLowerCase()));
  return { state: admissionStateOf(row, ruleMatches), ruleMatches };
}

/**
 * The devices of a pinned or hand-added membership (or an admitted device the
 * group holds that way) that the group's rule matches now, as the group's
 * evaluation would match them. Only these rows are evaluated: a row the rule
 * added matches by construction, and a device the group does not hold does
 * not. A partner-wide group's rule is evaluated in each device's organization,
 * as its evaluation runs it.
 */
async function ruleMatchingDevices(group: AdmissionGroup, devices: Array<{ device_id: string; org_id: string }>): Promise<Set<string>> {
  if (devices.length === 0 || group.type !== 'dynamic' || !group.filterConditions) return new Set();
  const shape = parseGroupFilterShape(group.filterConditions);
  if (!shape.ok) {
    // The list still answers; its pinned and hand-added rows show as not matching the rule.
    console.warn('[groups] a reviewed group\'s stored rule could not be read for its review list', { groupId: group.id });
    return new Set();
  }
  const byOrg = new Map<string, string[]>();
  for (const { device_id, org_id } of devices) {
    if (group.orgId !== null && org_id !== group.orgId) continue;
    byOrg.set(org_id, [...(byOrg.get(org_id) ?? []), device_id]);
  }
  const matched = new Set<string>();
  for (const [orgId, deviceIds] of byOrg) {
    const result = await evaluateFilter(shape.filter as FilterConditionGroup, {
      orgId,
      allowedDeviceIds: deviceIds,
      allowedSiteIds: group.siteId ? [group.siteId] : null,
      excludeDecommissioned: true,
      machineSoftwareOnly: true,
    });
    for (const id of result.deviceIds) matched.add(id.toLowerCase());
  }
  return matched;
}

export interface AdmissionListQuery {
  state?: GroupAdmissionState;
  /** The last device id of the previous page. */
  cursor?: string;
  limit: number;
}

export interface AdmissionListResult {
  data: GroupAdmissionDevice[];
  nextCursor: string | null;
  counts: GroupAdmissionCounts;
  /** A partner-wide group only. */
  orgCounts?: GroupAdmissionOrgCounts[];
}

/**
 * One page of the review list, newest decision state first by device id, and
 * the counts of every state over the whole set the caller may see (devices in
 * the caller's organizations and sites, not decommissioned), for a
 * partner-wide group also per organization. Paging is a keyset on device id
 * within the requested state (or all states).
 */
export async function listGroupAdmissions(
  group: AdmissionGroup,
  query: AdmissionListQuery,
  caller: Pick<AdmissionCaller, 'allowedSiteIds'>,
): Promise<AdmissionListResult> {
  // Every membership and decision row of the group, with the device's org and
  // site. RLS limits it to the caller's organizations.
  //
  // Both joins are FULL JOINs, which Postgres runs only as a hash or merge
  // join, never as a nested loop. On tables with no statistics yet the planner
  // estimates a group's rows at one, and a join it may run as a nested loop
  // (the LEFT JOINs and the IN this replaced) re-read the whole group for
  // every device: seconds at 10,000 devices. The devices are looked up by id
  // from the group's own rows; a row whose device this context cannot see, or
  // that is decommissioned, has no device side and is dropped below.
  const rows = Array.from(await db.execute<ReviewRow & { device_found: boolean }>(sql`
    WITH r AS (
      SELECT COALESCE(m.device_id, a.device_id) AS device_id,
             (m.device_id IS NOT NULL) AS is_member,
             ${MEMBER_BY_HAND} AS by_hand,
             a.state::text AS state,
             (a.kept_at IS NOT NULL) AS kept
        FROM (SELECT device_id, added_by, is_pinned FROM device_group_memberships WHERE group_id = ${group.id}::uuid) m
        FULL JOIN (SELECT device_id, state, kept_at FROM device_group_admissions WHERE group_id = ${group.id}::uuid) a
          ON a.device_id = m.device_id
    )
    SELECT r.device_id, d.org_id, d.site_id, r.is_member, r.by_hand, r.state, r.kept,
           (d.id IS NOT NULL AND r.device_id IS NOT NULL) AS device_found
      FROM r
      FULL JOIN (SELECT id, org_id, site_id FROM devices
                  WHERE id = ANY(ARRAY(SELECT device_id FROM r)) AND status <> 'decommissioned') d
        ON d.id = r.device_id
  `)).filter((row) => row.device_found && siteAllowed(caller.allowedSiteIds, row.site_id));

  const matches = await ruleMatchingDevices(group, rows.filter((row) => row.is_member && row.by_hand));
  const counts = EMPTY_COUNTS();
  const byOrg = new Map<string, GroupAdmissionCounts>();
  const classified: Array<{ deviceId: string; state: GroupAdmissionState; ruleMatches: boolean }> = [];
  for (const row of rows) {
    const { state, ruleMatches } = classifyReviewRow(row, matches);
    if (!state) continue;
    counts[COUNT_KEY[state]] += 1;
    if (group.orgId === null) {
      let orgRow = byOrg.get(row.org_id);
      if (!orgRow) byOrg.set(row.org_id, orgRow = EMPTY_COUNTS());
      orgRow[COUNT_KEY[state]] += 1;
    }
    classified.push({ deviceId: row.device_id.toLowerCase(), state, ruleMatches });
  }

  const cursor = query.cursor?.toLowerCase();
  const wanted = classified
    .filter((row) => (!query.state || row.state === query.state) && (cursor === undefined || row.deviceId > cursor))
    .sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  const page = wanted.slice(0, query.limit);
  const nextCursor = wanted.length > query.limit ? page[page.length - 1]!.deviceId : null;
  return {
    data: await hydrate(group.id, page),
    nextCursor,
    counts,
    ...(group.orgId === null ? { orgCounts: await nameOrgCounts(byOrg) } : {}),
  };
}

/**
 * One device's state in a reviewed group's review list, as
 * {@link listGroupAdmissions} gives it; null when the list does not hold the
 * device. The caller checks that the viewer may see the device and the group's
 * review, and that the group is reviewed ({@link isReviewableGroup}).
 *
 * A stored rule with a value its field cannot take matches nothing, as in the
 * Devices list's `admission` projection. A rule that runs into the filter time
 * limit gives null: whether it matches is not known.
 */
export async function deviceAdmissionState(group: AdmissionGroup, deviceId: string): Promise<GroupAdmissionState | null> {
  const [row] = Array.from(await db.execute<Omit<ReviewRow, 'site_id'>>(sql`
    SELECT d.id AS device_id, d.org_id, (m.device_id IS NOT NULL) AS is_member, ${MEMBER_BY_HAND} AS by_hand,
           a.state::text AS state, (a.kept_at IS NOT NULL) AS kept
      FROM devices d
      LEFT JOIN device_group_memberships m ON m.group_id = ${group.id}::uuid AND m.device_id = d.id
      LEFT JOIN device_group_admissions a ON a.group_id = ${group.id}::uuid AND a.device_id = d.id
     WHERE d.id = ${deviceId}::uuid AND d.status <> 'decommissioned'
  `));
  if (!row) return null;
  let matches: ReadonlySet<string> = new Set();
  try {
    matches = await ruleMatchingDevices(group, row.is_member && row.by_hand ? [row] : []);
  } catch (error) {
    if (error instanceof FilterQueryTimeoutError) {
      // The cancelled statement ran in evaluateFilter's own savepoint, so the caller's transaction goes on.
      console.warn('[groups] a reviewed group\'s rule ran into the time limit for a device\'s state', { groupId: group.id });
      return null;
    }
    // Thrown while the condition is built, before any query runs.
    if (!(error instanceof FilterValueError)) throw error;
    console.warn('[groups] a reviewed group\'s stored rule could not be read for a device\'s state', { groupId: group.id });
  }
  return classifyReviewRow(row, matches).state;
}

/** The groups (lower-case ids) that hold a decision about this device, whatever it says and whether it is in effect. */
export async function decidedGroupIdsForDevice(deviceId: string): Promise<Set<string>> {
  const rows = Array.from(await db.execute<{ group_id: string }>(sql`
    SELECT group_id FROM device_group_admissions WHERE device_id = ${deviceId}::uuid
  `));
  return new Set(rows.map((row) => row.group_id.toLowerCase()));
}

/** The counts per organization with each organization's name, by name. */
async function nameOrgCounts(byOrg: ReadonlyMap<string, GroupAdmissionCounts>): Promise<GroupAdmissionOrgCounts[]> {
  if (byOrg.size === 0) return [];
  const rows = Array.from(await db.execute<{ id: string; name: string }>(sql`
    SELECT id, name FROM organizations WHERE id = ANY(${sql.param([...byOrg.keys()])}::uuid[])
  `));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return [...byOrg]
    .map(([orgId, counts]) => ({ orgId, orgName: names.get(orgId) ?? '', counts }))
    .sort((a, b) => a.orgName.localeCompare(b.orgName) || (a.orgId < b.orgId ? -1 : 1));
}

type HydratedRow = {
  id: string;
  org_id: string;
  org_name: string | null;
  site_id: string | null;
  site_name: string | null;
  hostname: string;
  display_name: string | null;
  status: string;
  os_type: string | null;
  last_seen_at: Date | string | null;
  enrolled_at: Date | string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: Date | string | null;
};

const iso = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

async function hydrate(groupId: string, page: Array<{ deviceId: string; state: GroupAdmissionState; ruleMatches: boolean }>): Promise<GroupAdmissionDevice[]> {
  if (page.length === 0) return [];
  const rows = Array.from(await db.execute<HydratedRow>(sql`
    SELECT d.id, d.org_id, o.name AS org_name, d.site_id, s.name AS site_name, d.hostname, d.display_name,
           d.status::text AS status, d.os_type::text AS os_type, d.last_seen_at, d.enrolled_at,
           a.decided_by, u.name AS decided_by_name, a.decided_at
      FROM devices d
      LEFT JOIN organizations o ON o.id = d.org_id
      LEFT JOIN sites s ON s.id = d.site_id
      LEFT JOIN device_group_admissions a ON a.group_id = ${groupId}::uuid AND a.device_id = d.id
      LEFT JOIN users u ON u.id = a.decided_by
     WHERE d.id = ANY(${sql.param(page.map((row) => row.deviceId))}::uuid[])
  `));
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  return page.flatMap((entry): GroupAdmissionDevice[] => {
    const row = byId.get(entry.deviceId);
    if (!row) return [];
    const decided = entry.state !== 'proposed' && entry.state !== 'pinned_unmatched';
    return [{
      id: row.id,
      orgId: row.org_id,
      orgName: row.org_name ?? '',
      siteId: row.site_id,
      siteName: row.site_name,
      hostname: row.hostname,
      displayName: row.display_name,
      status: row.status,
      os: row.os_type,
      lastSeenAt: iso(row.last_seen_at),
      enrolledAt: iso(row.enrolled_at),
      admission: {
        state: entry.state,
        decidedBy: decided && row.decided_by ? { id: row.decided_by, name: row.decided_by_name ?? '' } : null,
        decidedAt: decided ? iso(row.decided_at) : null,
        ruleMatches: entry.ruleMatches,
      },
    }];
  });
}

// ---------------------------------------------------------------------------
// Counts for summaries (group list and read, the verdict endpoint)
// ---------------------------------------------------------------------------

export interface GroupAdmissionSummaryCounts {
  /** Admitted devices that run (in effect: managed, in the group's site and owner). */
  admitted: number;
  /** Stored members no person has decided (no admitted or dismissed row). */
  proposed: number;
  /** Admitted devices that run but the group no longer holds, and no person chose to keep. */
  removalProposed: number;
}

/**
 * Admission counts per group (lower-case id), limited by `orgCondition` to the
 * organizations the caller may see and, for a site-restricted caller, to the
 * devices in `siteIds`, as the review list shows them. These counts do not
 * evaluate the rule for pinned or hand-added members (the review list does):
 * such a member with no decision counts as proposed.
 */
export async function admissionSummaryCounts(
  groupIds: readonly string[],
  orgCondition: (column: SQL) => SQL | undefined,
  siteIds: readonly string[] | null = null,
): Promise<Map<string, GroupAdmissionSummaryCounts>> {
  const out = new Map<string, GroupAdmissionSummaryCounts>();
  if (groupIds.length === 0) return out;
  const ids = sql.param([...groupIds]);
  const admissionOrg = orgCondition(sql`a.org_id`) ?? sql`true`;
  const memberOrg = orgCondition(sql`m.org_id`) ?? sql`true`;
  const inSites = siteIds === null ? sql`true` : sql`d.site_id = ANY(${sql.param([...siteIds])}::uuid[])`;
  const rows = Array.from(await db.execute<{ group_id: string; admitted: number; proposed: number; removal_proposed: number }>(sql`
    SELECT g.id AS group_id,
      (SELECT count(*)::int FROM device_group_admissions a
         JOIN devices d ON d.id = a.device_id AND d.org_id = a.org_id
         JOIN organizations o ON o.id = d.org_id
        WHERE a.group_id = g.id AND a.state = 'admitted' AND d.status <> 'decommissioned'
          AND (g.site_id IS NULL OR d.site_id = g.site_id)
          AND (g.org_id = d.org_id OR (g.org_id IS NULL AND g.partner_id = o.partner_id))
          AND ${admissionOrg} AND ${inSites}) AS admitted,
      (SELECT count(*)::int FROM device_group_memberships m
         JOIN devices d ON d.id = m.device_id
        WHERE m.group_id = g.id AND ${memberOrg} AND d.status <> 'decommissioned' AND ${inSites}
          AND NOT EXISTS (SELECT 1 FROM device_group_admissions a WHERE a.group_id = m.group_id AND a.device_id = m.device_id)) AS proposed,
      (SELECT count(*)::int FROM device_group_admissions a
         JOIN devices d ON d.id = a.device_id AND d.org_id = a.org_id
        WHERE a.group_id = g.id AND a.state = 'admitted' AND a.kept_at IS NULL AND d.status <> 'decommissioned'
          AND (g.site_id IS NULL OR d.site_id = g.site_id)
          AND ${admissionOrg} AND ${inSites}
          AND NOT EXISTS (SELECT 1 FROM device_group_memberships m WHERE m.group_id = a.group_id AND m.device_id = a.device_id)) AS removal_proposed
      FROM device_groups g
     WHERE g.id = ANY(${ids}::uuid[])
  `));
  for (const row of rows) {
    out.set(row.group_id.toLowerCase(), { admitted: Number(row.admitted), proposed: Number(row.proposed), removalProposed: Number(row.removal_proposed) });
  }
  return out;
}
