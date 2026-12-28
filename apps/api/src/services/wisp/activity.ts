/**
 * Wisp W06 Task 14 — the activity timeline and the live "checking…" line
 * (w00 A31). A DERIVED union, no table:
 *
 *   assessment  ai_agent_runs        grant_id = G, profile 'assessment'
 *   concern     wisp_concerns        raised_by_grant_id = G OR a recipient row for G
 *   approval    action_intents       requesting_agent_run_id → a run with grant_id = G
 *   memory      ai_memory_blocks     authored_by_grant_id = G
 *   nudge/brief user_notifications   user_id = grantor AND metadata->>'grantId' = G
 *   specialist  ai_agent_runs        grant_id = G, trigger_ref->>'source' = 'wisp_specialist'
 *                 (#11084; read in the same query as assessments), plus a
 *                 count of pending_approval action_intents for each one that
 *                 is awaiting_approval (pendingApprovalsByRun)
 *
 * Every read runs in system context (the caller may be a request, a worker or
 * the brief), pinned to the ceiling's grant / partner / grantor. Isolation is
 * the ceiling's, applied twice: IN SQL (readable orgs, partner-level rows only
 * for a partner-wide grant with full reach — the concerns.ts rule), then as a
 * belt every item passes `assertReadWithinCeiling` before it leaves (the org /
 * site terms without the status gate: a PAUSED grant's thread still reads its
 * history from the stored revision, #10104). Org-NULL
 * nudge / brief / memory items are the grantor's own and need no org term.
 *
 * Keyset: (at DESC, kind DESC, id DESC), compared at MILLISECOND precision in
 * SQL (`date_trunc`) because the cursor carries a JS Date. Each source fetches
 * `limit + 1` past the cursor; the union is merged, sorted and sliced.
 */
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import {
  WISP_ACTIVITY_KINDS,
  deriveConcernProposalState,
  parseWispClosedErrorCode,
  memoryBlockSubjectText,
  type ActivityItem,
  type ConcernProposalState,
  type CurrentActivity,
  type WispActivityKind,
} from '@breeze/shared';
import { db } from '../../db';
import { actionIntents } from '../../db/schema/actionIntents';
import { aiAgentRuns } from '../../db/schema/aiAgents';
import { devices } from '../../db/schema/devices';
import { aiMemoryBlocks } from '../../db/schema/aiMemoryBlocks';
import { userNotifications } from '../../db/schema/notifications';
import { organizations } from '../../db/schema/orgs';
import { wispConcernRecipients, wispConcerns } from '../../db/schema/wispConcerns';
import { assertReadWithinCeiling, CeilingViolationError, inSystemContext, type GrantCeiling } from './grantAuthority';
import {
  WISP_EXPIRED_SENTENCE,
  WISP_NO_APPROVER_SENTENCE,
  isNoEligibleApproverCode,
  isPolicyAuthorizedWispAttempt,
  wispAttemptOutcome,
  wispAttemptSentence,
  wispRestartLabel,
  wispRestartNames,
  type WispAttemptCopyRow,
} from './actionReportCopy';
import { effectiveIntentStatusSql, intentReviewOpenSql } from './approvalReview';
import { webDeepLink } from './nudgeLinks';
import { SPECIALIST_KIND_LABELS, type SpecialistKind } from './specialistPolicy';

export type { ActivityItem, CurrentActivity } from '@breeze/shared';

