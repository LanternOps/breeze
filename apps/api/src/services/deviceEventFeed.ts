import { neverAutoPrepare } from '../db/autoPrepare';
import { eq, desc, and, ilike, inArray, sql, or, gte, lte, SQL, type Column } from 'drizzle-orm';
import { db } from '../db';
import { auditLogs, users } from '../db/schema';
import { categoryOfAction, resolveEventCategory, startsToRead } from './deviceEventCategories';
import { redactPersistedToolInput } from './aiToolOutput';
import { AUDIT_CORRECTION_ACTION, correctsOf, loadCorrections, type AuditCorrection } from './auditCorrections';

// Device audit-log timeline (GET /devices/:id/events). Extracted from the route
// so the AI tool and the route produce the identical feed. Callers must have
// already authorised access to the device.

// Build a case-sensitive LIKE prefix pattern from a user-supplied action prefix.
// The three LIKE metacharacters (% _ \) are escaped so a value like `device_x`
// matches the literal underscore instead of acting as a single-char wildcard;
// the trailing `%` makes it a prefix match. Postgres' default LIKE escape is `\`.
export function likePrefixPattern(prefix: string): string {
  return prefix.replace(/[%_\\]/g, '\\$&') + '%';
}

// What `correctsOf` takes for a correcting entry, so that a filter and the name
// of a row agree: one that does not say which entry it corrects stands for itself.
const IS_CORRECTION = sql`(${auditLogs.action} = ${AUDIT_CORRECTION_ACTION} AND jsonb_typeof(${auditLogs.details}->'correctsEntryId') = 'string' AND jsonb_typeof(${auditLogs.details}->'correctsAction') = 'string')`;

// A correcting entry (#14783) belongs to the views of the entry it corrects, so a
// filter on the action also tests the action it corrects. Like every action
// filter here this is evaluated on the rows an arm has read, never as an index
// condition (see the feed predicate comment below).
function matchesAction(test: (action: Column | SQL) => SQL): SQL {
  const correctsAction = sql`${auditLogs.details}->>'correctsAction'`;
  return sql`(${test(auditLogs.action)} OR (${IS_CORRECTION} AND ${test(correctsAction)}))`;
}

// The rows that `categoryOfAction` calls by this name. A correcting entry counts
// as the action it corrects, as its name does, and never as its own `audit.` code.
function categoryCondition(name: string): SQL {
  const category = resolveEventCategory(name);
  if (!category) return sql`false`;
  const { any, none } = startsToRead(category);
  const oneOf = (action: SQL, starts: string[]) =>
    sql`(${sql.join(starts.map((start) => sql`${action} LIKE ${likePrefixPattern(start)}`), sql` OR `)})`;
  const named = sql`(CASE WHEN ${IS_CORRECTION} THEN ${auditLogs.details}->>'correctsAction' ELSE ${auditLogs.action} END)`;
  if (any === null) return sql`NOT ${oneOf(named, none)}`;
  return none.length > 0 ? sql`(${oneOf(named, any)} AND NOT ${oneOf(named, none)})` : oneOf(named, any);
}

// Build the OR-group of action conditions for the deliberate-action filter:
// each supplied action prefix, plus (opt-in) automated agent-dispatched
// commands. Exported so the includeAutomated dedup can be exercised against a
// live Postgres (the actor_type guard is a LIKE/IN predicate a Drizzle mock
// can't prove). Returns the disjuncts; the caller OR-combines them.
export function buildActionConditions(
  actions: string[] | undefined,
  includeAutomated: boolean
): SQL[] {
  const actionClauses: SQL[] = [];
  if (actions && actions.length > 0) {
    // `LIKE` with an escaped prefix keeps it index-friendly and avoids ILIKE's
    // case-fold cost — audit action keys are already lowercase dotted ids.
    for (const prefix of actions) {
      actionClauses.push(matchesAction((action) => sql`${action} LIKE ${likePrefixPattern(prefix)}`));
    }
  }
  if (includeAutomated) {
    // Automated patch runs / automations are written by commandQueue as
    // `agent.command.<type>` with actor_type 'system' (commandQueue emits
    // 'system' for any unattended dispatch, never a real user) and have no
    // route-audit twin. Manual commands (actor_type 'user') are excluded —
    // they're already represented by their richer route audit (e.g.
    // script.execute, device.patch.*, device.software.*), so this avoids
    // double-listing. 'agent' is excluded too: the device agent's own
    // `agent.command.result.submit` rows are telemetry (resource = the command,
    // actor = the agent), and the deliberate feed adds `actor_type <> 'agent'`
    // at the top level so its partial index applies — see the feed predicate
    // comment in the route below.
    actionClauses.push(
      sql`(${matchesAction((action) => sql`${action} LIKE ${likePrefixPattern('agent.command.')}`)} AND ${auditLogs.actorType} = 'system')`
    );
  }
  return actionClauses;
}

// Excludes device-agent telemetry (agent.logs.submit, agent.sessions.submit,
// ...), which is ~99% of audit_logs. Written as an inline literal on purpose: the
// partial indexes in 2026-10-09-000100-audit-logs-device-feed-partial-indexes.sql
// carry this exact predicate, and the planner can only prove them usable when
// the clause is a constant in the query text (a bound parameter would only be
// provable under a custom plan).
export const NON_AGENT_ACTOR: SQL = sql`${auditLogs.actorType} <> 'agent'`;

// The audit_logs_device_feed_details_idx predicate. Implied by the
// `details->>'deviceId' = X` test the details arm also applies, but the planner
// cannot derive one from the other, so it is stated explicitly.
export const DETAILS_HAS_DEVICE_ID: SQL = sql`${auditLogs.details} ? 'deviceId'`;

// Microsecond-precision sort key selected alongside each row. audit_logs.timestamp
// has microsecond precision and each arm is ordered by it in SQL, but Drizzle
// hands it back as a JS Date (milliseconds). Merging on the Date would order two
// rows from different arms that fall in the same millisecond differently from
// SQL, and a page boundary between them would then skip or repeat a row. The
// fixed-width text key sorts exactly like the column.
export const FEED_SORT_KEY: SQL<string> = sql<string>`to_char(${auditLogs.timestamp}, 'YYYYMMDDHH24MISSUS')`;

// Stop-gap cap for the Activities-tab `withTotal` count (#4834, option 2 of
// the three the issue lays out). Past this many matching rows in an arm, the
// count query stops instead of walking the rest of the device's audit
// history, and the UI renders "10,000+" instead of an exact total. The root
// fix — de-telemetrying audit_logs so the count is cheap outright — is
// #4340 / #4021.
export const FEED_TOTAL_CAP = 10000;

