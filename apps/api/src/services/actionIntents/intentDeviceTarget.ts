/**
 * Which org an approval-class (Tier-3) call belongs to when it names its target as a DEVICE.
 *
 * `intentTargetOrg.ts` answers for a call that names an org or a row. This module answers for
 * the rest: a tool whose `deviceArgs` name the device it acts on. Over MCP the execution org
 * already comes from the device (`routes/mcpExecutionOrg.ts`); the chat gate asks here, and
 * release asks again (`intentTargetRelease.ts`).
 *
 * The rule:
 *  - one org for every named device: the intent is filed there when the call reaches it.
 *  - a device out of reach, one that does not exist, and a malformed id get the same refusal,
 *    so a foreign id reveals nothing.
 *  - devices of several orgs: refused when a second person decides, because an approver of one
 *    org cannot answer for another. A supervised call is decided by its own requester, whose
 *    reach covers every device, and stays in the session org (`run_script` runs across orgs).
 *  - a read that fails refuses, because the org is then unknown.
 *
 * Nothing here is an access check of its own. Handlers keep theirs, the site axis included.
 */
import { inArray } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devices } from '../../db/schema';
import { captureException } from '../sentry';
import { INTENT_ROW_PARTNER_WIDE } from './intentRowTarget';
import { INTENT_ORG_OUT_OF_REACH, INTENT_ROW_UNREADABLE, type IntentReach, type IntentTarget } from './intentTargetOrg';

/** The refusal when an approval would have to cover devices of more than one org. */
export const INTENT_DEVICES_SPAN_ORGS =
  'The devices belong to more than one organization, and an approval covers one. Call the tool once per organization.';

/** The refusal when the devices are not in the org the call itself names. The caller reaches both. */
export const INTENT_DEVICES_OTHER_ORG =
  'The devices do not belong to the organization this call names. Use the organization of the devices.';

export type IntentDeviceTarget =
  | { kind: 'one'; orgId: string }
  | { kind: 'many'; orgIds: string[] }
  /** Malformed, or at least one id is no device. `orgIds` are those of the devices that were found. */
  | { kind: 'unknown'; orgIds: string[] }
  | { kind: 'unreadable' };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Every id the declared device arguments name; null when one of them is not an id. */
function namedDeviceIds(deviceArgs: readonly string[], input: Record<string, unknown>): string[] | null {
  const ids = new Set<string>();
  for (const arg of deviceArgs) {
    const raw = input[arg];
    if (raw == null) continue; // an optional argument the caller left out
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (typeof value !== 'string' || !UUID_RE.test(value)) return null;
      ids.add(value.toLowerCase());
    }
  }
  return [...ids];
}

/** The registry is imported on demand: it is heavy, and it imports back into this layer. */
export async function deviceArgsFor(toolName: string): Promise<readonly string[]> {
  const { aiTools } = await import('../aiTools');
  return aiTools.get(toolName)?.deviceArgs ?? [];
}

/**
 * Whether the devices a call names bind its org. `target` is what `resolveIntentTarget` found.
 * With no target, or a partner-wide ROW (a partner-owned policy applied to one org's devices),
 * they decide it. With an org ARGUMENT they must agree with it (`boundOrgId` below). A row
 * that has an org answers alone: its handler holds the device to the row's org.
 */
export function devicesBindOrg(toolName: string, input: Record<string, unknown>, target: IntentTarget | null): boolean {
  if (toolName in INTENT_ROW_PARTNER_WIDE || `${toolName}:${String(input.action)}` in INTENT_ROW_PARTNER_WIDE) return false;
  if (target === null || !target.fromRow) return true;
  return !target.unreadable && target.orgId === null && target.partnerId !== null;
}

/** The org of the devices a call names, or null when it names none. Never throws. */
export async function resolveIntentDeviceTarget(
  toolName: string,
  input: Record<string, unknown>,
): Promise<IntentDeviceTarget | null> {
  try {
    const ids = namedDeviceIds(await deviceArgsFor(toolName), input);
    if (ids === null) return { kind: 'unknown', orgIds: [] };
    if (ids.length === 0) return null;
    // As system: the device may be in an org the session is not bound to. The caller judges reach.
    const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .select({ id: devices.id, orgId: devices.orgId })
      .from(devices)
      .where(inArray(devices.id, ids))));
    const orgIds = [...new Set(rows.map((row) => row.orgId))];
    if (new Set(rows.map((row) => row.id)).size !== ids.length) return { kind: 'unknown', orgIds };
    return orgIds.length === 1 ? { kind: 'one', orgId: orgIds[0]! } : { kind: 'many', orgIds };
  } catch (err) {
    console.error('[AI-intents] Failed to read the devices an action names:', toolName, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return { kind: 'unreadable' };
  }
}

export type IntentDeviceOrgDecision = { kind: 'target'; orgId: string } | { kind: 'session' } | { kind: 'refuse'; error: string };

/** Where the intent goes, given the call's reach and whether a second person decides it. */
export function decideIntentDeviceOrg(
  target: IntentDeviceTarget | null,
  options: { reach: IntentReach; approvalScope: string | undefined; boundOrgId?: string | null },
): IntentDeviceOrgDecision {
  if (!target) return { kind: 'session' };
  if (target.kind === 'unreadable') return { kind: 'refuse', error: INTENT_ROW_UNREADABLE };
  if (target.kind === 'unknown') return { kind: 'refuse', error: INTENT_ORG_OUT_OF_REACH };
  const orgIds = target.kind === 'one' ? [target.orgId] : target.orgIds;
  if (!orgIds.every((orgId) => options.reach.canAccessOrg(orgId))) return { kind: 'refuse', error: INTENT_ORG_OUT_OF_REACH };
  // The call already belongs to an org: the one it names, or its reviewed proposal's.
  const bound = options.boundOrgId?.toLowerCase();
  if (bound && !orgIds.every((orgId) => orgId.toLowerCase() === bound)) {
    return { kind: 'refuse', error: INTENT_DEVICES_OTHER_ORG };
  }
  if (target.kind === 'one') return { kind: 'target', orgId: target.orgId };
  return options.approvalScope === 'supervised' ? { kind: 'session' } : { kind: 'refuse', error: INTENT_DEVICES_SPAN_ORGS };
}
