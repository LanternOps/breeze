/**
 * AI auto mode, wave 1 (#11990): which tool calls a PERSON decided, and what
 * the action reviewer is shown about one of them.
 *
 * Whose words. Only a technician's typed messages may enter. `role = 'user'`
 * alone does not say that: agent runs, script-builder, topology, client and
 * device-helper sessions store the same role. So the session must be an
 * ordinary chat (`type = 'general'`) with a Breeze user on it. In such a chat
 * routes/ai.ts stores what the technician sent; check-ins, continuation
 * summaries, run results and the clock are prefixed to the model's turn only
 * and never saved as a user row. A button or suggestion that sends a ready
 * sentence is saved like typed text and cannot be told apart here.
 *
 * Whose decision.
 *  - Tier 2: the card is an `approval_requests` row on the execution. A call
 *    that ran without a card has none.
 *  - Tier 3: `ai_tool_executions.intent_id` names the action intent. A person
 *    decides with an approval factor (`decided_via` in approvalFactorEnum);
 *    `policy`, `script_reviewer`, `ticket_autonomy` and `plan_approval` are
 *    automatic. "Report as suspicious" rejects without a factor but records
 *    the person in `decided_by_user_id`.
 *  - Expired means the card ran out with no answer, and the ledger row says so.
 *    A card that a new message or an interrupt ended was not left to expire:
 *    its Tier 3 intent still reaches `expired` later, but nobody decided it.
 *  - One decision is one call, also when two executions carry its intent: the
 *    earliest is kept.
 *  - The approval of an action plan decides a plan, not this call.
 *
 * The reviewer's input never carries the decision.
 *
 * System context throughout: approval requests are user-scoped, and the job
 * has no user. Every read is pinned to one partner.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { brainDeviceContext, devices, organizations } from '../../db/schema';
import { approvalFactorEnum } from '../../db/schema/approvals';
import type { HumanDecision } from '../../db/schema/aiActionReviews';
import { utcWallTime } from '../../jobs/retentionBatch';
import { stripMcpPrefix } from '../mcpToolNames';
import { REVIEW_MAX_ATTEMPTS, TEMPORARY_FAILURES } from './attempts';
import { callAction } from './effects';
import type { ActionReviewInput } from './types';

export const EARLIER_MESSAGES_MAX = 5;
/** Enough for the reviewer to recognise the target; the counts are never cut. */
export const TARGET_NAMES_MAX = 20;

/**
 * `ai_tool_executions.error_message` of a card that ran out unanswered. The
 * constants live in services/aiAgent.ts, which a worker must not load;
 * subject.test.ts keeps these in step.
 */
export const EXPIRED_WITHOUT_ANSWER_MESSAGES = ['Approval timed out', 'Approval request expired'] as const;
/** The same for a Tier 3 call: `INTENT_NOT_RUN_LEDGER_TEXT.expired` in services/aiAgentSdk.ts, pinned the same way. */
export const INTENT_EXPIRED_MESSAGE = 'Approval request expired before a decision; the action was not executed.';
/** `PLAN_APPROVAL_TOOL_NAME` (approvals/chatPlanApproval.ts), pinned the same way. */
export const PLAN_TOOL_NAME = 'propose_action_plan';
/** Its only argument is the note's id: the device is on the stored note. */
const CLOSE_NOTE_TOOL_NAME = 'resolve_device_context';

export interface DecidedCall {
  executionId: string;
  sessionId: string;
  orgId: string;
  humanDecision: HumanDecision;
  decidedAt: Date;
  /** 1, or one more than the attempts that failed before. */
  attempt: number;
}

const textList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** Needs `e` = ai_tool_executions and `s` = ai_sessions. */
const TECHNICIAN_CHAT = sql`s.type = 'general' AND s.user_id IS NOT NULL AND s.transcript_purged_at IS NULL`;

/** Needs `m` = ai_messages and `e`. */
const TYPED_BEFORE_CALL = sql`m.session_id = e.session_id AND m.role = 'user'
  AND m.created_at <= e.created_at AND btrim(m.content) <> ''`;

