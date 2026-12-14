/**
 * Wisp W02 (#12956, R7; plan D5; wave map C7 "Guard") — one live proposal per
 * effect.
 *
 * Both Wisp writers — `createActionIntent` with `wispAssessment`, and
 * `recordRefusedProposal` when the C5 target resolved to a device — run this
 * INSIDE their creation transaction, on the ambient `db` (the transaction the
 * writer already holds; never a new pool connection):
 *
 *  1. identity: the device's `os_type` (same org) gives the service-name rule
 *     (`wispServiceNameRule`; no device row → exact), and `wispEffectIdentity`
 *     keys the call's FULL arguments (`resolveWispProposalIdentity`);
 *  2. `pg_advisory_xact_lock(hashtextextended(wispEffectLockKey(...), 0))`;
 *  3. the writer's own (org, run, idempotency key) Wisp row first — a replay
 *     returns it;
 *  4. then a holder: a same-org, same-device Wisp row of the same effect that
 *     still holds (`holdsPredicate`). A hit stores nothing; the writer returns
 *     the holder as `effectGuardedBy`.
 *
 * Every time boundary is the database's `now()` against row timestamps; no JS
 * clock decides whether a row holds.
 *
 * A fault is not a refusal: any query here that throws propagates, the
 * writer's transaction rolls back, and nothing is stored.
 */
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import type { ActionIntentStatus } from '../../db/schema/actionIntents';
import { devices } from '../../db/schema/devices';
import {
  wispEffectIdentity,
  wispEffectLockKey,
  wispServiceNameRule,
  type WispNameRule,
} from '../wisp/effectIdentity';

/**
 * The row a guarded proposal points at instead of storing its own (wave map
 * C7 `effectGuardedBy`). Its status is read under the effect lock, in the
 * guarding transaction.
 */
export interface WispEffectHolder {
  intentId: string;
  status: ActionIntentStatus;
}

export type WispProposalIdentity =
  | { ok: true; opKey: string; effectKey: string; rule: WispNameRule }
  | { ok: false; reason: 'op_key_too_long' };

/**
 * Keyless rows (written before this wave) are keyed in JS from their stored
 * arguments. The read is bounded: at most this many rows that already satisfy
 * the hold predicate, newest first. Holding rows of one device are few (live
 * proposals plus attempts of the last ~25 hours); a device with more holding
 * keyless rows than this has a bigger problem than one extra card, and the
 * keyless population only shrinks (every new row is keyed).
 */
export const WISP_LEGACY_HOLDER_SCAN_LIMIT = 200;

/**
 * The service-name rule for the device the proposal targets, read in the
 * ambient transaction. The device must be in the proposal's org; no such row
 * (or no device at all) → the exact rule, which never merges two names.
 */
export async function readWispNameRule(orgId: string, deviceId: string | null): Promise<WispNameRule> {
  if (!deviceId) return wispServiceNameRule(null);
  const [row] = await db
    .select({ osType: devices.osType })
    .from(devices)
    .where(and(eq(devices.id, deviceId), eq(devices.orgId, orgId)))
    .limit(1);
  return wispServiceNameRule(row?.osType ?? null);
}

/** Step 1: the rule from the device, then the op and effect keys from the FULL arguments. */
export async function resolveWispProposalIdentity(input: {
  orgId: string;
  deviceId: string | null;
  toolName: string;
  fullArgs: Record<string, unknown>;
}): Promise<WispProposalIdentity> {
  const rule = await readWispNameRule(input.orgId, input.deviceId);
  const identity = wispEffectIdentity(input.toolName, input.fullArgs, rule);
  return identity.ok ? { ...identity, rule } : identity;
}

/**
 * Whether the row aliased `ai` holds its effect against a new proposal
 * (plan D5, wave map C7). A candidate holds while it is:
 *  (a) live: pending_approval, approved, executing;
 *  (b) possibly dispatched — `wisp_dispatch` dispatched or indeterminate, or
 *      no disposition on a terminal row that was claimed
 *      (`execution_started_at`) or reaped `execution_lost` (reads as
 *      indeterminate, failing closed) — AND without a verdict, AND either
 *        - it has a fix watch and now() is before the watch's LATEST POSSIBLE
 *          deadline, `created_at + RECOVERY_TIMEOUT_HOURS + FIX_HOLD_MINUTES`
 *          (R7: phase one may run late and record a recovery at the last
 *          moment of its window, then hold for FIX_HOLD_MINUTES; `due_at` is
 *          NULL until that recovery and must not be used), or
 *        - it has no watch and now() is within 24 hours of its last status
 *          change;
 *  (c) only for a new Record-only proposal: a Record-only row of the effect
 *      whose status changed within the last 24 hours.
 * A row known to have ended without dispatch (`not_dispatched`, or rejected /
 * expired / cancelled / refused, none of which was claimed) never holds; a
 * row with a verdict stops holding.
 *
 * `ai_agent_fix_watches.intent_id` is unique (`ai_agent_fix_watches_intent_uq`),
 * so the join adds at most one row.
 */
