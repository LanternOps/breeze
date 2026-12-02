/**
 * Wisp autonomy ladder W03b (#12956; plan D8, B14, B15; wave map C11 term 11)
 * — whether an unattended restart may retry an effect Wisp has acted on
 * before on this device, in this org.
 *
 * **The newest attempt.** Among the org's Wisp attempts of the same effect on
 * the device, the current proposal excluded, the newest that MAY HAVE BEEN
 * SENT: its disposition is not `not_dispatched`, and it was claimed
 * (`execution_started_at`), ran (`executed_at`) or carries a sent/unconfirmed
 * disposition. A later attempt that was definitely not sent therefore never
 * hides an earlier unresolved one. Newest by
 * `COALESCE(execution_started_at, status_changed_at, created_at) DESC, id DESC`.
 * Keyed rows match on `wisp_effect_key`; rows written before keys existed
 * (legacy) are keyed here from their stored arguments with the same
 * `wispEffectIdentity` under the device's rule, at most
 * {@link WISP_HISTORY_LEGACY_SCAN_LIMIT} of them (a fault past that bound,
 * never an answer from a partial scan).
 *
 * It is judged (D8):
 *  - live (not `completed` / `failed`), or no verdict → `history:pending`;
 *  - not credited by W03a's per-attempt judgment → `history:unresolved`:
 *    credited = verdict `held` AND a watch of the attempt with a recorded proof
 *    (`wisp_proof_command_id`) whose re-read hold window keeps the credit
 *    (`holdWindowKeepsCredit(readWispHoldWindow(loadWispWatchTarget(watch)))`,
 *    the twin of `readWispLane`'s `judged` rule — the device still in the org,
 *    no stopped or auto-restart row in `(recovery, due]`, no offset change);
 *  - credited, verdict less than 24 h old by `clock_timestamp()` →
 *    `history:too_recent` (the verdict time, never the status time).
 *
 * **After a change of owner** (B15): when the device's `ownership_epoch` is
 * above 1, there must ALSO be a credited attempt of the effect in this org
 * that a PERSON approved (`decided_by_user_id` set, `decided_via` not
 * `policy`) whose proof was taken in the current epoch
 * (`wisp_proof_ownership_epoch`), else `history:ownership_changed`. A device
 * no longer in the org reads as `history:ownership_changed`.
 *
 * More than one statement (recorded deviation from D8's "one statement"): the
 * hold-window judgment reuses W03a's per-attempt twin rather than a third copy
 * of `readWispLane`'s SQL, which stays unchanged. Every read is on the
 * caller's transaction (ambient `db`; the eligibility function holds a system
 * context), so all of them see one transaction's view of committed rows.
 * Throws on a read fault.
 */
import { sql } from 'drizzle-orm';
import { db } from '../../db';
import { holdWindowKeepsCredit } from './wispCredit';
import { wispEffectIdentity, type WispNameRule } from './effectIdentity';
import { loadWispWatchTarget, readWispHoldWindow } from './serviceVerification';

export type WispEffectHistoryRefusal =
  | 'history:pending'
  | 'history:unresolved'
  | 'history:too_recent'
  | 'history:ownership_changed';

export type WispEffectHistory = { ok: true } | { ok: false; reason: WispEffectHistoryRefusal };

/** At most this many legacy (unkeyed) candidate rows are keyed per read. */
export const WISP_HISTORY_LEGACY_SCAN_LIMIT = 1_000;
/** At most this many person-approved held attempts are judged for the ownership rule. */
export const WISP_HISTORY_OWNERSHIP_SCAN_LIMIT = 50;
/** A credited verdict younger than this does not admit a retry. */
export const WISP_HISTORY_MIN_VERDICT_AGE_HOURS = 24;

const SERVICE_TOOL = 'manage_services';

async function rowsOf<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

/** Rows that may have been sent (alias `a` = action_intents). */
const MAY_HAVE_BEEN_SENT = sql`(
  a.wisp_dispatch IS DISTINCT FROM 'not_dispatched'
  AND (a.execution_started_at IS NOT NULL
       OR a.executed_at IS NOT NULL
       OR a.wisp_dispatch IN ('dispatched', 'indeterminate'))
)`;

/** Whether one held attempt is credited: some proven watch of it keeps its hold window. */
async function attemptCredited(orgId: string, intentId: string, proofEpoch: number | null): Promise<boolean> {
  const watches = await rowsOf<{ id: string }>(sql`
    SELECT w.id
      FROM ai_agent_fix_watches w
     WHERE w.intent_id = ${intentId}
       AND w.org_id = ${orgId}
       AND w.wisp_proof_command_id IS NOT NULL
       ${proofEpoch === null ? sql`` : sql`AND w.wisp_proof_ownership_epoch = ${proofEpoch}`}
     ORDER BY w.created_at DESC, w.id DESC
     LIMIT 5`);
  for (const watch of watches) {
    const target = await loadWispWatchTarget({ id: watch.id, orgId, intentId });
    if (target && holdWindowKeepsCredit(await readWispHoldWindow(target))) return true;
  }
  return false;
}