// Merge the two feed arms (each already ordered timestamp DESC, id DESC in SQL
// and bounded to offset+limit rows) and cut the requested page. Exact for any
// offset because the top-(offset+limit) of the union is contained in the union
// of each arm's top-(offset+limit) — provided the merge order is IDENTICAL to
// the SQL order, hence the microsecond `sortKey` (FEED_SORT_KEY) rather than the
// millisecond Date, and the same id DESC tiebreak (uuid text order == uuid
// byte order for canonical lowercase uuids).
export function mergeFeedPage<T extends { sortKey: string; id: string }>(
  resourceRows: T[],
  detailsRows: T[],
  offset: number,
  limit: number
): T[] {
  const desc = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);
  const merged =
    detailsRows.length === 0
      ? resourceRows
      : resourceRows.length === 0
        ? detailsRows
        : [...resourceRows, ...detailsRows].sort(
            (a, b) => desc(a.sortKey, b.sortKey) || desc(a.id, b.id)
          );
  return merged.slice(offset, offset + limit);
}

export interface DeviceEventFeedFilters {
  search?: string;
  /**
   * Codes of actions that `search` names in the language of the page. An entry
   * with one of them is found like one that has the text; see `knownActions`.
   */
  searchActions?: string[];
  /** A name of `deviceEventCategories.ts`; one it does not know finds nothing. */
  category?: string;
  result?: (typeof auditLogs.result.enumValues)[number];
  initiatedBy?: (typeof auditLogs.initiatedBy.enumValues)[number];
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
  actions?: string[];
  includeAutomated: boolean;
  withTotal: boolean;
}

export interface DeviceEventRow {
  id: string;
  timestamp: string;
  action: string;
  message: string;
  category: string;
  result: string;
  actor: { type: string; name: string; email: string | null };
  resource: { type: string; id: string | null; name: string | null };
  initiatedBy: string | null;
  details: (Record<string, unknown> & {
    proposalId?: string | null; triggerKind?: string | null; triggerKey?: string | null;
  }) | null;
  errorMessage: string | null;
  ipAddress: string | null;
  /** The later entry that says this one's change was not saved, or may not have been (#14783). */
  correction: AuditCorrection | null;
  /** On a correcting entry: the entry it corrects. */
  corrects: ReturnType<typeof correctsOf>;
}

export interface DeviceEventFeedPage {
  data: DeviceEventRow[];
  pagination:
    | { page: number; limit: number; total: null }
    | { page: number; limit: number; total: number; totalIsLowerBound: boolean };
}