export class InvalidActivityCursorError extends Error {
  readonly code = 'invalid_cursor' as const;
  constructor() {
    super('Invalid activity cursor');
    this.name = 'InvalidActivityCursorError';
  }
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_CURSOR_LENGTH = 256;
/** Lowercase only: Postgres renders uuids lowercase, and the JS tiebreak must match its byte order. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The assessment profile literal (`isAssessmentProfile`, aiAgents/assessmentProfile.ts) as SQL needs it. */
const ASSESSMENT_PROFILE = 'assessment' as const;
/** `triggerRefFor` (specialistLaunchers.ts) stamps every coordinator-admitted run with this source. */
const SPECIALIST_SOURCE = 'wisp_specialist' as const;

export type ActivityCursor = { at: Date; kind: WispActivityKind; id: string };

export function encodeActivityCursor(item: Pick<ActivityItem, 'at' | 'kind' | 'id'>): string {
  return Buffer.from(`${item.at}|${item.kind}|${item.id}`, 'utf8').toString('base64url');
}

/** Throws InvalidActivityCursorError on anything but a cursor this module encoded. */
export function decodeActivityCursor(cursor: string): ActivityCursor {
  if (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw new InvalidActivityCursorError();
  const parts = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (parts.length !== 3) throw new InvalidActivityCursorError();
  const [atText, kind, id] = parts as [string, string, string];
  const at = new Date(atText);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== atText) throw new InvalidActivityCursorError();
  if (!(WISP_ACTIVITY_KINDS as readonly string[]).includes(kind)) throw new InvalidActivityCursorError();
  if (!UUID_RE.test(id)) throw new InvalidActivityCursorError();
  return { at, kind: kind as WispActivityKind, id };
}

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

type Keyed = { ms: number; kind: WispActivityKind; id: string };
type Row = { key: Keyed; item: ActivityItem };

/** Negative when `a` comes first (newer) in (at DESC, kind DESC, id DESC). */
function compareKeys(a: Keyed, b: Keyed): number {
  if (a.ms !== b.ms) return b.ms - a.ms;
  if (a.kind !== b.kind) return a.kind < b.kind ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

const ms = (column: SQLWrapper): SQL => sql`date_trunc('milliseconds', ${column})`;

/**
 * Rows strictly after the cursor. `kind` is the source's constant kind, or an
 * SQL expression when one source yields two kinds (nudge / brief). `noTz`:
 * the column is `timestamp without time zone` holding UTC (user_notifications).
 */
function keysetAfter(cursor: ActivityCursor | null, at: SQL, kind: WispActivityKind | SQL, id: SQLWrapper, noTz = false): SQL | undefined {
  if (!cursor) return undefined;
  const iso = cursor.at.toISOString();
  const bound = () => (noTz ? sql`(${iso}::timestamptz AT TIME ZONE 'UTC')` : sql`${iso}::timestamptz`);
  const sameAt = (tail: SQL) => sql`(${at} < ${bound()} OR (${at} = ${bound()} AND ${tail}))`;
  if (typeof kind === 'string') {
    if (kind < cursor.kind) return sql`${at} <= ${bound()}`;
    if (kind > cursor.kind) return sql`${at} < ${bound()}`;
    return sameAt(sql`${id} < ${cursor.id}::uuid`);
  }
  return sameAt(sql`(${kind} < ${cursor.kind} COLLATE "C" OR (${kind} = ${cursor.kind} COLLATE "C" AND ${id} < ${cursor.id}::uuid))`);
}

// ---------------------------------------------------------------------------
// Ceiling
// ---------------------------------------------------------------------------

/**
 * Orgs whose rows this ceiling may read — the concerns.ts `readableOrgIds`
 * rule: a site-restricted ceiling (ceiling-wide, or the org's own membership
 * term) cannot be shown to cover an org-level row, so those orgs read nothing.
 */
function readableOrgIds(ceiling: GrantCeiling): string[] {
  if (ceiling.siteIds !== null) return [];
  return [...ceiling.orgIds].filter((id) => (ceiling.orgTerms.get(id)?.siteIds ?? null) === null);
}

/** Partner-level (org NULL) concern / assessment / approval rows: the concerns.ts partner-level rule. */
function readsPartnerLevel(ceiling: GrantCeiling): boolean {
  return ceiling.scopeOrgId === null && ceiling.partnerWide && ceiling.siteIds === null;
}

const GRANTOR_OWN_KINDS: ReadonlySet<WispActivityKind> = new Set(['nudge', 'brief', 'memory']);

/** The belt: the item's org term against the ceiling (active, or a paused grant's read-only one). */
function passesCeiling(ceiling: GrantCeiling, item: ActivityItem): boolean {
  if (item.orgId === null && GRANTOR_OWN_KINDS.has(item.kind)) return true;
  try {
    assertReadWithinCeiling(ceiling, { orgId: item.orgId });
    return true;
  } catch (err) {
    if (err instanceof CeilingViolationError) return false;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Item builders (field by field — never a row spread)
// ---------------------------------------------------------------------------

function truncate(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

const optionalText = (text: string | null, max: number): string | null => (text && text.trim() ? truncate(text, max) : null);
const humanize = (s: string): string => s.replace(/_/g, ' ');

function row(kind: WispActivityKind, id: string, at: Date, fields: Omit<ActivityItem, 'id' | 'at' | 'kind'>): Row {
  return {
    key: { ms: at.getTime(), kind, id },
    item: {
      id, at: at.toISOString(), kind, orgId: fields.orgId, title: fields.title, detail: fields.detail, href: fields.href, costCents: fields.costCents,
      ...(fields.runStatus ? { runStatus: fields.runStatus } : {}),
      ...(fields.pendingApprovals !== undefined
        ? { pendingApprovals: fields.pendingApprovals, pendingIntentId: fields.pendingIntentId ?? null }
        : {}),
    },
  };
}

/** The specialist kind a coordinator-admitted run's profile came from (#11084). */
const PROFILE_SPECIALIST_KIND: Readonly<Record<string, SpecialistKind>> = Object.freeze({
  device_troubleshooting: 'device_troubleshooting',
  remediation_research: 'remediation_research',
  patch: 'patch_plan',
  analysis: 'analysis',
  sweep: 'sweep',
});

/**
 * "Device troubleshooting · FRONT-DESK-01" — the label without its article,
 * then the device (its display name, else its hostname: #11673) or the org.
 */
function specialistTitle(profile: string, device: { displayName: string | null; hostname: string | null }, orgName: string): string {
  const kind = Object.hasOwn(PROFILE_SPECIALIST_KIND, profile) ? PROFILE_SPECIALIST_KIND[profile] : undefined;
  const label = kind ? SPECIALIST_KIND_LABELS[kind].replace(/^(a|an) /, '') : 'specialist';
  const target = [device.displayName, device.hostname].find((name) => name && name.trim())?.trim() ?? orgName;
  return truncate(`${label.charAt(0).toUpperCase()}${label.slice(1)} · ${target}`, 140);
}

function assessmentTitle(status: string, orgName: string): string {
  if (status === 'queued' || status === 'running') return `Checking ${orgName}`;
  if (status === 'completed') return `Checked ${orgName}`;
  return `Assessment ${humanize(status)}: ${orgName}`;
}

const CONCERN_STATUS_LABEL: Record<string, string> = { open: 'Raised', snoozed: 'Snoozed', resolved: 'Resolved', dismissed: 'Dismissed' };

/** A same-origin relative path, or null (user_notifications.link has a CHECK; this is a belt). */
const relativeHref = (link: string | null): string | null => (link && link.startsWith('/') && !link.startsWith('//') ? link : null);

// ---------------------------------------------------------------------------
// Sources — each must run inside the caller's system context
// ---------------------------------------------------------------------------

type SourceArgs = { ceiling: GrantCeiling; readable: string[]; cursor: ActivityCursor | null; take: number; threadId: string | null };

/**
 * Assessments and (#11084) specialist runs under the grant, in ONE query: both
 * are `ai_agent_runs` rows pinned to the grant, told apart by profile / the
 * launcher's trigger_ref source. `kind` is an SQL expression for the keyset.
 */
async function runRows({ ceiling, readable, cursor, take }: SourceArgs): Promise<Row[]> {
  // ai_agent_runs.org_id is NOT NULL: there is no partner-level branch.
  if (readable.length === 0) return [];
  const at = ms(sql`COALESCE(${aiAgentRuns.finishedAt}, ${aiAgentRuns.queuedAt})`);
  const triggerSource = sql<string | null>`${aiAgentRuns.triggerRef} ->> 'source'`;
  const isAssessment = sql`${aiAgentRuns.profile} = ${ASSESSMENT_PROFILE}`;
  const kind = sql<string>`(CASE WHEN ${isAssessment} THEN 'assessment' ELSE 'specialist' END)`;
  const rows = await db
    .select({
      id: aiAgentRuns.id, orgId: aiAgentRuns.orgId, orgName: organizations.name, status: aiAgentRuns.status,
      summary: aiAgentRuns.summary, costCents: aiAgentRuns.costCents, queuedAt: aiAgentRuns.queuedAt, finishedAt: aiAgentRuns.finishedAt,
      profile: aiAgentRuns.profile, triggerSource, deviceHostname: devices.hostname,
      deviceDisplayName: devices.displayName,
    })
    .from(aiAgentRuns)
    .innerJoin(organizations, and(eq(organizations.id, aiAgentRuns.orgId), eq(organizations.partnerId, ceiling.partnerId)))
    .leftJoin(devices, and(eq(devices.id, aiAgentRuns.deviceId), eq(devices.orgId, aiAgentRuns.orgId)))
    .where(and(
      eq(aiAgentRuns.grantId, ceiling.grantId),
      or(isAssessment, sql`${triggerSource} = ${SPECIALIST_SOURCE}`),
      inArray(aiAgentRuns.orgId, readable),
      keysetAfter(cursor, at, kind, aiAgentRuns.id),
    ))
    .orderBy(desc(at), sql`${kind} COLLATE "C" DESC`, desc(aiAgentRuns.id))
    .limit(take);
  const isSpecialist = (r: (typeof rows)[number]) => r.triggerSource === SPECIALIST_SOURCE && r.profile !== ASSESSMENT_PROFILE;
  const pending = await pendingApprovalsByRun(
    rows.filter((r) => isSpecialist(r) && r.status === 'awaiting_approval').map((r) => r.id),
    readable,
  );
  return rows.map((r) => {
    const at = r.finishedAt ?? r.queuedAt;
    // Belt: a row is a specialist only when BOTH the source says so and it is
    // not an assessment (the SQL CASE above, re-derived from the row).
    if (isSpecialist(r)) {
      const parked = pending.get(r.id);
      return row('specialist', r.id, at, {
        orgId: r.orgId,
        title: specialistTitle(r.profile, { displayName: r.deviceDisplayName ?? null, hostname: r.deviceHostname ?? null }, r.orgName),
        detail: optionalText(r.summary, 200),
        href: `/ai-agents/runs/${r.id}`,
        costCents: r.costCents,
        runStatus: r.status,
        ...(parked ? { pendingApprovals: parked.count, pendingIntentId: parked.oldestIntentId } : {}),
      });
    }
    return row('assessment', r.id, at, {
      orgId: r.orgId,
      title: assessmentTitle(r.status, r.orgName),
      detail: optionalText(r.summary, 200),
      href: `/ai-agents/runs/${r.id}`,
      costCents: r.costCents,
    });
  });
}

/**
 * Steps still waiting on a person, per approval-parked run. A run never leaves
 * `awaiting_approval` (no transitionRunStatus call site starts there; #11965),
 * so the status alone cannot say whether anyone is still being waited on. Every run id
 * passed in gets an entry (count 0 when nothing is pending). Runs come from the
 * ceiling-filtered run query; the org term is repeated here as a belt.
 */
async function pendingApprovalsByRun(
  runIds: string[],
  readable: string[],
): Promise<Map<string, { count: number; oldestIntentId: string | null }>> {
  const byRun = new Map<string, { count: number; oldestIntentId: string | null }>();
  if (runIds.length === 0) return byRun;
  for (const id of runIds) byRun.set(id, { count: 0, oldestIntentId: null });
  const rows = await db
    .select({ id: actionIntents.id, runId: actionIntents.requestingAgentRunId, status: actionIntents.status })
    .from(actionIntents)
    .where(and(
      inArray(actionIntents.requestingAgentRunId, runIds),
      eq(actionIntents.status, 'pending_approval'),
      inArray(actionIntents.orgId, readable),
    ))
    .orderBy(asc(actionIntents.createdAt), asc(actionIntents.id));
  for (const r of rows) {
    const entry = r.runId ? byRun.get(r.runId) : undefined;
    if (!entry || r.status !== 'pending_approval') continue;
    entry.count += 1;
    entry.oldestIntentId ??= r.id;
  }
  return byRun;
}

async function concernRows({ ceiling, readable, cursor, take, threadId }: SourceArgs): Promise<Row[]> {
  const branches: SQL[] = [];
  if (readable.length > 0) branches.push(inArray(wispConcerns.orgId, readable));
  if (readsPartnerLevel(ceiling)) branches.push(isNull(wispConcerns.orgId));
  if (branches.length === 0) return [];
  const at = ms(wispConcerns.updatedAt);
  const rows = await db
    .select({
      id: wispConcerns.id, orgId: wispConcerns.orgId, summary: wispConcerns.summary, severity: wispConcerns.severity,
      status: wispConcerns.status, outcome: wispConcerns.outcome, updatedAt: wispConcerns.updatedAt,
    })
    .from(wispConcerns)
    .where(and(
      eq(wispConcerns.partnerId, ceiling.partnerId),
      or(
        eq(wispConcerns.raisedByGrantId, ceiling.grantId),
        sql`EXISTS (SELECT 1 FROM ${wispConcernRecipients} WHERE ${wispConcernRecipients.concernId} = ${wispConcerns.id} AND ${wispConcernRecipients.grantId} = ${ceiling.grantId})`,
      ),
      branches.length === 1 ? branches[0] : or(...branches),
      keysetAfter(cursor, at, 'concern', wispConcerns.id),
    ))
    .orderBy(desc(at), desc(wispConcerns.id))
    .limit(take);
  return rows.map((r) => row('concern', r.id, r.updatedAt, {
    orgId: r.orgId,
    title: `${CONCERN_STATUS_LABEL[r.status] ?? humanize(r.status)}: ${truncate(r.summary, 120)}`,
    detail: optionalText(r.outcome, 200) ?? `Severity: ${r.severity}`,
    href: threadId ? webDeepLink(threadId, r.id) : null,
    costCents: null,
  }));
}

/** `wispAssessmentTriggerKey(concernId)` read back; only a canonical uuid is accepted. */
const WISP_CONCERN_TRIGGER_KEY_RE = /^wisp_assessment:concern:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function concernIdFromTriggerKey(key: string | null | undefined): string | null {
  return key ? (WISP_CONCERN_TRIGGER_KEY_RE.exec(key)?.[1] ?? null) : null;
}

/** #12945 (wave map C8): an intent row is titled by its proposal state, server-built English. */
function approvalTitle(state: ConcernProposalState, target: string): string {
  switch (state) {
    case 'would_do': return `Wisp would do: ${target}`;
    case 'refused': return `Not sent: ${target}`;
    case 'awaiting_approval': return `Approval requested: ${target}`;
    default: return `Wisp proposal ${humanize(state)}: ${target}`;
  }
}

/**
 * Only a row a person can still review links to the approvals inbox (W03b,
 * D11: a pending intent inside its deadline with a live request; database
 * time, `intentReviewOpenSql`). Any other row links to its concern when its
 * trigger key names one and the caller gave a thread, and has no link
 * otherwise.
 */
function approvalHref(r: { id: string; reviewOpen: boolean; triggerKey: string | null | undefined }, threadId: string | null): string | null {
  if (r.reviewOpen) return `/approvals#intent-${r.id}`;
  const concernId = concernIdFromTriggerKey(r.triggerKey);
  return concernId && threadId ? webDeepLink(threadId, concernId) : null;
}

/**
 * An intent row's detail. A closed Wisp proposal says why it was not sent,
 * never "cancelled": Record only, a refusal, nobody able to approve it, or
 * nobody deciding it in time (W03b, D11). A row a person or a policy decided
 * keeps its humanized status here; a policy-authorised Wisp attempt is
 * described by `wispAttemptSentence` instead (see `approvalRows`).
 */
function approvalDetail(status: string, errorCode: string | null, decidedVia: string | null): string {
  if (status === 'pending_approval') return 'Waiting for approval';
  const closed = status === 'cancelled' ? parseWispClosedErrorCode(errorCode) : null;
  if (closed?.kind === 'record_only') return 'Not sent for approval (Record only)';
  if (closed?.kind === 'refused') return `Not sent: ${humanize(closed.code)}`;
  if (status === 'cancelled' && isNoEligibleApproverCode(errorCode)) return WISP_NO_APPROVER_SENTENCE;
  if (status === 'expired' && decidedVia === null) return WISP_EXPIRED_SENTENCE;
  return humanize(status);
}

/** The Wisp operation whose proposals are named in words (service and device), not by the audit signature. */
const WISP_RESTART_OP_KEY = 'manage_services:restart';

async function approvalRows({ ceiling, readable, cursor, take, threadId }: SourceArgs): Promise<Row[]> {
  // action_intents.org_id is NOT NULL: there is no partner-level branch.
  if (readable.length === 0) return [];
  const at = ms(actionIntents.createdAt);
  const rows = await db
    .select({
      // W03b (D11): past its decide-by deadline a pending row reads as the expiry the reaper will write.
      id: actionIntents.id, orgId: actionIntents.orgId, status: effectiveIntentStatusSql, errorCode: actionIntents.errorCode,
      reviewOpen: intentReviewOpenSql,
      triggerKey: actionIntents.triggerKey, targetSummary: actionIntents.targetSummary, createdAt: actionIntents.createdAt,
      // W03b (D11): what names a Wisp restart in words and says how an unattended attempt went.
      decidedVia: actionIntents.decidedVia, triggerKind: actionIntents.triggerKind, wispOpKey: actionIntents.wispOpKey,
      wispUnattendedReason: actionIntents.wispUnattendedReason, wispDispatch: actionIntents.wispDispatch,
      wispCommandId: actionIntents.wispCommandId, wispVerification: actionIntents.wispVerification,
      serviceName: sql<string | null>`${actionIntents.arguments} ->> 'serviceName'`,
      deviceDisplayName: devices.displayName, deviceHostname: devices.hostname,
    })
    .from(actionIntents)
    .innerJoin(aiAgentRuns, and(eq(aiAgentRuns.id, actionIntents.requestingAgentRunId), eq(aiAgentRuns.orgId, actionIntents.orgId)))
    .leftJoin(devices, and(eq(devices.id, actionIntents.scopeDeviceId), eq(devices.orgId, actionIntents.orgId)))
    .where(and(
      eq(aiAgentRuns.grantId, ceiling.grantId),
      inArray(actionIntents.orgId, readable),
      keysetAfter(cursor, at, 'approval', actionIntents.id),
    ))
    .orderBy(desc(at), desc(actionIntents.id))
    .limit(take);
  const attemptOf = (r: (typeof rows)[number]): WispAttemptCopyRow => ({
    status: r.status,
    errorCode: r.errorCode ?? null,
    decidedVia: r.decidedVia ?? null,
    triggerKind: r.triggerKind ?? null,
    wispUnattendedReason: r.wispUnattendedReason ?? null,
    wispDispatch: r.wispDispatch ?? null,
    wispCommandId: r.wispCommandId ?? null,
    wispVerification: r.wispVerification ?? null,
  });
  // Session A's reason-in-words, loaded only when a withdrawn attempt needs it
  // (its module pulls in the delivery graph).
  const needsReason = rows.some((r) => {
    const a = attemptOf(r);
    return isPolicyAuthorizedWispAttempt(a) && wispAttemptOutcome(a) === 'withdrawn';
  });
  const reasonInWords = needsReason ? (await import('./unattendedDelivery')).wispWithdrawalReasonInWords : null;
  return rows.map((r) => {
    const a = attemptOf(r);
    const names = wispRestartNames({ serviceName: r.serviceName }, { displayName: r.deviceDisplayName, hostname: r.deviceHostname });
    const isRestart = a.triggerKind === 'wisp_assessment' && r.wispOpKey === WISP_RESTART_OP_KEY;
    const target = truncate(isRestart ? wispRestartLabel(names) : r.targetSummary, 120);
    const policy = isPolicyAuthorizedWispAttempt(a);
    return row('approval', r.id, r.createdAt, {
      orgId: r.orgId,
      title: policy
        ? `Handled by Wisp: ${target}`
        : r.status === 'cancelled' && isNoEligibleApproverCode(r.errorCode ?? null)
          ? `Not sent: ${target}`
          : approvalTitle(deriveConcernProposalState({ status: r.status, errorCode: r.errorCode ?? null }), target),
      // `reasonInWords` is loaded whenever a withdrawn attempt is on the page; the fallback is never read.
      detail: policy
        ? wispAttemptSentence(a, names, reasonInWords ?? (() => 'a check before sending did not pass'))
        : approvalDetail(r.status, r.errorCode ?? null, a.decidedVia),
      href: approvalHref(r, threadId),
      costCents: null,
    });
  });
}

async function memoryRows({ ceiling, readable, cursor, take }: SourceArgs): Promise<Row[]> {
  // Content may be private: only the block type, status and the readable subject leave (the subject
  // key, or a standing instruction's own text; the rest of `content` stays server-side).
  const owners: SQL[] = [
    and(eq(aiMemoryBlocks.ownerKind, 'user'), eq(aiMemoryBlocks.ownerUserId, ceiling.grantorUserId))!,
    eq(aiMemoryBlocks.ownerKind, 'partner'),
  ];
  if (readable.length > 0) owners.push(and(eq(aiMemoryBlocks.ownerKind, 'org'), inArray(aiMemoryBlocks.ownerOrgId, readable))!);
  const at = ms(aiMemoryBlocks.createdAt);
  const rows = await db
    .select({
      id: aiMemoryBlocks.id, ownerKind: aiMemoryBlocks.ownerKind, ownerOrgId: aiMemoryBlocks.ownerOrgId, blockType: aiMemoryBlocks.blockType,
      subjectKey: aiMemoryBlocks.subjectKey, content: aiMemoryBlocks.content, status: aiMemoryBlocks.status,
      createdAt: aiMemoryBlocks.createdAt,
    })
    .from(aiMemoryBlocks)
    .where(and(
      eq(aiMemoryBlocks.tenantPartnerId, ceiling.partnerId),
      eq(aiMemoryBlocks.authoredByGrantId, ceiling.grantId),
      or(...owners),
      keysetAfter(cursor, at, 'memory', aiMemoryBlocks.id),
    ))
    .orderBy(desc(at), desc(aiMemoryBlocks.id))
    .limit(take);
  return rows.map((r) => {
    // #11612: a standing instruction's key is an internal clause id; its own text is the readable subject.
    const subject = memoryBlockSubjectText(r);
    const label = `Remembered ${humanize(r.blockType)}`;
    return row('memory', r.id, r.createdAt, {
      orgId: r.ownerKind === 'org' ? r.ownerOrgId : null,
      title: subject === null ? label : `${label}: ${truncate(subject, 100)}`,
      detail: humanize(r.status),
      href: null,
      costCents: null,
    });
  });
}

async function notificationRows({ ceiling, readable, cursor, take }: SourceArgs): Promise<Row[]> {
  const isBrief = sql<boolean>`((${userNotifications.metadata} -> 'brief') IS NOT NULL)`;
  const kind = sql`(CASE WHEN ${isBrief} THEN 'brief' ELSE 'nudge' END)`;
  const at = ms(userNotifications.createdAt);
  const rows = await db
    .select({
      id: userNotifications.id, orgId: userNotifications.orgId, title: userNotifications.title, message: userNotifications.message,
      link: userNotifications.link, isBrief, createdAt: userNotifications.createdAt,
    })
    .from(userNotifications)
    .where(and(
      eq(userNotifications.userId, ceiling.grantorUserId),
      sql`${userNotifications.metadata} ->> 'grantId' = ${ceiling.grantId}`,
      readable.length > 0 ? or(isNull(userNotifications.orgId), inArray(userNotifications.orgId, readable)) : isNull(userNotifications.orgId),
      keysetAfter(cursor, at, kind, userNotifications.id, true),
    ))
    .orderBy(desc(at), sql`${kind} COLLATE "C" DESC`, desc(userNotifications.id))
    .limit(take);
  return rows.map((r) => row(r.isBrief === true ? 'brief' : 'nudge', r.id, r.createdAt, {
    orgId: r.orgId,
    title: truncate(r.title, 200),
    detail: optionalText(r.message, 200),
    href: relativeHref(r.link),
    costCents: null,
  }));
}

const SOURCES = [runRows, concernRows, approvalRows, memoryRows, notificationRows] as const;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

/**
 * The grant's timeline, newest first. `threadId` (the route's `:id`) lets
 * concern items deep-link into the thread; without it their href is null.
 * Throws InvalidActivityCursorError on a malformed cursor (route → 400).
 */
export async function listActivity(
  ceiling: GrantCeiling,
  opts: { cursor?: string; limit?: number; threadId?: string } = {},
): Promise<{ items: ActivityItem[]; nextCursor: string | null }> {
  const cursor = opts.cursor ? decodeActivityCursor(opts.cursor) : null;
  const limit = clampLimit(opts.limit);
  const args: SourceArgs = { ceiling, readable: readableOrgIds(ceiling), cursor, take: limit + 1, threadId: opts.threadId ?? null };

  // Sequential: one system transaction holds one connection.
  const fetched = await inSystemContext(async () => {
    const all: Row[] = [];
    for (const source of SOURCES) all.push(...await source(args));
    return all;
  });

  // Keyset belt: drop anything not strictly after the cursor, whatever SQL returned.
  const cursorKey: Keyed | null = cursor ? { ms: cursor.at.getTime(), kind: cursor.kind, id: cursor.id } : null;
  const ordered = fetched
    .filter((r) => cursorKey === null || compareKeys(cursorKey, r.key) < 0)
    .sort((a, b) => compareKeys(a.key, b.key));
  const page = ordered.slice(0, limit);
  const last = page[page.length - 1];
  // Pagination is computed on the pre-belt page so a dropped item can never stall it.
  const nextCursor = ordered.length > limit && last ? encodeActivityCursor(last.item) : null;
  return { items: page.filter((r) => passesCeiling(ceiling, r.item)).map((r) => r.item), nextCursor };
}

/**
 * The oldest queued/running assessment or (#11084) specialist run under the
 * grant, for "Wisp is checking Greenwood…"; null when idle.
 */
export async function currentActivity(grantId: string): Promise<CurrentActivity> {
  const [run] = await inSystemContext(() => db
    .select({ orgId: aiAgentRuns.orgId, orgName: organizations.name, startedAt: aiAgentRuns.startedAt, queuedAt: aiAgentRuns.queuedAt })
    .from(aiAgentRuns)
    .innerJoin(organizations, eq(organizations.id, aiAgentRuns.orgId))
    .where(and(
      eq(aiAgentRuns.grantId, grantId),
      or(
        eq(aiAgentRuns.profile, ASSESSMENT_PROFILE),
        sql`${aiAgentRuns.triggerRef} ->> 'source' = ${SPECIALIST_SOURCE}`,
      ),
      inArray(aiAgentRuns.status, ['queued', 'running']),
    ))
    .orderBy(asc(aiAgentRuns.queuedAt), asc(aiAgentRuns.id))
    .limit(1));
  if (!run) return null;
  return { orgId: run.orgId, orgName: run.orgName, startedAt: (run.startedAt ?? run.queuedAt).toISOString() };
}
