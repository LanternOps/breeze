/**
 * The release-time twin of the filing rule (`intentTargetOrg.ts`, `intentDeviceTarget.ts`): an
 * approved action runs only if what it names is still in the org whose people approved it.
 *
 * It covers what filing cannot: an intent filed by an earlier version, and a target that moved
 * to another org while the request waited. Both release paths (the chat's inline release and
 * the durable worker) reach it through `revalidateApprovedIntentForRelease`.
 *
 * An org argument, a row named by id and named devices are all compared. A design tool's row
 * is not, because it may lawfully be the partner's: a fleet design is bound to the intent's org
 * by its effect digest, and a schedule delete by its approver (`partnerAxisApprover.ts`).
 */
import type { ActionIntent } from '../../db/schema';
import { captureException } from '../sentry';
import { devicesBindOrg, resolveIntentDeviceTarget } from './intentDeviceTarget';
import { argumentTargetOrg, resolveIntentTarget } from './intentTargetOrg';

export const TARGET_ORG_CHANGED = 'target_org_changed';
export const TARGET_ORG_CHECK_FAILED = 'target_org_check_failed';

type Refusal = { ok: false; errorCode: string; details: Record<string, unknown> };

const CHANGED: Refusal = {
  ok: false,
  errorCode: TARGET_ORG_CHANGED,
  details: { reason: 'The target of this action belongs to another organization than the one it was approved in, so it did not run.' },
};
const UNCHECKED: Refusal = {
  ok: false,
  errorCode: TARGET_ORG_CHECK_FAILED,
  details: { reason: 'The organization of the target could not be checked, so the action did not run.' },
};

/** Null when the intent may go on. Call it for a registered core tool only. */
export async function refuseForeignTargetRelease(
  intent: Pick<ActionIntent, 'actionName' | 'arguments' | 'orgId' | 'approvalScope'>,
): Promise<Refusal | null> {
  const input = (intent.arguments ?? {}) as Record<string, unknown>;
  const orgId = intent.orgId.toLowerCase();
  const named = argumentTargetOrg(intent.actionName, input);
  if (named && named.toLowerCase() !== orgId) return CHANGED;
  try {
    // A row that is gone, or partner-wide, names no org; `resolveIntentTarget` reports a failed read.
    const target = await resolveIntentTarget(intent.actionName, input);
    if (target?.unreadable) return UNCHECKED;
    if (target?.fromRow && target.orgId && target.orgId.toLowerCase() !== orgId) return CHANGED;
    if (!devicesBindOrg(intent.actionName, input, target)) return null;

    const devices = await resolveIntentDeviceTarget(intent.actionName, input);
    if (!devices) return null;
    if (devices.kind === 'unreadable') return UNCHECKED;
    // A device that is gone is the handler's to answer; the ones still here are compared.
    const orgIds = devices.kind === 'one' ? [devices.orgId] : devices.orgIds;
    if (orgIds.every((id) => id.toLowerCase() === orgId)) return null;
    // A supervised call over several orgs' devices is filed in the session org on purpose,
    // unless the call itself names an org.
    if (!named && orgIds.length > 1 && intent.approvalScope === 'supervised') return null;
    return CHANGED;
  } catch (err) {
    console.error('[AI-intents] Failed to check the org of an approved action:', intent.actionName, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return UNCHECKED;
  }
}

/**
 * Whether what an intent names places it in the org it sits in, by the rules it was filed with:
 * an org argument, a row or its devices. False when it names none (the intent then sits in its
 * filer's default org), when they are elsewhere, and when they cannot be read. Never throws.
 */
export async function intentNamesItsOrg(intent: Pick<ActionIntent, 'actionName' | 'arguments' | 'orgId'>): Promise<boolean> {
  const input = (intent.arguments ?? {}) as Record<string, unknown>;
  const orgId = intent.orgId.toLowerCase();
  try {
    const target = await resolveIntentTarget(intent.actionName, input);
    const placed = target?.orgId ? target.orgId.toLowerCase() === orgId : null;
    if (placed === false) return false;
    if (!devicesBindOrg(intent.actionName, input, target)) return placed === true;
    const devices = await resolveIntentDeviceTarget(intent.actionName, input);
    return devices ? devices.kind === 'one' && devices.orgId.toLowerCase() === orgId : placed === true;
  } catch (err) {
    console.error('[AI-intents] Failed to read what an action names:', intent.actionName, err);
    captureException(err instanceof Error ? err : new Error(String(err)));
    return false;
  }
}