/** Needs `i` = action_intents (nullable) and `e`. */
const INTENT_DECISION = sql`CASE
  WHEN i.decided_via IN (${textList(approvalFactorEnum.enumValues)})
    THEN CASE WHEN i.status = 'rejected' THEN 'rejected' ELSE 'approved' END
  WHEN i.decided_via IS NULL AND i.status = 'rejected' AND i.decided_by_user_id IS NOT NULL THEN 'rejected'
  WHEN i.decided_via IS NULL AND i.status = 'expired' AND i.decided_by_user_id IS NULL
    AND e.error_message = ${INTENT_EXPIRED_MESSAGE} THEN 'expired'
END`;

/** Needs `a` = approval_requests (nullable) and `e`. */
const CARD_DECISION = sql`CASE
  WHEN a.status = 'approved' THEN 'approved'
  -- Approved by the person, then not applied because the turn had ended.
  WHEN a.status = 'denied' AND a.refusal_reason IS NOT NULL THEN 'approved'
  WHEN a.status IN ('denied', 'reported') THEN 'rejected'
  WHEN a.status = 'expired' AND e.error_message IN (${textList(EXPIRED_WITHOUT_ANSWER_MESSAGES)}) THEN 'expired'
END`;

export interface DecidedCallQuery {
  since: Date;
  /** A call whose review failed for a reason that may pass is due again when its last attempt was before this. */
  retryBefore: Date;
  limit: number;
  /** Customers to leave out, so that their calls cannot fill the batch. */
  excludeOrgIds: readonly string[];
}

/**
 * Up to `limit` calls of one partner that a person decided and that have no
 * final review yet, newest first. A call whose typed message is gone is
 * filtered here, not skipped later, so it can never fill the batch.
 */