function holdsPredicate(
  newIsRecordOnly: boolean,
  watchWindow: { recoveryTimeoutHours: number; fixHoldMinutes: number },
): SQL {
  const latestWatchDeadline = sql`w.created_at + make_interval(hours => ${watchWindow.recoveryTimeoutHours}::int, mins => ${watchWindow.fixHoldMinutes}::int)`;
  return sql`(
    ai.status IN ('pending_approval', 'approved', 'executing')
    OR (
      ai.status IN ('completed', 'failed', 'rejected', 'expired', 'cancelled')
      AND ai.wisp_verification IS NULL
      AND (
        ai.wisp_dispatch IN ('dispatched', 'indeterminate')
        OR (ai.wisp_dispatch IS NULL
            AND (ai.execution_started_at IS NOT NULL OR ai.error_code = 'execution_lost'))
      )
      AND CASE
            WHEN w.id IS NOT NULL THEN now() < ${latestWatchDeadline}
            ELSE now() < ai.status_changed_at + interval '24 hours'
          END
    )
    OR (
      ${newIsRecordOnly}::boolean
      AND ai.status = 'cancelled'
      AND ai.error_code = 'wisp_record_only'
      AND ai.status_changed_at > now() - interval '24 hours'
    )
  )`;
}

/** Step 4: the newest same-effect Wisp row on the device that still holds, or null. */
export async function findWispEffectHolder(input: {
  orgId: string;
  deviceId: string;
  effectKey: string;
  rule: WispNameRule;
  newIsRecordOnly: boolean;
}): Promise<WispEffectHolder | null> {
  // The watch's windows are fixWatch.ts's own constants. Imported at call
  // time: fixWatch.ts pulls the alert, notification and evidence graph, and
  // every module that imports intentService.ts (this file's importer) would
  // otherwise load it, and every unit suite mocking that graph would break.
  const { RECOVERY_TIMEOUT_HOURS, FIX_HOLD_MINUTES } = await import('../aiAgents/fixWatch');
  const holds = holdsPredicate(input.newIsRecordOnly, {
    recoveryTimeoutHours: RECOVERY_TIMEOUT_HOURS,
    fixHoldMinutes: FIX_HOLD_MINUTES,
  });

  // Keyed rows: action_intents_wisp_effect_idx (org_id, scope_device_id, wisp_effect_key).
  const keyed = (await db.execute(sql`
    SELECT ai.id, ai.status
      FROM action_intents ai
      LEFT JOIN ai_agent_fix_watches w ON w.intent_id = ai.id AND w.org_id = ai.org_id
     WHERE ai.org_id = ${input.orgId}
       AND ai.scope_device_id = ${input.deviceId}
       AND ai.wisp_effect_key = ${input.effectKey}
       AND ai.trigger_kind = 'wisp_assessment'
       AND ${holds}
     ORDER BY ai.created_at DESC, ai.id DESC
     LIMIT 1
  `)) as unknown as Array<{ id: string; status: ActionIntentStatus }>;
  if (keyed[0]) return { intentId: keyed[0].id, status: keyed[0].status };

  // Keyless rows (written before this wave): keyed here from their stored
  // arguments with the same function and the same device rule. A refused row
  // stores `{ action }` only, so its computed key is never a full proposal's.
  const legacy = (await db.execute(sql`
    SELECT ai.id, ai.status, ai.action_name, ai.arguments
      FROM action_intents ai
      LEFT JOIN ai_agent_fix_watches w ON w.intent_id = ai.id AND w.org_id = ai.org_id
     WHERE ai.org_id = ${input.orgId}
       AND ai.scope_device_id = ${input.deviceId}
       AND ai.wisp_effect_key IS NULL
       AND ai.trigger_kind = 'wisp_assessment'
       AND ${holds}
     ORDER BY ai.created_at DESC, ai.id DESC
     LIMIT ${WISP_LEGACY_HOLDER_SCAN_LIMIT}
  `)) as unknown as Array<{ id: string; status: ActionIntentStatus; action_name: string; arguments: unknown }>;
  for (const row of legacy) {
    const args = row.arguments !== null && typeof row.arguments === 'object' && !Array.isArray(row.arguments)
      ? (row.arguments as Record<string, unknown>)
      : {};
    const identity = wispEffectIdentity(row.action_name, args, input.rule);
    if (identity.ok && identity.effectKey === input.effectKey) return { intentId: row.id, status: row.status };
  }
  return null;
}

export type WispEffectGuardOutcome<Own> =
  | { kind: 'own'; own: Own }
  | { kind: 'guarded'; holder: WispEffectHolder }
  | { kind: 'free' };

/**
 * Steps 2–4 in order: lock the effect, return the writer's own row first,
 * then a holder. `readOwn` is the writer's own (org, run, idempotency key)
 * Wisp read; it runs under the lock so a concurrent writer of the same effect
 * cannot slip a row in between it and the holder read. Must run inside the
 * writer's creation transaction (the lock is transaction-scoped).
 */
export async function runWispEffectGuard<Own>(input: {
  orgId: string;
  deviceId: string;
  effectKey: string;
  rule: WispNameRule;
  newIsRecordOnly: boolean;
  readOwn: () => Promise<Own | undefined>;
}): Promise<WispEffectGuardOutcome<Own>> {
  const lockKey = wispEffectLockKey(input.orgId, input.deviceId, input.effectKey);
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

  const own = await input.readOwn();
  if (own !== undefined) return { kind: 'own', own };

  const holder = await findWispEffectHolder(input);
  return holder ? { kind: 'guarded', holder } : { kind: 'free' };
}
