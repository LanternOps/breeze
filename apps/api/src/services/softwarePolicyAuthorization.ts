import type { Context } from 'hono';
import { hasSatisfiedMfa, type AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { getUserPermissions, hasPermission, PERMISSIONS, type UserPermissions } from './permissions';
import { readSoftwarePolicyAutoInstall, type SoftwarePolicyArmingInput } from './softwarePolicyService';
import {
  ARM_REMOVE_EXECUTE_DENIED_MESSAGE,
  willBeArmedForRemoval,
  type SoftwarePolicyRemovalArmingPatch,
  type SoftwarePolicyRemovalState,
} from './softwarePolicyRemovalArming';

export {
  ARM_REMOVE_EXECUTE_DENIED_MESSAGE,
  protectedAutoRemoveRefusal,
  willBeArmedForRemoval,
  type SoftwarePolicyRemovalArmingPatch,
  type SoftwarePolicyRemovalState,
} from './softwarePolicyRemovalArming';

/**
 * Install-arming authorization (#5505 D3).
 *
 * Arming `remediationOptions.autoInstall` causes software to be installed on
 * customer machines — exactly what creating a software deployment does, which
 * requires `devices:execute` + `requireMfa()` (`routes/software.ts:1882-1888`).
 * The software-policy write routes require only `devices:write` +
 * `requireMfa()` + the in-handler `canMutateOrgWideGovernance` site ceiling, so
 * the delta needed to reach deployment-grade authorization is `devices.execute`.
 * Without this assertion the policy route is a privilege-escalation path around
 * the deployment gate.
 *
 * Why in-handler and not middleware: middleware cannot see whether the write
 * ARMS install — that depends on the resulting policy, which only exists once
 * the request body has been merged onto the stored row.
 *
 * Both conditions are asserted even though both current call sites already sit
 * behind `requireMfa()`. The assertion must stay correct if it is ever reused
 * on a route without it.
 */

/** The subset of a policy write body that can change install arming. */
export type SoftwarePolicyInstallArmingPatch = {
  mode?: string | null;
  enforceMode?: boolean | null;
  remediationOptions?: unknown;
};

export const ARM_INSTALL_EXECUTE_DENIED_MESSAGE =
  'Arming remediationOptions.autoInstall installs software on managed devices, so it requires the '
  + 'devices.execute permission — the same permission as creating a software deployment.';

/**
 * Post-write arming: `stored` is the row as it exists today (null on create),
 * `patch` is the validated request body. A field the body does not supply keeps
 * its stored value, which mirrors the PATCH handler exactly — note that
 * `remediationOptions` is REPLACED wholesale there
 * (`routes/softwarePolicies.ts:556`), never merged key-by-key.
 */
export function willBeArmedForInstall(
  stored: SoftwarePolicyArmingInput | null,
  patch: SoftwarePolicyInstallArmingPatch
): boolean {
  const mode = patch.mode !== undefined ? patch.mode : stored?.mode;
  const enforceMode = patch.enforceMode !== undefined ? patch.enforceMode : stored?.enforceMode;
  const remediationOptions = patch.remediationOptions !== undefined
    ? patch.remediationOptions
    : stored?.remediationOptions;

  if (mode === 'audit') return false;
  if (enforceMode !== true) return false;
  return readSoftwarePolicyAutoInstall(remediationOptions);
}

/**
 * Returns `null` when the write is allowed, or the 403/401 `Response` the
 * handler must return when it is not:
 *
 *   const denied = await assertMayArmInstall(c, stored, patch);
 *   if (denied) return denied;
 *
 * Refusals use coded bodies rather than `HTTPException` so callers branch on
 * `code` (mirrors `requireMfa()`, `middleware/auth.ts:897-905`).
 */
export async function assertMayArmInstall(
  c: Context,
  stored: SoftwarePolicyArmingInput | null,
  patch: SoftwarePolicyInstallArmingPatch
): Promise<Response | null> {
  if (!willBeArmedForInstall(stored, patch)) return null;

  const auth = c.get('auth');
  if (!auth) {
    return c.json({ error: 'Not authenticated', code: 'NOT_AUTHENTICATED' }, 401);
  }

  // `requirePermission` populates this (middleware/auth.ts:874) and runs ahead
  // of both current handlers. A missing value means this assertion is being
  // used off a route that never resolved permissions — fail closed.
  const perms = c.get('permissions') as UserPermissions | undefined;
  if (!perms || !hasPermission(
    perms,
    PERMISSIONS.DEVICES_EXECUTE.resource,
    PERMISSIONS.DEVICES_EXECUTE.action
  )) {
    return c.json({ error: ARM_INSTALL_EXECUTE_DENIED_MESSAGE, code: 'DEVICES_EXECUTE_REQUIRED' }, 403);
  }

  if (!hasSatisfiedMfa(auth)) {
    return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Removal arming (#8959 W4a): `autoRemove` on a blocklist rule or on a denied
// title of an allowlist ("keep removing") uninstalls that title from every
// device the list governs, and `remediationOptions.autoUninstall` uninstalls
// every title a blocklist names, or an allowlist denies or does not name. Running a removal needs devices.execute and MFA
// (routes/softwareInventoryRemoval.ts), and a policy that removes more by
// itself is the same authority, so such a write needs both on top of the
// policy write gate, as autoInstall does above.
// ---------------------------------------------------------------------------

/**
 * Returns `null` when the write may go on, or the 401/403 `Response` the
 * handler returns. Same shape as assertMayArmInstall.
 */
export async function assertMayArmRemoval(
  c: Context,
  stored: SoftwarePolicyRemovalState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
): Promise<Response | null> {
  if (!willBeArmedForRemoval(stored, patch)) return null;

  const auth = c.get('auth');
  if (!auth) {
    return c.json({ error: 'Not authenticated', code: 'NOT_AUTHENTICATED' }, 401);
  }
  // Fail closed off a route that never resolved permissions.
  const perms = c.get('permissions') as UserPermissions | undefined;
  if (!perms || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)) {
    return c.json({ error: ARM_REMOVE_EXECUTE_DENIED_MESSAGE, code: 'ARM_REMOVE_EXECUTE_DENIED' }, 403);
  }
  if (!hasSatisfiedMfa(auth)) {
    return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
  }
  return null;
}

/**
 * The same decision for a write that has no route context: the AI/MCP tools
 * that write software policies directly, and the inventory's default lists
 * (softwareInventoryPolicy.ts). Judged against the person behind the session.
 * An autonomous agent or flow run has no devices.execute of its own and is
 * refused.
 */
export async function aiCallerArmRemovalRefusal(
  auth: AuthContext,
  stored: SoftwarePolicyRemovalState | null,
  patch: SoftwarePolicyRemovalArmingPatch,
): Promise<DevicesExecuteRefusal<'ARM_REMOVE_EXECUTE_DENIED'> | null> {
  return willBeArmedForRemoval(stored, patch)
    ? aiCallerDevicesExecuteRefusal(auth, { error: ARM_REMOVE_EXECUTE_DENIED_MESSAGE, code: 'ARM_REMOVE_EXECUTE_DENIED' })
    : null;
}

export type DevicesExecuteRefusal<Code extends string> = { error: string; code: Code | 'MFA_REQUIRED' };

/**
 * devices.execute and MFA of the person behind the session, for a write with
 * no route context that makes Breeze uninstall or install software by itself.
 * Also used by the configuration-policy tools and the inventory's re-link,
 * which bring such a software policy into force. `denied` is the answer to a
 * person without the permission.
 */
export async function aiCallerDevicesExecuteRefusal<Code extends string>(
  auth: AuthContext,
  denied: { readonly error: string; readonly code: Code },
): Promise<DevicesExecuteRefusal<Code> | null> {
  if (isAutomationPrincipal(auth)) return denied;
  const perms = await getUserPermissions(auth.user.id, {
    partnerId: auth.partnerId || undefined,
    orgId: auth.orgId || undefined,
    scope: auth.scope,
  });
  if (!perms || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)) {
    return denied;
  }
  if (!hasSatisfiedMfa(auth)) return { error: 'MFA required', code: 'MFA_REQUIRED' };
  return null;
}