export async function queryDeviceEventFeed(
  device: { id: string; orgId: string },
  filters: DeviceEventFeedFilters
): Promise<DeviceEventFeedPage> {
  const { search, searchActions, category, result, initiatedBy, from, to, page, limit, actions, withTotal, includeAutomated } =
    filters;
  const deviceId = device.id;
  const offset = (page - 1) * limit;

  // ---- Feed predicate ---------------------------------------------------
  //
  // The feed runs as breeze_app with RLS forced on audit_logs. Under a
  // security qual Postgres only promotes a clause to an INDEX CONDITION when
  // it is leakproof; everything else is evaluated after the policy, as a
  // plain filter. That rules out most of this predicate: `details->>'deviceId'`
  // (jsonb_object_field_text), `action LIKE ...` (textlike) and
  // `actor_type IN (...)` (enum_eq) are all non-leakproof, and an OR that
  // contains one of them is non-leakproof as a whole. Only `org_id = X` and
  // `resource_id = X` (uuid_eq) can drive an index.
  //
  // The original single query, `(resource_id = X OR details->>'deviceId' = X)`,
  // therefore had exactly one index path: audit_logs_org_timestamp_idx, i.e.
  // the org's ENTIRE audit history filtered row by row. On the largest US org
  // (2.4M rows, 99% agent telemetry) that was 90 s mean and 13+ minutes worst
  // case per device page load, and it saturated the managed DB (2026-09-03).
  //
  // So the feed is two arms, merged in mergeFeedPage():
  //
  //   1. resource arm — `resource_id = device` as a TOP-LEVEL clause, so it is
  //      an index condition. When the caller asks for the deliberate-action
  //      feed (`actions` / `includeAutomated`), `actor_type <> 'agent'` is
  //      added too: those action families are written by route handlers and
  //      commandQueue, never by the device agent, so the clause changes
  //      nothing semantically — but it lets the planner prove the partial
  //      index audit_logs_device_feed_resource_idx (predicate proof is
  //      static, leakproofness is irrelevant there) and skip the ~99% of the
  //      device's rows that are telemetry. The unfiltered Activities tab keeps
  //      the agent rows and uses audit_logs_resource_id_timestamp_idx.
  //   2. details arm — rows that reference the device only through
  //      details.deviceId (device.command.queue, remote sessions). Their
  //      resource is something else, so this arm is keyed on the org via
  //      audit_logs_device_feed_details_idx, a partial index on
  //      `details ? 'deviceId'`. That predicate is stated verbatim here so
  //      the proof holds (the `->>` equality cannot be derived from it). Rows
  //      carrying the key are rare for every actor type (51 in the largest
  //      US org), so the JSONB equality runs as a filter over a few rows
  //      instead of the org's whole history — and the arm keeps the old OR's
  //      semantics exactly; no actor is excluded from it except, for the
  //      deliberate feed, the same telemetry exclusion as arm 1.
  //      `resource_id IS DISTINCT FROM device` keeps the arms disjoint so the
  //      merged page and the summed count have no duplicates.
  //
  // Both arms keep `org_id = device.orgId` (BREEZE-B). It is a leakproof
  // index-able clause and the visibility semantics are intended: the device's
  // feed shows only its own org. breeze_has_org_access(NULL) is FALSE, so rows
  // written with a null org_id were already invisible to org/partner callers.
  //
  // Migration: 2026-10-09-000100-audit-logs-device-feed-partial-indexes.sql.
  // Contract test (real Postgres, as breeze_app):
  // __tests__/integration/deviceEventsFeedIndexes.integration.test.ts.
  const commonConditions: SQL[] = [eq(auditLogs.orgId, device.orgId)];

  // `search` matches what the response returns as stored, the action (also the
  // one a correcting entry names) and the resource name, and the actions whose
  // shown name has every word of it ("Updated device"), here in English and by
  // `searchActions` in the language of the page. The
  // response returns `details` redacted (AI provenance ids and secrets
  // removed), so other keys of the stored `details` JSON are not matched.
  if (search) {
    const term = `%${search}%`;
    commonConditions.push(
      or(
        matchesAction((action) => ilike(action, term)),
        ilike(auditLogs.resourceName, term),
        ...namedActionConditions(search, searchActions ?? []),
      )!
    );
  }

  if (category) {
    commonConditions.push(categoryCondition(category));
  }

  // The overview "deliberate action" filter: any supplied action prefix, plus
  // (opt-in) automated agent-dispatched commands. Both go into one OR group.
  const actionClauses = buildActionConditions(actions, includeAutomated);
  const deliberateFeed = actionClauses.length > 0;
  if (deliberateFeed) {
    commonConditions.push(or(...actionClauses)!);
  }

  // By the row's own result: a correcting entry is a `failure`, the entry it
  // corrects a `success`. Either row names the other, so none needs its pair here.
  if (result) {
    commonConditions.push(eq(auditLogs.result, result));
  }

  if (initiatedBy) {
    commonConditions.push(eq(auditLogs.initiatedBy, initiatedBy));
  }

  if (from) {
    commonConditions.push(gte(auditLogs.timestamp, from));
  }
  if (to) {
    commonConditions.push(lte(auditLogs.timestamp, to));
  }

  const resourceArm = and(
    ...commonConditions,
    eq(auditLogs.resourceId, deviceId),
    ...(deliberateFeed ? [NON_AGENT_ACTOR] : [])
  )!;
  const detailsArm = and(
    ...commonConditions,
    ...(deliberateFeed ? [NON_AGENT_ACTOR] : []),
    DETAILS_HAS_DEVICE_ID,
    sql`${auditLogs.details}->>'deviceId' = ${deviceId}`,
    sql`${auditLogs.resourceId} IS DISTINCT FROM ${deviceId}::uuid`
  )!;

  // Each arm is a bounded "top offset+limit" read in index order; the page is
  // cut from the merged result (mergeFeedPage), which is exact because the
  // union's top-N is contained in the union of each arm's top-N.
  const fetchLimit = offset + limit;
  const selectArm = (where: SQL) =>
    db
      .select({
        id: auditLogs.id,
        timestamp: auditLogs.timestamp,
        sortKey: FEED_SORT_KEY,
        action: auditLogs.action,
        actorType: auditLogs.actorType,
        actorEmail: auditLogs.actorEmail,
        actorId: auditLogs.actorId,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
        resourceName: auditLogs.resourceName,
        result: auditLogs.result,
        details: auditLogs.details,
        errorMessage: auditLogs.errorMessage,
        ipAddress: auditLogs.ipAddress,
        initiatedBy: auditLogs.initiatedBy,
        actorName: users.name,
      })
      .from(auditLogs)
      .leftJoin(users, eq(auditLogs.actorId, users.id))
      .where(where)
      .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
      .limit(fetchLimit);

  // Only run the count when the caller actually renders a total (issue
  // #1726); when it does run, cap it (issue #4834 stop-gap — option 2 of
  // the three in that issue; the root fix, de-telemetrying audit_logs, is
  // #4340 / #4021). An uncapped count(*) over a device's whole audit
  // history read 76k rows (99% agent telemetry) in 118s on US prod, because
  // the RLS org_id filter forces a heap fetch per row and the table is
  // never vacuumed (no visibility map for an index-only count). Capping
  // each arm's count at FEED_TOTAL_CAP + 1 rows via a LIMIT inside a
  // derived table makes the query stop after that many matches instead of
  // scanning the rest of the device's history — cost is now bounded
  // regardless of how large that history grows. The inner SELECT stays on
  // auditLogs alone (no join to `users`) and reuses the arm's `where`
  // unchanged, so it hits the same index the row read for that arm uses.
  const countArm = (where: SQL) => {
    const cappedRows = db
      .select({ one: sql`1` })
      .from(auditLogs)
      .where(where)
      .limit(FEED_TOTAL_CAP + 1)
      .as('capped_rows');
    return db
      .select({ count: sql<number>`count(*)::int` })
      .from(cappedRows)
      .then((r) => Number(r[0]?.count ?? 0));
  };

  // #13913: never automatically prepared. The action filter binds a LIKE
  // prefix (and search an ILIKE pattern); only a custom plan sees the value.
  const [resourceRows, detailsRows, resourceCount, detailsCount] = await neverAutoPrepare(() => Promise.all([
    selectArm(resourceArm),
    selectArm(detailsArm),
    withTotal ? countArm(resourceArm) : Promise.resolve(null),
    withTotal ? countArm(detailsArm) : Promise.resolve(null),
  ]));

  const rows = mergeFeedPage(resourceRows, detailsRows, offset, limit);

  // Each arm's count is itself capped at FEED_TOTAL_CAP + 1, so the raw sum
  // can read anywhere up to 2 * (FEED_TOTAL_CAP + 1) — that's fine, since
  // all we need past the cap is the boolean "more than FEED_TOTAL_CAP rows
  // matched", not a precise number. When the sum is at or under the cap,
  // neither arm could have hit its own +1 ceiling, so the sum is exact.
  let total: number | null = null;
  let totalIsLowerBound = false;
  if (resourceCount !== null && detailsCount !== null) {
    const rawTotal = resourceCount + detailsCount;
    totalIsLowerBound = rawTotal > FEED_TOTAL_CAP;
    total = totalIsLowerBound ? FEED_TOTAL_CAP : rawTotal;
  }

  const corrections = await loadCorrections(rows.map((row) => row.id));

  const data = rows.map((row) => {
    const correction = corrections.get(row.id) ?? null;
    const corrects = correctsOf(row);
    return {
      id: row.id,
      timestamp: row.timestamp.toISOString(),
      action: row.action,
      message: formatActionMessage(row.action, row.resourceName, row.result) + (correction ? CORRECTION_SUFFIX[correction.outcome] : ''),
      category: categoryOfAction(corrects?.action ?? row.action),
      result: row.result,
      actor: {
        type: row.actorType,
        name: row.actorName || row.actorEmail || resolveActorLabel(row.actorType, row.actorId),
        email: row.actorEmail,
      },
      resource: {
        type: row.resourceType,
        id: row.resourceId,
        name: row.resourceName,
      },
      initiatedBy: row.initiatedBy,
      // Already selected as JSONB by both feed arms; provenance stays top-level.
      // #5788 strips the raw AI session/run ids (OD-9 A); #5751's trigger
      // fields are plain scalars and survive the redaction.
      details: redactAiProvenance(row.details) as (Record<string, unknown> & {
        proposalId?: string | null; triggerKind?: string | null; triggerKey?: string | null;
      }) | null,
      errorMessage: row.errorMessage,
      ipAddress: row.ipAddress,
      correction,
      corrects,
    };
  });

  return {
    data,
    pagination:
      total === null
        ? { page, limit, total }
        : { page, limit, total, totalIsLowerBound },
  };
}

