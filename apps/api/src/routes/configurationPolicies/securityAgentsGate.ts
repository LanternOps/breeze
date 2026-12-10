import type { AuthContext } from '../../middleware/auth';
import { hasSatisfiedMfa } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import { SECURITY_AGENT_PLATFORMS, securityAgentsEnabledVendorRequested } from '@breeze/shared/validators';

/**
 * #6960: enabling a security agent arms installs, so the link write needs the
 * software-deployment grant (devices.execute + MFA), mirroring the HP CMSL gate.
 * Fail closed when permissions were not resolved. Shared by the feature-link
 * routes and by Copy (#12309), which re-runs it for a carried link.
 */
export function mayArmSecurityAgents(auth: AuthContext, perms: UserPermissions | undefined): boolean {
  return checkSecurityAgentsArmAllowed(auth, perms).allowed;
}

/**
 * The same requirement for every OTHER write that brings an enabled vendor into
 * force on devices without writing the link itself. Same shape as
 * `oemUpdatesGate.ts`: the gate follows effectiveness, not the verb.
 *
 * Doors (each calls `checkSecurityAgentsArmAllowed` when its write arms):
 *  - assignment add, single and staged Apply (`checkAddArming`);
 *  - setting status active on a policy whose link in effect enables a vendor;
 *  - creating or copying a child of a parent whose link enables a vendor;
 *  - deleting an override whose revert target (the parent's link) enables a
 *    vendor, or a platform, the override did not.
 * An unresolvable parent fails CLOSED everywhere: "can't tell" must not read as
 * "no parent". Disabling a vendor, unassigning and deactivating are not gated.
 * They narrow what this policy reaches, but under first-match precedence they
 * can let a lower-precedence policy's enabled link win on the same devices;
 * those reveal doors, and the reach doors (group membership, site moves,
 * enrolment), are not gated here.
 */
export const SECURITY_AGENTS_REACH_EXECUTE_REQUIRED_MESSAGE =
  'This policy enables a security agent, which is installed on every device the policy reaches. Assigning or '
  + 'activating it, creating a policy under it, or removing an override that restores it requires the '
  + 'devices.execute permission — the same permission as creating a software deployment.';

export type SecurityAgentsGateResult =
  | { allowed: true }
  | { allowed: false; body: { error: string; code: string } };

export function checkSecurityAgentsArmAllowed(
  auth: AuthContext,
  perms: UserPermissions | undefined,
): SecurityAgentsGateResult {
  if (
    !perms
    || !hasPermission(perms, PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action)
  ) {
    return {
      allowed: false,
      body: { error: SECURITY_AGENTS_REACH_EXECUTE_REQUIRED_MESSAGE, code: 'security_agents_execute_required' },
    };
  }
  if (!hasSatisfiedMfa(auth)) {
    return { allowed: false, body: { error: 'MFA required', code: 'MFA_REQUIRED' } };
  }
  return { allowed: true };
}

type LinkLike = { featureType: string; inlineSettings?: unknown };
export type SecurityAgentsPolicyLike = {
  parentPolicyId?: string | null;
  featureLinks?: ReadonlyArray<LinkLike> | null;
  parentPolicy?: { featureLinks?: ReadonlyArray<LinkLike> | null } | null;
};

const UNRESOLVED_PARENT = Symbol('security_agents_unresolved_parent');

function ownLink(links: ReadonlyArray<LinkLike> | null | undefined): { found: boolean; settings: unknown } {
  const link = links?.find((l) => l.featureType === 'security_agents');
  return link ? { found: true, settings: link.inlineSettings ?? null } : { found: false, settings: null };
}

function inheritedSettings(policy: SecurityAgentsPolicyLike): unknown {
  if (!policy.parentPolicyId) return null;
  if (!policy.parentPolicy) return UNRESOLVED_PARENT;
  return ownLink(policy.parentPolicy.featureLinks).settings;
}

/**
 * True when the `security_agents` link in effect on a policy (its own, else the
 * one it inherits whole) enables any vendor. An unresolvable parent fails closed.
 */
export function policyArmsSecurityAgents(policy: SecurityAgentsPolicyLike): boolean {
  const own = ownLink(policy.featureLinks);
  const settings = own.found ? own.settings : inheritedSettings(policy);
  return settings === UNRESOLVED_PARENT || securityAgentsEnabledVendorRequested(settings);
}

/** Enabled vendor → the platforms it installs on, read leniently from raw settings. */
function enabledPlatforms(raw: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const agents = (raw as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return out;
  for (const agent of agents) {
    if (!agent || typeof agent !== 'object') continue;
    const { vendor, enabled, platforms } = agent as { vendor?: unknown; enabled?: unknown; platforms?: unknown };
    if (enabled !== true || typeof vendor !== 'string') continue;
    const list = Array.isArray(platforms) && platforms.length > 0
      ? platforms.filter((p): p is string => typeof p === 'string')
      : [...SECURITY_AGENT_PLATFORMS];
    out.set(vendor, new Set(list));
  }
  return out;
}

/**
 * Deleting the policy's own `security_agents` link reverts it to the parent's.
 * True when that revert installs a vendor, or reaches a platform, the deleted
 * override did not. An unresolvable parent fails closed.
 */
export function overrideDeleteArmsSecurityAgents(policy: SecurityAgentsPolicyLike): boolean {
  const inherited = inheritedSettings(policy);
  if (inherited === UNRESOLVED_PARENT) return true;
  if (inherited === null) return false;
  const before = enabledPlatforms(ownLink(policy.featureLinks).settings);
  for (const [vendor, platforms] of enabledPlatforms(inherited)) {
    const had = before.get(vendor);
    if (!had) return true;
    for (const platform of platforms) if (!had.has(platform)) return true;
  }
  return false;
}
