import type { DbAccessContext } from '../db';
import type { AgentAuthContext } from './agentAuth';

/**
 * The org-scoped DB access context for an authenticated agent request: the
 * one agentAuthMiddleware's request-long wrap opens, and the one a
 * self-managed agent route opens around its own database work (#13612). One
 * builder, so the two can never drift apart.
 *
 * Type-only imports: route modules import this without loading the agent-auth
 * dependency graph into their unit-test mocks.
 */
export function agentOrgDbContext(
  agent: Pick<AgentAuthContext, 'orgId' | 'partnerId' | 'isPreAssignment'>,
): DbAccessContext {
  return {
    scope: 'organization',
    orgId: agent.orgId,
    accessibleOrgIds: [agent.orgId],
    // Agents have no partner-AXIS access: this array gates
    // `breeze_has_partner_access`, which admits WRITES to partner-owned rows.
    // It stays empty. `currentPartnerId` below is a strictly separate,
    // read-only axis — do not merge the two.
    accessiblePartnerIds: [],
    // #4673 W02 — the device org's owning MSP, from the `organizations` join
    // in the agent auth select. Feeds the `breeze.current_partner_id` GUC,
    // which Wave 1's SELECT-ONLY branches
    // (`org_id IS NULL AND partner_id = breeze_current_partner_id()`) read
    // across the configuration-policy chain, plus the pre-existing catalog /
    // cis_baselines / tenant_variables branches.
    //
    // This lets an agent SEE its own MSP's partner-wide config directly. Wave
    // 3 then deleted the nested system-context escapes on the agent paths
    // that used to compensate, so this field is now LOAD-BEARING: drop it and
    // partner-wide event-log / monitoring / PAM / patch-source / CIS config
    // silently stops reaching agents, with no error. Because every consuming
    // policy is FOR SELECT, it grants no write targeting: a foreign partner's
    // rows stay invisible, and UPDATE/DELETE still see only the org-owned
    // rows they saw before.
    //
    // A parked device receives no configuration at all, so it does not get
    // this read axis either: its allowed wrapped routes (token rotation,
    // uninstall-intent) touch only its own device row.
    currentPartnerId: agent.isPreAssignment ? null : agent.partnerId,
  };
}
