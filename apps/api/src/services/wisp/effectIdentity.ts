/**
 * Wisp W02 (#12956, R6) — the effect identity of a Wisp proposal, the ONE
 * service-name rule, and the advisory-lock key strings.
 *
 * Identity is `(org, resolved device, op key, canonical effect object)`. The
 * org and device are server-resolved by the caller and live in the lock key;
 * this module derives the other two from the call's FULL arguments. Both Wisp
 * writers, the legacy path (rows stored without keys, keyed from their stored
 * arguments), the release check, the watch, the trust report and suspension
 * use these functions; none may derive a key or compare a service name any
 * other way.
 *
 * Pure and synchronous: no database, no clock.
 */
import { createHash } from 'node:crypto';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import { canonicalizeArguments } from '../actionIntents/canonicalize';
import { executeCommandDispatchPayload, wispServiceDispatchName, type WispNameRule } from './serviceNames';

export {
  executeCommandDispatchPayload,
  WISP_SYSTEMD_NON_SERVICE_UNIT_SUFFIXES,
  wispServiceDispatchName,
  wispServiceNameRule,
  type WispNameRule,
} from './serviceNames';

/** `action_intents.wisp_op_key` is 1..200 characters (migration CHECK). */
export const WISP_OP_KEY_MAX_LENGTH = 200;

/** The op key whose effect object is the service alone. */
const SERVICE_RESTART_OP_KEY = 'manage_services:restart';

/**
 * The canonical form of a service name under a rule: the dispatch name
 * ({@link wispServiceDispatchName}), lower-cased under `case_insensitive`. A
 * name that cannot be sent keys as its trimmed form (a Wisp writer refuses it
 * before it is stored, and the release check never admits it).
 */
export function wispCanonicalServiceName(name: string, rule: WispNameRule): string {
  const dispatch = wispServiceDispatchName(name, rule);
  const out = dispatch.ok ? dispatch.name : name.trim();
  return rule === 'case_insensitive' ? out.toLowerCase() : out;
}

/** The arguments an effect is keyed on: the call's, with what the handler normalises before dispatch normalised. */
function effectArguments(toolName: string, fullArgs: Record<string, unknown>): Record<string, unknown> {
  if (toolName !== 'execute_command') return fullArgs;
  const payload = fullArgs.payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return fullArgs;
  return { ...fullArgs, payload: executeCommandDispatchPayload(fullArgs.commandType, payload as Record<string, unknown>) };
}

/** Whether two service names are the same service under a rule. */
export function wispServiceNamesMatch(a: string, b: string, rule: WispNameRule): boolean {
  return wispCanonicalServiceName(a, rule) === wispCanonicalServiceName(b, rule);
}

/**
 * The op key and effect key of a Wisp proposal.
 *
 * - `opKey` = `canonicalPolicyKey(toolName, fullArgs)` — it resolves the
 *   sub-operation (`execute_command` on `commandType`, others on `action`).
 *   Over 200 characters → `{ ok: false, reason: 'op_key_too_long' }`; the
 *   writer refuses with `wisp_effect_unkeyable`.
 * - `effectKey` = `'sha256:' + hex(sha256(JSON [opKey, effect object]))`
 *   (always 71 characters, whatever the argument size). The effect object is
 *   `{ serviceName: <canonical name under the rule> }` for
 *   `manage_services:restart` with a string `serviceName`, so other arguments
 *   do not split one service into two effects; for every other operation (and
 *   a restart without a string `serviceName`) it is the full arguments, with
 *   an `execute_command` service payload folded as the handler dispatches it
 *   ({@link executeCommandDispatchPayload}). The
 *   JSON is the shared canonicalizer's (keys sorted at every depth), so the
 *   key does not depend on argument key order.
 *
 * Callers pass the FULL arguments: a refused row stores `{ action }` only,
 * and keying that would collapse distinct effects onto one key.
 *
 * Throws (a fault, never a refusal) on an empty tool name or arguments that
 * are not JSON-serializable.
 */
export function wispEffectIdentity(
  toolName: string,
  fullArgs: Record<string, unknown>,
  rule: WispNameRule,
): { ok: true; opKey: string; effectKey: string } | { ok: false; reason: 'op_key_too_long' } {
  const opKey = canonicalPolicyKey(toolName, fullArgs);
  if (opKey.length === 0) throw new TypeError('wispEffectIdentity: empty tool name');
  if (opKey.length > WISP_OP_KEY_MAX_LENGTH) return { ok: false, reason: 'op_key_too_long' };

  const serviceName = fullArgs.serviceName;
  const effectObject: Record<string, unknown> =
    opKey === SERVICE_RESTART_OP_KEY && typeof serviceName === 'string'
      ? { serviceName: wispCanonicalServiceName(serviceName, rule) }
      : effectArguments(toolName, fullArgs);

  // Equal to JSON.stringify([opKey, <effect object with keys sorted>]).
  const pair = `[${JSON.stringify(opKey)},${canonicalizeArguments(effectObject)}]`;
  const effectKey = `sha256:${createHash('sha256').update(pair, 'utf8').digest('hex')}`;
  return { ok: true, opKey, effectKey };
}

/**
 * The per-effect lock string, hashed in SQL with
 * `hashtextextended(<key>, 0)` inside the creation transaction (the guard).
 */
export function wispEffectLockKey(orgId: string, deviceId: string, effectKey: string): string {
  return `wisp-effect:${orgId}:${deviceId}:${effectKey}`;
}

/**
 * The per-operation lock string, hashed in SQL with
 * `hashtextextended(<key>, 0)` (terminal transition, verdict, acknowledgement,
 * W03's decision and final dispatch authorization).
 */
export function wispOperationLockKey(orgId: string, opKey: string): string {
  return `wisp-operation:${orgId}:${opKey}`;
}
