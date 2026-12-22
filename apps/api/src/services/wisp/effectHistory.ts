/**
 * Wisp autonomy ladder W03b (#12956; plan D8, B14, B15; wave map C11 term 11)
 * — whether an unattended restart may retry an effect Wisp has acted on
 * before on this device, in this org.
 *
 * **The effect's attempts.** Keyed rows match on `wisp_effect_key`. Rows
 * written before keys existed (legacy) are matched to the effect BEFORE any
 * bound: SQL keeps only the device's legacy service attempts whose stored
 * `serviceName` contains the proposal's canonical name (case folded) — every
 * rule's canonical form is the trimmed name with at most one `.service`
 * removed, possibly lower-cased, so this keeps every row that can be the same
 * service — and each is then keyed exactly with `wispEffectIdentity` under the
 * device's rule. Attempts of other services never count towards the
 * {@link WISP_HISTORY_LEGACY_SCAN_LIMIT} bound (a fault past it, never an
 * answer from a partial scan).
 *
 * **The newest attempt.** Among the org's attempts of the effect on the
 * device, the current proposal excluded, the newest that MAY HAVE BEEN SENT:
 * its disposition is not `not_dispatched`, and it was claimed
 * (`execution_started_at`), ran (`executed_at`) or carries a sent/unconfirmed
 * disposition. A later attempt that was definitely not sent therefore never
 * hides an earlier unresolved one. Newest by
 * `COALESCE(execution_started_at, status_changed_at, created_at) DESC, id DESC`.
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
 * `policy`), claimed in the current epoch (`execution_started_at` at or after
 * that epoch's `started_at` for this device and org) and proven in it
 * (`wisp_proof_ownership_epoch`), else `history:ownership_changed`. Every such
 * candidate is judged, page by page, until one is credited: no candidate is
 * cut off before its credit is judged. A device no longer in the org reads as
 * `history:ownership_changed`.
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
import { wispCanonicalServiceName, wispEffectIdentity, type WispNameRule } from './effectIdentity';
import { loadWispWatchTarget, readWispHoldWindow } from './serviceVerification';

export type WispEffectHistoryRefusal =
  | 'history:pending'
  | 'history:unresolved'
  | 'history:too_recent'
  | 'history:ownership_changed';

export type WispEffectHistory = { ok: true } | { ok: false; reason: WispEffectHistoryRefusal };

/** At most this many legacy (unkeyed) attempts OF THE PROPOSAL'S SERVICE are keyed per read. */
export const WISP_HISTORY_LEGACY_SCAN_LIMIT = 1_000;
/** Person-approved candidates for the ownership rule are judged this many at a time (every page, until one is credited). */
export const WISP_HISTORY_OWNERSHIP_PAGE_SIZE = 50;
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

interface HistoryInput {
  orgId: string;
  deviceId: string;
  effectKey: string;
  /** The proposal's service name as proposed. */
  serviceName: string;
  rule: WispNameRule;
  excludeIntentId: string;
}