// #5022 W02 (code-review finding, OD-9 A): `ai.script.executed` /
// `ai.command.executed` audit rows carry the RAW `aiSessionId`/`aiAgentRunId`
// in `details` (written by `aiOriginColumns()` in commandQueue.ts /
// scriptDispatch.ts, for correlation with the source row — never intended as
// a disclosure surface). This feed requires only `devices:read`, with no
// owner/site-scope check — unlike `resolveAiOriginSummary`, which is the ONE
// sanctioned place an id may be disclosed, and only to a viewer who can open
// it. Returning `details` verbatim here would hand every technician the exact
// provenance pointer that endpoint exists to withhold. The kind
// (`aiInitiatorKind`) is not sensitive and stays; the ids are stripped
// unconditionally, independent of viewer identity — this feed never
// discloses them, full stop.
const REDACTED_DETAILS_KEYS = ['aiSessionId', 'aiAgentRunId'] as const;

function redactAiProvenance(details: unknown): Record<string, unknown> | null {
  if (!details || typeof details !== 'object') return details as null;
  // #6577: also run the shared secret redaction (the #5570 admin
  // history helper) — legacy rows and direct createAuditLog writers can hold
  // raw credentials in details.
  const redacted = { ...(redactPersistedToolInput(details) as Record<string, unknown>) };
  for (const key of REDACTED_DETAILS_KEYS) {
    delete redacted[key];
  }
  return redacted;
}

export function resolveActorLabel(actorType: string, actorId: string): string {
  if (actorType === 'agent') return 'Agent';
  if (actorType === 'ai_agent') {
    // Autonomous AI-agent principal (wave 3, #3824), distinct from 'agent'
    // (the Go device agent).
    return 'AI Agent';
  }
  if (actorType === 'api_key') return 'API Key';
  if (actorType === 'system') return 'System';
  return 'Unknown';
}

const CORRECTION_SUFFIX: Record<AuditCorrection['outcome'], string> = {
  not_saved: ' (request not saved)',
  unknown: ' (request outcome unknown)',
};

const actionLabels: Record<string, string> = {
  [AUDIT_CORRECTION_ACTION]: 'Correction of an earlier entry',
  'agent.enroll': 'Agent enrolled',
  'agent.command.result.submit': 'Command result submitted',
  'agent.eventlogs.submit': 'Event logs submitted',
  'agent.patches.submit': 'Patch status reported',
  'agent.reliability.submit': 'Reliability data reported',
  'agent.security_status.submit': 'Security status reported',
  'agent.sessions.submit': 'Sessions reported',
  'agent.management_posture.submit': 'Management posture reported',
  'agent.mtls.renewed': 'mTLS certificate renewed',
  'agent.mtls.quarantined': 'Device quarantined (mTLS)',
  'agent.filesystem.threshold_scan.queued': 'Disk threshold scan queued',
  'device.command.queue': 'Command queued',
  'device.agent_recovery.request': 'Agent restart requested through the watchdog',
  'device.update': 'Device updated',
  'device.site_move': 'Device moved to another site',
  'device.site_assignment_confirmed': 'Site assignment confirmed (suggestions off)',
  'device.site_assignment_unconfirmed': 'Site assignment confirmation cleared (suggestions on)',
  'device.decommission': 'Device decommissioned',
  // #8318 reinstall reattach: written on the TARGET record (and the source's
  // org) by services/deviceReattach/audit.ts and reinstallCandidates/notify.ts.
  'device.reinstall_suspected': 'Possible reinstall detected',
  'device.reinstall.requested': 'Reattach of a reinstalled machine requested',
  'device.reinstall.staged': 'Reattach staged by the new install',
  'device.reinstall.cancelled': 'Reattach cancelled',
  'device.reinstall.expired': 'Reattach request expired',
  'device.reinstall.reattached': 'Reinstalled machine reattached',
  // #8318 wave T2: an operator's review of a held TPM key change
  // (services/tpmBaseline). `device.tpm_baseline.recorded` / `.mismatch` are
  // written since wave T1 by the agent's attestation
  // (services/tpmAttestation completeAttestation) with actor_type 'agent', so
  // NON_AGENT_ACTOR keeps them out of the deliberate feed and they need no label.
  'device.tpm_baseline.mismatch_accepted': 'New TPM key accepted as the baseline',
  'device.tpm_baseline.mismatch_dismissed': 'Held TPM key change dismissed',
  'device.agent_token.rotate': 'Agent token rotated',
  'device.patch.install.queue': 'Patch installation queued',
  'device.patch.rollback.queue': 'Patch rollback queued',
  'device.filesystem.scan': 'Filesystem scan started',
  'device.filesystem.cleanup.preview': 'Disk cleanup previewed',
  'device.filesystem.cleanup.execute': 'Disk cleanup executed',
  'device.maintenance.enable': 'Maintenance mode enabled',
  'device.reliability.baseline_set': 'Reliability baseline set',
  'device.reliability.baseline_cleared': 'Reliability baseline cleared',
  // #10190 W05 — written by services/rebootUserActionAudit.ts from the agent's
  // heartbeat (actor 'agent'), so they show on the Activities tab and in the
  // Audit Log, not on the overview's deliberate-action rail.
  'device.reboot.user_postponed': 'Restart postponed at the device',
  'device.reboot.user_restart_now': 'Restart now chosen at the device',
  // #12833 — a pending restart the agent did not perform (rebootUserActionAudit.ts).
  'device.reboot.expired': 'Scheduled restart expired, not performed',
  'device.reboot.expired_audit_log_disabled': 'Scheduled restart expired, not performed: audit log disabled',
  // #12321 — the agent's BitLocker restart reports, written from the heartbeat
  // by services/restartBitLockerEvents.ts (actor 'agent').
  'device.reboot.bitlocker_suspended': 'BitLocker suspended for a restart',
  'device.reboot.bitlocker_not_needed': 'BitLocker suspension not needed for a restart',
  'device.reboot.bitlocker_suspend_failed': 'Restart stopped: BitLocker could not be suspended',
  'device.reboot.bitlocker_resumed': 'BitLocker protection back on',
  'device.reboot.bitlocker_released': 'BitLocker left as found',
  'device.reboot.bitlocker_resume_failed': 'BitLocker could not be switched back on',
  'device.reboot.bitlocker_other': 'BitLocker restart report',
  // #13202: written by the server, not reported by the agent.
  'device.reboot.bitlocker_agent_too_old': 'Restart not sent: the agent is too old for BitLocker suspension',
  'device.reboot.bitlocker_policy_unavailable': 'BitLocker policy could not be read; restarted as usual',
  'device.maintenance.extend': 'Maintenance mode extended',
  'device.maintenance.disable': 'Maintenance mode disabled',
  'device.recovery_key.reveal': 'Recovery key revealed',
  'device.recovery_key.rotate': 'Recovery key rotation requested',
  'agent.recovery_keys.submit': 'Recovery keys escrowed',
  'script.execute': 'Script run requested',
  'script.execute_group_target': 'Script run on device groups requested',
  'script.execution.cancel': 'Script run stop requested',
  // #5022 / W05: written by scriptDispatch.ts at DISPATCH time (result:
  // 'dispatched'), same tense discipline as the agent.command.* rows below —
  // the row can't know the run's outcome yet, so the copy doesn't claim one.
  'ai.script.executed': 'AI script run sent',
  // #3525: NOT YET EMITTED by anything — registered ahead of the cancellation
  // closers (W03), which are what will write it when a cancel resolves without
  // the device proving the stop. Grep will find no call site until then. The
  // copy must not read as though the script kept running OR as though it was
  // stopped, because an unconfirmed cancel says nothing about either.
  'script.execution.cancel.unconfirmed': 'Script stop could not be confirmed',
  // These fire when the command is DISPATCHED to the agent, not when it
  // completes — the audit row's `result` is 'dispatched', not 'success' (see
  // commandQueue.ts, #4225). Keep the copy in the command-sent tense so it
  // doesn't assert an outcome the row can't know yet.
  'agent.command.install_patches': 'Patch install command sent',
  'agent.command.rollback_patches': 'Patch rollback command sent',
  'agent.command.script': 'Script run command sent',
  'agent.command.script_cancel': 'Stop script command sent',
  'agent.command.software_uninstall': 'Software uninstall command sent',
  'agent.command.software_update': 'Software update command sent',
  // #3525 W05 — the run-wide stop. The copy says the run was stopped, never
  // that every device stopped: in-flight actions close on their own evidence
  // and execute_command / deployment actions cannot be recalled at all.
  'automation.run.cancel': 'Automation run stop requested',
  'alert.acknowledge': 'Alert acknowledged',
  'alert.resolve': 'Alert resolved',
  'alert.suppress': 'Alert suppressed',
  'config_policy.assign': 'Configuration policy assigned',
  'config_policy.unassign': 'Configuration policy unassigned',
  'config_policy.assignment_update': 'Configuration policy assignment changed',
  'deployment.create': 'Software deployment created',
  'deployment.start': 'Software deployment started',
  'deployment.cancel': 'Software deployment cancelled',
  'software.deployment.create': 'Software deployment created',
  'software.deployment.cancel': 'Software deployment cancelled',
  'software.uninstall.queue': 'Software uninstall queued',
  'patch.approve': 'Patch approved',
  'patch.decline': 'Patch declined',
  'patch.defer': 'Patch deferred',
  'patch.bulk_approve': 'Patches bulk approved',
  'backup.job.run': 'Backup job started',
  'backup.job.cancel': 'Backup job cancelled',
  'discovery.scan.queue': 'Discovery scan queued',
  'admin.device.approve': 'Device approved',
  'admin.device.deny': 'Device denied',
  'monitor.check.queue': 'Monitor check queued',
  'maintenance_occurrence.start': 'Maintenance window started',
  'maintenance_occurrence.end': 'Maintenance window ended',
};

