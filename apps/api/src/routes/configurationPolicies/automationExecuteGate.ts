import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';

/**
 * Authorization for an `automation` feature-link settings write (Strix finding
 * on #13626).
 *
 * A policy automation that runs a script, runs a command or deploys software
 * acts on every device the policy reaches, on a schedule or an event, with no
 * per-run human in the loop. Saving one therefore needs the same grant as the
 * sibling device-acting links (HP CMSL warranty, auto-quarantine, security
 * agents, vendor updates): devices:execute plus a session that satisfies MFA.
 *
 * Compared with the link stored before the write, like the vendor-updates gate
 * (`armsBeyond`): only a write that makes devices do something they were not
 * already doing is gated. Concretely, the write is gated when the result holds
 * an ENABLED automation with a device-acting action whose execution signature
 * (trigger type, cron, timezone, event type, on-failure and the whole action
 * list) is not already present, enabled, in the stored link. So:
 *  - adding a device-acting action, or changing any action of an automation
 *    that has one, is gated;
 *  - changing the schedule, timezone, trigger, event or on-failure of an
 *    automation that has one is gated (it changes when or how commands run);
 *  - enabling a disabled automation that has one is gated;
 *  - renaming or reordering one, editing an automation with no device-acting
 *    action, disabling one or removing one is not gated (removal and disabling
 *    are the fail-safe direction).
 * The name and sort order are not part of the signature: neither changes what
 * runs. A stored link whose actions no longer normalize matches nothing, so
 * the write is compared with nothing (fails closed).
 *
 * Which devices a policy automation reaches is set by the policy's
 * assignments, not by this link; that door is not gated here.
 */

/**
 * Action types that act on a device. `send_notification` and `create_alert`
 * do not touch a device. `ai_triage` is refused at run time for policy
 * automations (they carry no managing agent), so it runs nothing.
 */
export const DEVICE_ACTING_AUTOMATION_ACTION_TYPES: ReadonlySet<string> = new Set([
  'run_script',
  'execute_command',
  'deploy_software',
]);

export const AUTOMATION_EXECUTE_REQUIRED_CODE = 'AUTOMATION_EXECUTE_REQUIRED';
export const AUTOMATION_EXECUTE_REQUIRED_MESSAGE =
  'Automations that run scripts or commands or deploy software act on every device this policy reaches, so adding or changing them requires the devices:execute permission. You can still rename, disable or remove them, and edit automations that only notify or raise alerts.';

export type AutomationExecuteGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Canonical JSON with sorted keys and `undefined` dropped, so equal values compare equal. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (!isRecord(v)) return v;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(v).sort()) {
      if (v[key] !== undefined) sorted[key] = v[key];
    }
    return sorted;
  });
}

const UNMATCHABLE = Symbol('unmatchable');

/**
 * The execution signature of each enabled automation in `settings` that has a
 * device-acting action. Defaults follow the write path's decomposition
 * (configurationPolicy.ts), which is what the runtime reads. An item whose
 * actions do not normalize gets UNMATCHABLE: it can never equal a stored one.
 */
async function deviceActingSignatures(settings: unknown): Promise<Array<string | typeof UNMATCHABLE>> {
  if (!isRecord(settings) || !Array.isArray(settings.items)) return [];
  let runtime: typeof import('../../services/automationRuntime') | undefined;
  const signatures: Array<string | typeof UNMATCHABLE> = [];
  for (const item of settings.items) {
    if (!isRecord(item)) continue;
    const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
    if (!enabled) continue;
    const rawActions = Array.isArray(item.actions) ? item.actions : [];
    const deviceActing = rawActions.some(
      (action) => isRecord(action) && typeof action.type === 'string' && DEVICE_ACTING_AUTOMATION_ACTION_TYPES.has(action.type),
    );
    if (!deviceActing) continue;
    // Lazy, as configurationPolicy.ts does, and only once a device-acting item
    // is found: the runtime module pulls in the command queue and dispatchers.
    runtime ??= await import('../../services/automationRuntime');
    let actions: unknown;
    try {
      actions = runtime.normalizeAutomationActions(rawActions);
    } catch (error) {
      // Only a validation failure is "unmatchable"; anything else is a bug and surfaces as one.
      if (!(error instanceof runtime.AutomationValidationError)) throw error;
      signatures.push(UNMATCHABLE);
      continue;
    }
    signatures.push(canonical({
      triggerType: String(item.triggerType ?? 'schedule'),
      cronExpression: typeof item.cronExpression === 'string' ? item.cronExpression : null,
      timezone: typeof item.timezone === 'string' && item.timezone.length > 0 ? item.timezone : 'UTC',
      eventType: typeof item.eventType === 'string' ? item.eventType : null,
      onFailure: item.onFailure === 'continue' || item.onFailure === 'notify' ? item.onFailure : 'stop',
      actions,
    }));
  }
  return signatures;
}

/**
 * True when saving `next` over `previous` makes devices do something the
 * stored link did not already have them do (see the module comment). Each
 * stored automation can vouch for one saved automation only, so duplicating a
 * device-acting automation is gated too.
 */
export async function automationWriteActsOnDevicesBeyond(previous: unknown, next: unknown): Promise<boolean> {
  const stored = new Map<string, number>();
  for (const signature of await deviceActingSignatures(previous)) {
    if (signature === UNMATCHABLE) continue;
    stored.set(signature, (stored.get(signature) ?? 0) + 1);
  }
  for (const signature of await deviceActingSignatures(next)) {
    if (signature === UNMATCHABLE) return true;
    const count = stored.get(signature) ?? 0;
    if (count === 0) return true;
    stored.set(signature, count - 1);
  }
  return false;
}

/** devices:execute plus a session that satisfies MFA. Fails closed when permissions were not resolved. */
export function checkAutomationExecuteAllowed(
  auth: Pick<AuthContext, 'token'>,
  perms: UserPermissions | undefined,
): AutomationExecuteGateResult {
  // Every route behind requireConfigPolicyWrite has permissions resolved, so
  // `undefined` means the middleware chain changed shape: deny.
  if (
    !perms
    || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)
  ) {
    return {
      allowed: false,
      body: { error: AUTOMATION_EXECUTE_REQUIRED_MESSAGE, code: AUTOMATION_EXECUTE_REQUIRED_CODE },
    };
  }
  // A belt to the route-level requireMfa(), as in the sibling gates: the helper
  // states the whole requirement and stays correct if a route is reshaped.
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

/**
 * The gate for a feature-link POST (`previous` null) or PATCH (`previous` = the
 * stored link's settings). A write that acts on no new device work passes
 * without reading permissions.
 */
export async function checkAutomationLinkWrite(
  auth: Pick<AuthContext, 'token'>,
  perms: UserPermissions | undefined,
  previous: unknown,
  next: unknown,
): Promise<AutomationExecuteGateResult> {
  if (!(await automationWriteActsOnDevicesBeyond(previous, next))) return { allowed: true };
  return checkAutomationExecuteAllowed(auth, perms);
}
