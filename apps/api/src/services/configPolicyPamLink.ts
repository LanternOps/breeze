/**
 * Who may manage a configuration policy's `pam` feature link.
 *
 * The `pam` link decides whether the devices a policy reaches capture
 * elevation requests for privileged access management (PAM). A device follows
 * the link of its winning assignment among active policies, else the
 * organization's stored fallback, else off. So every write that changes which
 * link a device follows needs `pam.manage_policy` with MFA (the same
 * requirement as the PAM policy routes in routes/pam.ts), on top of the
 * `devices.write` every configuration-policy write needs. That covers:
 *  - adding, changing (settings or featurePolicyId) and removing the link;
 *  - assigning a policy that carries one (own or inherited), changing such an
 *    assignment's precedence, and removing such an assignment;
 *  - activating, deactivating, archiving or deleting such a policy;
 *  - creating or copying a policy under a parent that carries one, and copying
 *    a policy whose own links carry one;
 *  - removing a child's own `pam` link, which hands the type to its parent's.
 *
 * The services judge it themselves (`assertPamAuthority`) from the caller's
 * authority (`ConfigPolicyCodeAuthority`, captured from the session by
 * `codeAuthorityFor` / `codeAuthorityForToolCaller`, the same object the
 * code-running check reads). A caller that passes no authority is refused, so a
 * job or a new tool that never asked cannot change it. The routes and the AI
 * and MCP tools also check before any work (routes/configurationPolicies/
 * pamLinkGate.ts, aiCallerPamManagePolicyRefusal), with the same refusal body.
 */
import type { PolicyHandoverRefusalCode } from '@breeze/shared';
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { configPolicyFeatureLinks, configurationPolicies } from '../db/schema';
import type { ConfigPolicyCodeAuthority } from './configPolicyCodeAuthoring';

type DbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export const PAM_LINK_MANAGE_POLICY_MESSAGE =
  'This policy carries privileged access management (PAM) settings, which decide whether elevation requests are '
  + 'captured on every device the policy reaches. Adding, changing or removing them, assigning, unassigning, '
  + 'activating, deactivating or deleting a policy that carries them, or creating or copying a policy under one, '
  + 'requires the pam.manage_policy permission.';

export const PAM_LINK_REFUSAL_CODE = 'PAM_MANAGE_POLICY_REQUIRED' as const satisfies PolicyHandoverRefusalCode;

type PamRefusalCode = typeof PAM_LINK_REFUSAL_CODE | 'MFA_REQUIRED';

/**
 * Raised by the configuration-policy services when the caller's authority
 * does not hold `pam.manage_policy` with MFA for a write that changes which
 * PAM settings a device follows. Its body is the routes' refusal body.
 */
export class PamLinkWriteError extends Error {
  readonly status = 403 as const;
  readonly code: PamRefusalCode;
  readonly body: { error: string; code: PamRefusalCode };

  constructor(code: PamRefusalCode = PAM_LINK_REFUSAL_CODE) {
    const error = code === 'MFA_REQUIRED' ? 'MFA required' : PAM_LINK_MANAGE_POLICY_MESSAGE;
    super(error);
    this.name = 'PamLinkWriteError';
    this.code = code;
    this.body = { error, code };
  }
}

/**
 * The service check: the caller's authority holds `pam.manage_policy` and has
 * passed MFA. No authority, or an AI agent or flow run, is refused.
 */
export function assertPamAuthority(authority: ConfigPolicyCodeAuthority | null | undefined): void {
  if (!authority || authority.automationRun || authority.pamManagePolicy !== true) throw new PamLinkWriteError();
  if (authority.mfaSatisfied !== true) throw new PamLinkWriteError('MFA_REQUIRED');
}

/** A `pam` link write (add, change, remove) needs the authority; other types need nothing here. */
export function assertPamLinkWriteAuthorized(
  featureType: string,
  authority: ConfigPolicyCodeAuthority | null | undefined,
): void {
  if (featureType === 'pam') assertPamAuthority(authority);
}

/**
 * A write that changes where a policy is in force (assignment add, edit or
 * remove; status into or out of active; delete) needs the authority when a
 * `pam` link is in effect on it, own or inherited. A policy without one needs
 * nothing here.
 */
export async function assertPamInEffectChangeAuthorized(
  executor: DbExecutor,
  policyId: string,
  authority: ConfigPolicyCodeAuthority | null | undefined,
): Promise<void> {
  if (await policyEffectivelyCarriesPamLink(policyId, executor)) assertPamAuthority(authority);
}

/**
 * True when a parent's OWN links carry a `pam` link. A parent is always a root
 * policy and a child inherits the link whole, so creating or copying a child
 * of such a parent carries the parent's PAM settings to wherever the child is
 * assigned.
 */
export async function parentPolicyCarriesPamLink(parentId: string, executor: DbExecutor = db): Promise<boolean> {
  const [row] = await executor
    .select({ id: configPolicyFeatureLinks.id })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, parentId), eq(configPolicyFeatureLinks.featureType, 'pam')))
    .limit(1);
  return !!row;
}

/**
 * True when a `pam` link is in effect on a policy: its own, else its parent's.
 * For callers without a loaded policy aggregate (the services, the AI tools,
 * setup flows).
 * FAILS CLOSED: a policy or a parent that is set but not visible to this
 * context reads as carrying one, because "can't tell" must not read as "no".
 */
export async function policyEffectivelyCarriesPamLink(policyId: string, executor: DbExecutor = db): Promise<boolean> {
  const [own] = await executor
    .select({ id: configPolicyFeatureLinks.id })
    .from(configPolicyFeatureLinks)
    .where(and(eq(configPolicyFeatureLinks.configPolicyId, policyId), eq(configPolicyFeatureLinks.featureType, 'pam')))
    .limit(1);
  if (own) return true;

  const [policy] = await executor
    .select({ parentPolicyId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policyId))
    .limit(1);
  if (!policy) return true;
  if (!policy.parentPolicyId) return false;

  const [parent] = await executor
    .select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .where(eq(configurationPolicies.id, policy.parentPolicyId))
    .limit(1);
  if (!parent) return true;
  return parentPolicyCarriesPamLink(parent.id, executor);
}