/**
 * The names that the Activities tab shows (`admin:audit.actions` of the web
 * app, English) where the label above and the action code lack one of their
 * words. Only the search reads them;
 * deviceEventFeed.search.test.ts compares them with the page's own names.
 */
const shownNames: Record<string, string> = {
  'alert.suppress': 'Suppressed an alert',
  'patch.bulk_approve': 'Approved several patches',
  'monitor.check.queue': 'Queued a monitor check',
  'agent.heartbeat.state_change': 'Device state changed',
  'agent.mtls.quarantined': 'Quarantined device: certificate',
  'device.command.cancel': 'Cancelled a command',
  'device.agent_recovery.request': 'Requested an agent restart through the watchdog',
  'device.agent_token.rotate': 'Rotated the agent token',
  'device.move_org.source': 'Moved device to another organization',
  'device.move_org.target': 'Received device from another organization',
  'device.move_org.failed': 'Move to another organization failed',
  'device.site_assignment_confirmed': 'Confirmed the site assignment',
  'device.site_assignment_unconfirmed': 'Cleared the site assignment confirmation',
  'device.decommission': 'Removed device',
  'device.permanent_delete': 'Permanently deleted device',
  'device.restore': 'Restored device',
  'device.reinstall.requested': 'Requested reattaching a reinstalled machine',
  'device.software.uninstall.queue': 'Queued a software uninstall',
  'device.software.update.queue': 'Queued a software update',
  'device.filesystem.cleanup.execute': 'Ran a disk cleanup',
  'device.maintenance.enable': 'Turned on maintenance mode',
  'device.maintenance.disable': 'Turned off maintenance mode',
  'device.reliability.baseline_set': 'Set the reliability baseline',
  'device.reliability.baseline_cleared': 'Cleared the reliability baseline',
  'script.execution.cancel': 'Requested to stop a script run',
  'agent.eventlogs.submit': 'Reported event logs',
  'device.wake_on_lan': 'Requested Wake-on-LAN',
  'device.dev_push': 'Requested a development build push',
  'device.recovery_key.rotate': 'Requested a recovery key rotation',
  'device.create': 'Added device',
  'device.delete': 'Removed device',
  'device.archive': 'Archived device',
  'alert.create': 'Raised alert',
  'alert.dismiss': 'Dismissed alert',
  'backup.restore.create': 'Started a restore',
  'backup.restore.cancel': 'Cancelled a restore',
  'backup.restore.unattested_override': 'Confirmed restore of an unverified snapshot',
  'ai.command.executed': 'AI queued a command',
  'ai.script.executed': 'Requested a script run (with AI or a flow)',
  'script.run': 'Ran script',
  'script.execute': 'Requested a script run on device',
  'script.create': 'Created script',
  'script.update': 'Updated script',
  'script.delete': 'Deleted script',
  'script.execute_group_target': 'Requested a script run on device groups',
  'automation.run.cancel': 'Requested to stop an automation run',
  'deployment.create': 'Created a deployment',
  'deployment.start': 'Started a deployment',
  'deployment.cancel': 'Cancelled a deployment',
  'software.deployment.create': 'Created a software deployment',
  'software.deployment.cancel': 'Cancelled a software deployment',
  'software.uninstall.queue': 'Queued a software uninstall',
  'patch.decline': 'Declined a patch',
  'patch.defer': 'Deferred a patch',
  'discovery.scan.queue': 'Queued a discovery scan',
  'device.command.queue': 'Queued a command',
  'device.reinstall.reattached': 'Reattached a reinstalled machine',
  'device.tpm_baseline.mismatch_dismissed': 'Dismissed a held TPM key change',
  'device.patch.install.queue': 'Queued a patch installation',
  'device.patch.rollback.queue': 'Queued a patch rollback',
  'device.filesystem.scan': 'Started a filesystem scan',
  'device.filesystem.cleanup.preview': 'Previewed a disk cleanup',
  'backup.job.run': 'Started a backup',
  'backup.job.cancel': 'Cancelled a backup',
  'device.recovery_key.reveal': 'Revealed a recovery key',
  session_initiated: 'Session initiated',
  session_offer_submitted: 'Session offer submitted',
  session_consent_granted: 'Remote session consent granted',
  session_consent_denied: 'Remote session declined by user',
  session_consent_blocked_unanswered: 'Remote session blocked: consent prompt not answered',
  session_consent_blocked_unavailable: 'Remote session blocked: consent prompt unavailable',
  session_consent_bypassed: 'Remote session started without an answer to the consent prompt',
  screen_access_consent_blocked: 'Screen access blocked: device requires user consent',
  'remote.session.ended_by_user': 'Remote session ended by the user',
  'terminal.session.summary': 'Terminal session summary',
  'device.command.mark_failed': 'Marked a command as failed',
  // Named by the rule of the web page (auditActionRule.ts), or with a text there only.
  'agent.logs.submit': 'Agent › Logs: submitted',
  'agent.mtls.renew.confirm_denied': 'Agent › Certificate › Renewal › Confirm: denied',
  'agent.mtls.renew.confirmed': 'Agent › Certificate › Renewal: confirmed',
  'agent.mtls.renew.denied': 'Agent › Certificate › Renewal: denied',
  'agent.patches.installed.submit': 'Agent › Patch › Installed: submitted',
  'agent.patches.pending.submit': 'Agent › Patch › Pending: submitted',
  'agent.peripheral_events.submit': 'Agent › Peripheral events: submitted',
  'agent.source.ip.change_limit_reached': 'Agent › Source › IP › Change limit reached',
  'agent.source.ip.changed': 'Agent › Source › IP: updated',
  'agent.token.rotate.confirmed': 'Agent › Token › Rotate: confirmed',
  'agent.token.suspended': 'Agent › Token: suspended',
  'ai.script.unattended_run': 'Approved an unattended AI script run',
  'asset.placement.delete': 'Asset › Placement: deleted',
  'asset.placement.device_wins': 'Asset › Placement › Device wins',
  'asset.placement.update': 'Asset › Placement: updated',
  'assist_request.start': 'Assist request: started',
  'backup.dispatch.denied': 'Backup › Dispatch: denied',
  'backup.seed.pause': 'Backup › Seed: paused',
  'backup.seed.resume': 'Backup › Seed: resumed',
  'backup.vault.create': 'Backup › Vault: created',
  'backup.vault.sync': 'Queued a vault sync',
  'backup.verification.run': 'Started a backup verification',
  'backup.verification_failed': 'Backup verification: failed',
  'backup_provider.device.link': 'Backup provider device: linked',
  'backup_provider.device.unlink': 'Backup provider device: unlinked',
  'bmr.instant_boot.create': 'Started an instant boot',
  'bmr.recovery.checked_in': 'Bare-metal recovery › Recovery › Checked in',
  'bmr.recovery.create': 'Bare-metal recovery › Recovery: created',
  'bmr.token.create': 'Bare-metal recovery › Token: created',
  'bmr.vm_restore.create': 'Started a VM restore',
  'cis.remediation.request': 'CIS › Remediation: requested',
  'create_registry_key': 'Create registry key',
  'delete_registry_key': 'Delete registry key',
  'delete_registry_value': 'Delete registry value',
  'device.auto_update.set': 'Device › Automatic update: set',
  'device.backup_capability.regressed': 'Device › Backup capability › Regressed',
  'device.custom_field.import': 'Device › Custom field: imported',
  'device.custom_field.update': 'Device › Custom field: updated',
  'device.elevation.actuate': 'Device › Elevation › Actuate',
  'device.elevation.actuate.rejected': 'Device › Elevation › Actuate: refused',
  'device.filesystem.system_cleanup.cancel': 'Device › File system › System cleanup: cancelled',
  'device.filesystem.system_cleanup.late_result': 'Device › File system › System cleanup › Late result',
  'device.filesystem.system_cleanup.list': 'Device › File system › System cleanup › List',
  'device.filesystem.system_cleanup.queue': 'Device › File system › System cleanup: queued',
  'device.filesystem.system_cleanup.run': 'System cleanup run',
  'device.function.set': 'Device › Function: set',
  'device.homebrew_bootstrap': 'Device › Homebrew bootstrap',
  'device.isolation.break_glass_code_view': 'Device › Isolation › Break glass code: viewed',
  'device.isolation.dead_man_not_enforced': 'Device › Isolation › Dead man not enforced',
  'device.isolation.extend': 'Device › Isolation: extended',
  'device.isolation.policy_group_refused': 'Device › Isolation › Policy group: refused',
  'device.isolation.refused': 'Device › Isolation: refused',
  'device.isolation.release': 'Requested the end of device isolation',
  'device.isolation.release_token_issued': 'Device › Isolation › Release token: issued',
  'device.isolation.release_token_requirement_not_enforced': 'Device › Isolation › Release token requirement not enforced',
  'device.isolation.request': 'Device › Isolation: requested',
  'device.oem_updates.observe': 'Device › Oem updates › Observe',
  'device.oem_updates.run': 'Requested an OEM update run',
  'device.pam_reconciliation_reset': 'Requested a PAM reconciliation reset',
  'device.parked.assigned': 'Device › Parked: assigned',
  'device.parked.expired': 'Device › Parked: expired',
  'device.patch.broken_install.dismiss': 'Device › Patch › Broken install: dismissed',
  'device.patch.install.held_override': 'Device › Patch › Install › Held override',
  'device.patch.recheck.queue': 'Device › Patch › Recheck: queued',
  'device.patch.repair.queue': 'Device › Patch › Repair: queued',
  'device.provision': 'Device › Provisioning',
  'device.provision.credentials_retired': 'Device › Provisioning › Credentials: retired',
  'device.provision.fetch': 'Device › Provisioning › Fetch',
  'device.recovery_key.collect': 'Device › Recovery key › Collect',
  'device.remote_access_launch_url.issued': 'Device › Remote access launch URL: issued',
  'device.remote_access_launch_url.scheme_rejected': 'Device › Remote access launch URL › Scheme: refused',
  'device.role.ai_correction': 'Device › Role › AI correction',
  'device.role.self_reported_privileged_flip_blocked': 'Device › Role › Self reported privileged flip blocked',
  'device.software.update.held_override': 'Device › Software › Update › Held override',
  'device.tpm_attestation.failed': 'Device › TPM attestation: failed',
  'device.tpm_baseline.mismatch': 'Device › TPM baseline › Mismatch',
  'device.tpm_baseline.recorded': 'Device › TPM baseline: recorded',
  'device.wake_on_lan.allow_again': 'Device › Wake on lan › Allow again',
  'device.warranty.refresh': 'Queued a warranty refresh',
  'device_command.not_received': 'Device command › Not received',
  'device_command.redelivered': 'Device command › Redelivered',
  'device_group.device.pin': 'Device group › Device › Pin',
  'device_group.device.remove': 'Device group › Device: removed',
  'device_group.device.unpin': 'Device group › Device › Unpin',
  'diagnostic_access.approved': 'Diagnostic access: approved',
  'diagnostic_access.denied': 'Diagnostic access: denied',
  'diagnostic_access.directory_list_authorized': 'Diagnostic access › Directory list: authorized',
  'diagnostic_access.directory_listed': 'Diagnostic access › Directory listed',
  'diagnostic_access.file_read': 'Diagnostic access › File read',
  'diagnostic_access.file_read_authorized': 'Diagnostic access › File read: authorized',
  'diagnostic_access.requested': 'Diagnostic access: requested',
  'diagnostic_access.revoked': 'Diagnostic access: revoked',
  'diagnostic_access.self_approval': 'Diagnostic access › Self approval',
  'disable_scheduled_task': 'Disable scheduled task',
  'discovery.asset.link': 'Discovery › Asset: linked',
  'dr.step.bare_metal_rebuild.dispatch': 'Dr step bare metal rebuild dispatch',
  'edr.endpoint.link': 'EDR endpoint: linked',
  'edr.endpoint.unlink': 'EDR endpoint: unlinked',
  'enable_scheduled_task': 'Enable scheduled task',
  'endpoint_chat.close': 'Device chat: closed',
  'endpoint_chat.open': 'Device chat: opened',
  'file.download': 'File: downloaded',
  'file_copy': 'File: copied',
  'file_delete': 'File: deleted',
  'file_mkdir': 'File mkdir',
  'file_move': 'File: moved',
  'file_restore': 'File: restored',
  'file_trash_purge': 'File trash: permanently deleted',
  'file_upload': 'File: uploaded',
  'hyperv.backup': 'Hyper-V › Backup',
  'hyperv.discover': 'Hyper-V › Discover',
  'hyperv.restore': 'Started a Hyper-V restore',
  'kill_process': 'Kill process',
  'ml.remediation_suggestion.execute': 'Requested a suggested remediation',
  'mobile.device.action': 'Mobile device › Action',
  'monitor.escalation.reset': 'Monitor › Escalation: reset',
  'monitor.test': 'Started a monitor test',
  'mssql.backup': 'SQL Server › Backup',
  'mssql.discover': 'SQL Server › Discover',
  'network.change.link_device': 'Network › Change › Device: linked',
  'patch.advisory.feed_sync': 'Queued a patch advisory sync',
  'patch.rollback': 'Queued a patch rollback',
  'patch.version.release': 'Lifted the hold on a patch version',
  'portal.asset.checkin': 'Portal › Asset › Checkin',
  'portal.asset.checkout': 'Portal › Asset checkout',
  'restart_service': 'Restart service',
  'run_scheduled_task': 'Run scheduled task',
  'script.proposal.verification_failed': 'Script proposal › Verification: failed',
  'script.proposal.verified': 'Script proposal: verified',
  'sensitive_data.scan.dispatch_denied': 'Sensitive data scan › Dispatch: denied',
  'set_registry_value': 'Set registry value',
  'software.deployment.retry': 'Requested a retry of a software deployment',
  'start_service': 'Service: started',
  'stop_service': 'Service: stopped',
  'time_sync.enforced': 'Time sync enforced',
  'vulnerability.remediate': 'Vulnerability › Remediate',
  'vulnerability.reopen': 'Vulnerability: reopened',
};