/** Legacy candidates (no effect key) whose stored arguments key to `effectKey`. */
async function legacyMatches(input: { orgId: string; deviceId: string; effectKey: string; rule: WispNameRule; excludeIntentId: string }): Promise<string[]> {
  const rows = await rowsOf<{ id: string; action_name: string; args: unknown }>(sql`
    SELECT a.id, a.action_name, a.arguments AS args
      FROM action_intents a
     WHERE a.org_id = ${input.orgId}
       AND a.scope_device_id = ${input.deviceId}
       AND a.trigger_kind = 'wisp_assessment'
       AND a.wisp_effect_key IS NULL
       AND a.action_name = ${SERVICE_TOOL}
       AND a.id <> ${input.excludeIntentId}
       AND ${MAY_HAVE_BEEN_SENT}
     LIMIT ${WISP_HISTORY_LEGACY_SCAN_LIMIT + 1}`);
  if (rows.length > WISP_HISTORY_LEGACY_SCAN_LIMIT) {
    throw new Error(`readWispEffectHistory: more than ${WISP_HISTORY_LEGACY_SCAN_LIMIT} legacy attempts on one device; refusing to judge a partial scan`);
  }
  const out: string[] = [];
  for (const row of rows) {
    const args = row.args !== null && typeof row.args === 'object' && !Array.isArray(row.args) ? (row.args as Record<string, unknown>) : {};
    const keyed = wispEffectIdentity(row.action_name, args, input.rule);
    if (keyed.ok && keyed.effectKey === input.effectKey) out.push(row.id);
  }
  return out;
}

export async function readWispEffectHistory(input: {
  orgId: string;
  deviceId: string;
  effectKey: string;
  /** The device's name rule (`wispServiceNameRule(os_type)`), for keying legacy rows. */
  rule: WispNameRule;
  /** The proposal being judged. */
  excludeIntentId: string;
}): Promise<WispEffectHistory> {
  const legacyIds = await legacyMatches(input);

  const [newest] = await rowsOf<{
    id: string;
    status: string;
    verification: string | null;
    too_recent: boolean | null;
  }>(sql`
    SELECT a.id, a.status, a.wisp_verification AS verification,
           (a.wisp_verified_at > clock_timestamp() - make_interval(hours => ${WISP_HISTORY_MIN_VERDICT_AGE_HOURS}::int)) AS too_recent
      FROM action_intents a
     WHERE a.org_id = ${input.orgId}
       AND a.scope_device_id = ${input.deviceId}
       AND a.trigger_kind = 'wisp_assessment'
       AND a.id <> ${input.excludeIntentId}
       AND (a.wisp_effect_key = ${input.effectKey}
            ${legacyIds.length > 0 ? sql`OR a.id IN (${sql.join(legacyIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``})
       AND ${MAY_HAVE_BEEN_SENT}
     ORDER BY COALESCE(a.execution_started_at, a.status_changed_at, a.created_at) DESC, a.id DESC
     LIMIT 1`);

  if (newest) {
    if ((newest.status !== 'completed' && newest.status !== 'failed') || newest.verification === null) {
      return { ok: false, reason: 'history:pending' };
    }
    if (newest.verification !== 'held' || !(await attemptCredited(input.orgId, newest.id, null))) {
      return { ok: false, reason: 'history:unresolved' };
    }
    if (newest.too_recent !== false) return { ok: false, reason: 'history:too_recent' };
  }

  const [device] = await rowsOf<{ ownership_epoch: number }>(sql`
    SELECT d.ownership_epoch FROM devices d WHERE d.id = ${input.deviceId} AND d.org_id = ${input.orgId}`);
  if (!device) return { ok: false, reason: 'history:ownership_changed' };
  const epoch = Number(device.ownership_epoch);
  if (epoch > 1) {
    const proven = await rowsOf<{ id: string }>(sql`
      SELECT a.id
        FROM action_intents a
       WHERE a.org_id = ${input.orgId}
         AND a.scope_device_id = ${input.deviceId}
         AND a.trigger_kind = 'wisp_assessment'
         AND a.wisp_effect_key = ${input.effectKey}
         AND a.id <> ${input.excludeIntentId}
         AND a.status = 'completed'
         AND a.wisp_verification = 'held'
         AND a.decided_by_user_id IS NOT NULL
         AND a.decided_via IS DISTINCT FROM 'policy'
         AND EXISTS (
           SELECT 1 FROM ai_agent_fix_watches w
            WHERE w.intent_id = a.id AND w.org_id = a.org_id
              AND w.wisp_proof_command_id IS NOT NULL
              AND w.wisp_proof_ownership_epoch = ${epoch})
       ORDER BY a.wisp_verified_at DESC, a.id DESC
       LIMIT ${WISP_HISTORY_OWNERSHIP_SCAN_LIMIT}`);
    let reopened = false;
    for (const row of proven) {
      if (await attemptCredited(input.orgId, row.id, epoch)) {
        reopened = true;
        break;
      }
    }
    if (!reopened) return { ok: false, reason: 'history:ownership_changed' };
  }
  return { ok: true };
}