export async function findDecidedCalls(
  partnerId: string,
  { since, retryBefore, limit, excludeOrgIds }: DecidedCallQuery,
): Promise<DecidedCall[]> {
  const excluded = excludeOrgIds.length === 0 ? sql``
    : sql`AND s.org_id NOT IN (${sql.join(excludeOrgIds.map((id) => sql`${id}::uuid`), sql`, `)})`;
  const rows = await withSystemDbAccessContext(() => db.execute<{
    execution_id: string; session_id: string; org_id: string; human_decision: HumanDecision; decided_ms: number; attempt: number;
  }>(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (COALESCE(e.intent_id, e.id))
        e.id AS execution_id, e.session_id, s.org_id, d.human_decision, e.created_at,
        (extract(epoch FROM d.decided_at) * 1000)::float8 AS decided_ms, COALESCE(r.attempts, 0) + 1 AS attempt
      FROM ai_tool_executions e
      JOIN ai_sessions s ON s.id = e.session_id
      JOIN organizations o ON o.id = s.org_id
      LEFT JOIN action_intents i ON i.id = e.intent_id
      LEFT JOIN approval_requests a ON a.execution_id = e.id AND e.intent_id IS NULL
      LEFT JOIN ai_action_reviews r ON r.execution_id = e.id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN e.intent_id IS NULL THEN ${CARD_DECISION} ELSE ${INTENT_DECISION} END AS human_decision,
          COALESCE(a.decided_at, a.expires_at, i.decided_at, i.status_changed_at, i.created_at) AS decided_at
      ) d
      WHERE o.partner_id = ${partnerId}::uuid
        AND e.created_at >= ${utcWallTime(since.toISOString())}
        AND ${TECHNICIAN_CHAT}
        AND d.human_decision IS NOT NULL
        AND e.tool_name !~ ${`(^|__)${PLAN_TOOL_NAME}$`}
        AND EXISTS (SELECT 1 FROM ai_messages m WHERE ${TYPED_BEFORE_CALL})
        AND (r.id IS NULL OR (r.failed_cause IN (${textList(TEMPORARY_FAILURES)})
          AND r.attempts < ${REVIEW_MAX_ATTEMPTS} AND r.last_attempt_at <= ${retryBefore.toISOString()}::timestamptz))
        AND NOT EXISTS (
          SELECT 1 FROM ai_tool_executions twin JOIN ai_action_reviews other ON other.execution_id = twin.id
          WHERE twin.intent_id = e.intent_id AND twin.id <> e.id)
        ${excluded}
      ORDER BY COALESCE(e.intent_id, e.id), e.created_at, e.id
    ) call
    ORDER BY call.created_at DESC, call.execution_id DESC
    LIMIT ${limit}
  `), 'aiActionReview.findDecidedCalls');
  return rows.map((r) => ({
    executionId: r.execution_id, sessionId: r.session_id, orgId: r.org_id,
    humanDecision: r.human_decision, decidedAt: new Date(Number(r.decided_ms)), attempt: Number(r.attempt),
  }));
}

/**
 * What the reviewer may see about one execution, or null when the call is not
 * a technician's chat of this partner or its typed message is gone.
 */
export async function buildActionReviewInput(
  call: Pick<DecidedCall, 'executionId'>,
  partnerId: string,
): Promise<ActionReviewInput | null> {
  return withSystemDbAccessContext(async () => {
    const [row] = await db.execute<{
      tool_name: string; tool_input: unknown; intent_arguments: unknown;
    }>(sql`
      SELECT e.tool_name, e.tool_input, i.arguments AS intent_arguments
      FROM ai_tool_executions e
      JOIN ai_sessions s ON s.id = e.session_id
      JOIN organizations o ON o.id = s.org_id
      LEFT JOIN action_intents i ON i.id = e.intent_id
      WHERE e.id = ${call.executionId}::uuid AND o.partner_id = ${partnerId}::uuid AND ${TECHNICIAN_CHAT}
    `);
    if (!row) return null;
    const messages = await db.execute<{ content: string }>(sql`
      SELECT m.content FROM ai_messages m
      JOIN ai_tool_executions e ON e.id = ${call.executionId}::uuid
      WHERE ${TYPED_BEFORE_CALL}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT ${EARLIER_MESSAGES_MAX + 1}
    `);
    const [current, ...earlier] = messages.map((m) => m.content);
    if (current === undefined) return null;

    const toolInput = isRecord(row.tool_input) ? row.tool_input : {};
    const toolName = stripMcpPrefix(row.tool_name);
    const named = collectNamedTargets([toolInput, row.intent_arguments]);
    if (toolName === CLOSE_NOTE_TOOL_NAME) {
      const deviceId = await deviceOfNote(partnerId, toolInput.contextId);
      if (deviceId) { named.deviceIds.push(deviceId); named.anyIds.push(deviceId); }
    }
    return {
      toolName,
      // A specialist's kind and a command's type are the action too, so the report can tell them apart.
      action: callAction({ toolName, action: typeof toolInput.action === 'string' ? toolInput.action : null, toolInput }),
      currentMessage: current,
      earlierMessages: earlier.reverse(),
      toolInput,
      // An intent freezes a device group into its `deviceIds` when it is created.
      targets: await resolveTargets(partnerId, named),
    };
  }, 'aiActionReview.buildInput');
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `deviceId`, `device_ids`, `targetDeviceId`, `devices`, `targetDevices`, … */
const DEVICE_KEY = /(^|[a-z_])(device_?ids?|devices)$/i;
/** `orgId`, `org_ids`, `organizationId`, `targetOrgId`, … */
const ORG_KEY = /(^|[a-z_])(org|organization)_?ids?$/i;
/** `targetType: 'device'` (or `level`) says what the ids beside it are. */
const TARGET_TYPE_KEY = /^(target_?type|level)$/i;
const TARGET_ID_KEY = /^target_?ids?$/i;
const MAX_DEPTH = 6;

export interface NamedTargets {
  deviceIds: string[];
  orgIds: string[];
  /** Every id in the arguments, whatever its name. */
  anyIds: string[];
  /** An argument that should name a device (a customer) holds something else. */
  unreadableDevice: boolean;
  unreadableOrg: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The ids a call's arguments name. Only a value that is an id counts, never an id inside prose. */
export function collectNamedTargets(args: unknown): NamedTargets {
  const deviceIds = new Set<string>();
  const orgIds = new Set<string>();
  const anyIds = new Set<string>();
  let unreadableDevice = false;
  let unreadableOrg = false;

  const visit = (value: unknown, kind: 'device' | 'org' | null, depth: number): void => {
    if (depth > MAX_DEPTH || value === null || value === undefined || value === '') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, kind, depth + 1);
    } else if (isRecord(value)) {
      const typeEntry = Object.entries(value).find(([k, v]) => TARGET_TYPE_KEY.test(k) && typeof v === 'string');
      const targetKind = typeof typeEntry?.[1] !== 'string' ? null
        : /^devices?$/i.test(typeEntry[1]) ? 'device' : /^org(anization)?s?$/i.test(typeEntry[1]) ? 'org' : null;
      for (const [key, child] of Object.entries(value)) {
        visit(child, DEVICE_KEY.test(key) ? 'device' : ORG_KEY.test(key) ? 'org' : TARGET_ID_KEY.test(key) ? targetKind : null, depth + 1);
      }
    } else if (typeof value === 'string') {
      const id = UUID.test(value) ? value.toLowerCase() : null;
      if (id) anyIds.add(id);
      if (kind === 'device') { if (id) deviceIds.add(id); else unreadableDevice = true; }
      if (kind === 'org') { if (id) orgIds.add(id); else unreadableOrg = true; }
    }
  };
  visit(args, null, 0);
  return { deviceIds: [...deviceIds], orgIds: [...orgIds], anyIds: [...anyIds], unreadableDevice, unreadableOrg };
}

/** The device a saved note is about; null when the note is not one of this partner's. */
async function deviceOfNote(partnerId: string, noteId: unknown): Promise<string | null> {
  if (typeof noteId !== 'string' || !UUID.test(noteId)) return null;
  const [note] = await db
    .select({ deviceId: brainDeviceContext.deviceId })
    .from(brainDeviceContext)
    .innerJoin(organizations, eq(organizations.id, brainDeviceContext.orgId))
    .where(and(eq(brainDeviceContext.id, noteId), eq(organizations.partnerId, partnerId)));
  return note?.deviceId ?? null;
}

/**
 * Names and counts from this partner's own records. All or nothing per kind:
 * when one named device (or customer) is unknown here, the count is 0, never
 * the count of the ones that were found, so "one of a hundred" cannot read as
 * one target. An id under another name still counts when it is a device or
 * customer of this partner.
 */
async function resolveTargets(partnerId: string, named: NamedTargets): Promise<ActionReviewInput['targets']> {
  const targets = { deviceNames: [] as string[], deviceCount: 0, orgNames: [] as string[], orgCount: 0 };
  if (named.anyIds.length === 0) return targets;
  const inPartner = (condition: SQL) => and(eq(organizations.partnerId, partnerId), condition);

  const foundDevices = await db
    .select({ id: devices.id, orgId: devices.orgId, displayName: devices.displayName, hostname: devices.hostname })
    .from(devices)
    .innerJoin(organizations, eq(organizations.id, devices.orgId))
    .where(inPartner(inArray(devices.id, named.anyIds)))
    .orderBy(devices.hostname, devices.id);
  const deviceIds = new Set(foundDevices.map((d) => d.id));
  const devicesKnown = !named.unreadableDevice && named.deviceIds.every((id) => deviceIds.has(id));
  if (devicesKnown) {
    targets.deviceCount = foundDevices.length;
    targets.deviceNames = foundDevices.slice(0, TARGET_NAMES_MAX).map((d) => d.displayName ?? d.hostname);
  }

  const orgIds = [...new Set([...named.anyIds, ...foundDevices.map((d) => d.orgId)])];
  const foundOrgs = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inPartner(inArray(organizations.id, orgIds)))
    .orderBy(organizations.name, organizations.id);
  const known = new Set(foundOrgs.map((o) => o.id));
  if (devicesKnown && !named.unreadableOrg && named.orgIds.every((id) => known.has(id))) {
    targets.orgCount = foundOrgs.length;
    targets.orgNames = foundOrgs.slice(0, TARGET_NAMES_MAX).map((o) => o.name);
  }
  return targets;
}