/** The names of the web app (`audit.commands` of `admin.json`) for `agent.command.<type>`, shown as "Queued command: <name>". */
const shownCommandNames: Record<string, string> = {
  agent_rollback_v1: 'Roll back the agent',
  apply_audit_policy_baseline: 'Apply the audit policy baseline',
  apply_browser_policy: 'Apply browser policy',
  apply_cis_remediation: 'Apply CIS remediation',
  backup_restore: 'Restore backup',
  backup_run: 'Run backup',
  backup_stop: 'Stop backup',
  backup_test_restore: 'Test restore',
  backup_verify: 'Verify backup',
  bare_metal_rebuild: 'Bare-metal rebuild',
  bmr_recover: 'Bare-metal recovery',
  cancel_reboot: 'Cancel scheduled reboot',
  capture_pprof: 'Capture agent profile',
  cis_benchmark: 'Run CIS benchmark',
  collect_audit_policy: 'Collect audit policy',
  collect_evidence: 'Collect evidence',
  collect_reliability_metrics: 'Collect reliability metrics',
  computer_action: 'Computer action',
  encrypt_file: 'Encrypt file',
  encryption_collect_keys: 'Collect recovery keys',
  encryption_rotate_key: 'Rotate recovery key',
  execute_containment: 'Execute containment',
  file_copy: 'Copy file',
  file_delete: 'Delete file',
  file_mkdir: 'Create folder',
  file_rename: 'Rename file',
  file_trash_purge: 'Purge trash',
  file_trash_restore: 'Restore file from trash',
  file_write: 'Write file',
  filesystem_analysis: 'Filesystem analysis',
  force_reboot: 'Force reboot',
  hardware_profile: 'Hardware profile',
  homebrew_bootstrap: 'Install Homebrew',
  hyperv_backup: 'Hyper-V backup',
  hyperv_checkpoint: 'Hyper-V checkpoint',
  hyperv_restore: 'Hyper-V restore',
  hyperv_vm_state: 'Change Hyper-V VM state',
  install_patches: 'Install patches',
  kill_process: 'Kill process',
  lock: 'Lock signed-in session',
  manage_startup_item: 'Manage startup item',
  mssql_backup: 'SQL Server backup',
  mssql_restore: 'SQL Server restore',
  mssql_verify: 'Verify SQL Server backup',
  notify_user: 'Notify user',
  patch_scan: 'Scan for patches',
  peripheral_policy_sync: 'Sync peripheral policy',
  peripheral_policy_sync_v2: 'Sync peripheral policy',
  quarantine_file: 'Quarantine file',
  reboot: 'Reboot',
  reboot_safe_mode: 'Reboot into safe mode',
  refresh_inventory: 'Refresh inventory',
  registry_delete: 'Delete registry value',
  registry_key_create: 'Create registry key',
  registry_key_delete: 'Delete registry key',
  registry_set: 'Set registry value',
  release_containment: 'Release containment',
  repair_package: 'Repair package',
  restart_service: 'Restart service',
  retract_message: 'Retract message',
  rollback_patches: 'Roll back patches',
  schedule_reboot: 'Scheduled reboot',
  script: 'Run script',
  script_cancel: 'Cancel script',
  secure_delete_file: 'Securely delete file',
  security_collect_status: 'Collect security status',
  security_scan: 'Run security scan',
  security_threat_quarantine: 'Quarantine threat',
  security_threat_remove: 'Remove threat',
  security_threat_restore: 'Restore threat',
  self_uninstall: 'Uninstall agent',
  sensitive_data_scan: 'Scan for sensitive data',
  set_auto_update: 'Set auto update',
  set_log_level: 'Set log level',
  shutdown: 'Shutdown',
  software_install: 'Install software',
  software_uninstall: 'Uninstall software',
  software_update: 'Update software',
  start_service: 'Start service',
  stop_service: 'Stop service',
  system_cleanup_list: 'List system cleanup items',
  system_cleanup_run: 'Run system cleanup',
  system_state_collect: 'Collect system state',
  take_screenshot: 'Take screenshot',
  task_disable: 'Disable scheduled task',
  task_enable: 'Enable scheduled task',
  task_run: 'Run scheduled task',
  terminal_start: 'Start terminal',
  time_apply_policy: 'Apply time policy',
  time_resync: 'Sync clock',
  time_set_timezone: 'Set time zone',
  update: 'Update agent',
  vault_configure: 'Configure vault',
  vault_sync: 'Sync vault',
  verify_packages: 'Verify packages',
  vm_instant_boot: 'Instant-boot VM',
  vm_restore_from_backup: 'Restore VM from backup',
  vss_writer_list: 'List VSS writers',
};
for (const [type, name] of Object.entries(shownCommandNames)) shownNames[`agent.command.${type}`] = `Queued command: ${name}`;