const ASCII_UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ASCII_LOWER = 'abcdefghijklmnopqrstuvwxyz';
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Legacy attempts (no effect key) of the proposal's effect: filtered to its service in SQL, keyed exactly here. */
async function legacyMatches(input: HistoryInput): Promise<string[]> {
  // A superset pre-filter for the exact keying below. ASCII is folded exactly
  // (translate, never locale lower()); a stored name with any non-ASCII
  // character always passes, because JS and PostgreSQL case folding differ
  // outside ASCII (e.g. a final sigma) and the exact comparison is the JS one.
  const needle = asciiLower(wispCanonicalServiceName(input.serviceName, input.rule));
  const rows = await rowsOf<{ id: string; action_name: string; args: unknown }>(sql`
    SELECT a.id, a.action_name, a.arguments AS args
      FROM action_intents a
     WHERE a.org_id = ${input.orgId}
       AND a.scope_device_id = ${input.deviceId}
       AND a.trigger_kind = 'wisp_assessment'
       AND a.wisp_effect_key IS NULL
       AND a.action_name = ${SERVICE_TOOL}
       AND a.id <> ${input.excludeIntentId}
       AND jsonb_typeof(a.arguments -> 'serviceName') = 'string'
       AND (octet_length(a.arguments ->> 'serviceName') <> char_length(a.arguments ->> 'serviceName')
            OR strpos(translate(a.arguments ->> 'serviceName', ${ASCII_UPPER}, ${ASCII_LOWER}), ${needle}) > 0)
       AND ${MAY_HAVE_BEEN_SENT}
     LIMIT ${WISP_HISTORY_LEGACY_SCAN_LIMIT + 1}`);
  if (rows.length > WISP_HISTORY_LEGACY_SCAN_LIMIT) {
    throw new Error(`readWispEffectHistory: more than ${WISP_HISTORY_LEGACY_SCAN_LIMIT} legacy attempts of one service on one device; refusing to judge a partial scan`);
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
  /** The proposal's service name as proposed (legacy rows are matched to it before any bound). */
  serviceName: string;
  /** The device's name rule (`wispServiceNameRule(os_type)`), for keying legacy rows. */
  rule: WispNameRule;
  /** The proposal being judged. */
  excludeIntentId: string;
}): Promise<WispEffectHistory> {
  const legacyIds = await legacyMatches(input);
  const ofTheEffect = sql`(a.wisp_effect_key = ${input.effectKey}
    ${legacyIds.length > 0 ? sql`OR a.id IN (${sql.join(legacyIds.map((id) => sql`${id}::uuid`), sql`, `)})` : sql``})`;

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
       AND ${ofTheEffect}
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
  if (epoch > 1 && !(await personProvenInEpoch(input, ofTheEffect, epoch))) {
    return { ok: false, reason: 'history:ownership_changed' };
  }
  return { ok: true };
}

/**
 * B15: a credited, person-approved attempt of the effect in this org, CLAIMED
 * in the current epoch (on or after the epoch's start for this device and
 * org; no epoch row → none) and proven in it. Candidates are read newest
 * verdict first, a page at a time (keyset), and each is judged for credit;
 * the search ends at the first credited one or when none are left.
 */
async function personProvenInEpoch(input: HistoryInput, ofTheEffect: ReturnType<typeof sql>, epoch: number): Promise<boolean> {
  const verdictKey = sql`COALESCE(a.wisp_verified_at, '-infinity'::timestamptz)`;
  let after: { key: string; id: string } | null = null;
  for (;;) {
    const page: Array<{ id: string; key: string }> = await rowsOf<{ id: string; key: string }>(sql`
      SELECT a.id, ${verdictKey}::text AS key
        FROM action_intents a
       WHERE a.org_id = ${input.orgId}
         AND a.scope_device_id = ${input.deviceId}
         AND a.trigger_kind = 'wisp_assessment'
         AND ${ofTheEffect}
         AND a.id <> ${input.excludeIntentId}
         AND a.status = 'completed'
         AND a.wisp_verification = 'held'
         AND a.decided_by_user_id IS NOT NULL
         AND a.decided_via IS DISTINCT FROM 'policy'
         AND a.execution_started_at >= (
           SELECT e.started_at FROM device_ownership_epochs e
            WHERE e.device_id = ${input.deviceId} AND e.org_id = ${input.orgId} AND e.epoch = ${epoch})
         AND EXISTS (
           SELECT 1 FROM ai_agent_fix_watches w
            WHERE w.intent_id = a.id AND w.org_id = a.org_id
              AND w.wisp_proof_command_id IS NOT NULL
              AND w.wisp_proof_ownership_epoch = ${epoch})
         ${after === null ? sql`` : sql`AND (${verdictKey}, a.id) < (CAST(${after.key} AS timestamptz), CAST(${after.id} AS uuid))`}
       ORDER BY ${verdictKey} DESC, a.id DESC
       LIMIT ${WISP_HISTORY_OWNERSHIP_PAGE_SIZE}`);
    for (const row of page) {
      if (await attemptCredited(input.orgId, row.id, epoch)) return true;
    }
    if (page.length < WISP_HISTORY_OWNERSHIP_PAGE_SIZE) return false;
    const last = page[page.length - 1]!;
    after = { key: last.key, id: last.id };
  }
}