const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The words of an action for the search: of its label, its code and its shown name. */
const searchableNames: ReadonlyArray<[action: string, words: string[]]> = [...new Set([...Object.keys(actionLabels), ...Object.keys(shownNames)])]
  .map((action) => [action, wordsOf(`${actionLabels[action] ?? ''} ${action} ${shownNames[action] ?? ''}`)]);

/** The actions whose name has every word of `search`, in any order; a word may be cut short ("remov"). */
export function actionsNamed(search: string): string[] {
  const asked = wordsOf(search);
  if (asked.length === 0) return [];
  return searchableNames
    .filter(([, words]) => asked.every((part) => words.some((word) => word.startsWith(part))))
    .map(([action]) => action);
}

/** The codes that the search knows, of those a page sends with it. Another is passed over: the page may be newer. */
function knownActions(codes: string[]): string[] {
  const asked = new Set(codes);
  return asked.size === 0 ? [] : searchableNames.map(([action]) => action).filter((action) => asked.has(action));
}

/** The page's entry for the queued commands without a name of their own (`agent.command.<type>`); stands for all of them. */
const ALL_QUEUED_COMMANDS = 'agent.command.*';

/** The words "Queued command", under which the list shows `agent.command.<type>`. */
const QUEUED_COMMAND = /^\s*queued\s+command\b/i;

function namedActionConditions(search: string, searchActions: string[]): SQL[] {
  const conditions: SQL[] = [];
  const actions = [...new Set([...actionsNamed(search), ...knownActions(searchActions)])];
  if (actions.length > 0) conditions.push(matchesAction((action) => sql`${action} in ${actions}`));
  // "Queued a command — Run script": the type stands in the name of the thing.
  const queuedTypes = actions
    .filter((code) => code.startsWith('agent.command.') && code !== ALL_QUEUED_COMMANDS)
    .map((code) => code.slice('agent.command.'.length));
  if (queuedTypes.length > 0) {
    conditions.push(and(eq(auditLogs.resourceType, 'device_command'), inArray(auditLogs.resourceName, queuedTypes))!);
  }
  if (QUEUED_COMMAND.test(search)) {
    const types = wordsOf(search.replace(QUEUED_COMMAND, ''));
    conditions.push(matchesAction((action) => and(
      sql`${action} LIKE ${likePrefixPattern('agent.command.')}`,
      ...types.map((word) => ilike(action, `%${word}%`)),
    )!));
  }
  if (searchActions.includes(ALL_QUEUED_COMMANDS)) {
    // The result that an agent sends back is no queued command, and the list does not call it one.
    conditions.push(matchesAction((action) => sql`(${action} LIKE ${likePrefixPattern('agent.command.')} AND ${action} <> 'agent.command.result.submit')`));
  }
  return conditions;
}

export function formatActionMessage(action: string, resourceName: string | null, result: string): string {
  const label = actionLabels[action];
  if (label) {
    // The `failure` of a correcting entry is about the entry it corrects; writing the correction did not fail.
    const failed = result === 'failure' && action !== AUDIT_CORRECTION_ACTION;
    const suffix = failed ? ' (failed)' : result === 'denied' ? ' (denied)' : '';
    return resourceName ? `${label} — ${resourceName}${suffix}` : `${label}${suffix}`;
  }

  // Fallback: humanize the action string
  const humanized = action
    .replace(/\./g, ' › ')
    .replace(/_/g, ' ');
  const suffix = result === 'failure' ? ' (failed)' : result === 'denied' ? ' (denied)' : '';
  return resourceName ? `${humanized} — ${resourceName}${suffix}` : `${humanized}${suffix}`;
}
