import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { organizations } from '../../db/schema';
import { isUnassignedPoolOrgType, PROTECTED_ORG_ERROR } from './orgType';

/**
 * True when `orgId` is a holding org. Reads in the CALLER's DB context on
 * purpose: for a partner caller the holding org is invisible (RLS), and those
 * callers have already been refused by canAccessOrg/ensureOrgAccess before
 * this runs; for system scope (platform admins) it is visible and this is the
 * guard that refuses them.
 */
export async function isHoldingOrg(orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ type: organizations.type })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return isUnassignedPoolOrgType(row?.type);
}

/** 409 body the generic org/site surfaces return for the Quick Support org. */
export const QUICK_SUPPORT_PROTECTED_ORG_ERROR = {
  error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
  code: 'ORG_PROTECTED',
} as const;

export type ManagedOrgRefusal = typeof PROTECTED_ORG_ERROR | typeof QUICK_SUPPORT_PROTECTED_ORG_ERROR;

/** Refusal for a Breeze-managed org type, or null for an ordinary org. */
export function managedOrgRefusalForType(type: string | null | undefined): ManagedOrgRefusal | null {
  if (isUnassignedPoolOrgType(type)) return PROTECTED_ORG_ERROR;
  if (type === 'quick_support') return QUICK_SUPPORT_PROTECTED_ORG_ERROR;
  return null;
}

/**
 * The shared guard for the generic organization surfaces: org update and
 * delete, and site create / update / delete, from the REST routes and the AI
 * and MCP `manage_organizations` tool. Both Breeze-managed org types are
 * refused there, for every caller:
 *
 *   - the holding org (`unassigned_pool`), and
 *   - the partner's hidden Quick Support org (`quick_support`). It sits in
 *     every partner member's accessible set (so RLS lets technicians read
 *     their own support sessions), including members limited to selected
 *     customers, but it is shared by the whole partner and nothing in it is
 *     operator-authored: its name, slug and type are fixed at provisioning,
 *     its status must stay active for sessions to work, it is hidden from
 *     every org picker (so no settings, consent or contract editor ever shows
 *     it), and it has exactly the one site `getOrCreateQuickSupportOrg`
 *     provisions. No field on it is a partner administrator's to change.
 *
 * Merge and archive refuse both types in their own services (orgMerge.ts,
 * orgArchive.ts); create cannot produce either type (the create schemas
 * accept only `customer` / `internal`).
 *
 * It is also the refusal for every writer of organization-keyed
 * configuration (SSO providers, webhooks, PAM rules, alert channels, backup
 * configs and SLAs, device provisioning, integration connections and
 * mappings, portal sign-in tenants), and for every writer that grants
 * standing access to the org (organization API keys and service principals,
 * customer portal users, portal settings, access policy, SCIM tokens and
 * directory applies, contacts), in the routes and in the AI and MCP tools
 * that write the same rows. Nothing quick-support sessions need is
 * configured through those, and an org-axis SSO provider, a webhook, an API
 * key or a portal login there would reach every technician's sessions. Reads
 * are not refused, and neither are the writes that only remove access
 * (revoking a key, disabling a principal, deleting a portal user, an
 * identity or a contact, revoking a SCIM token).
 * `integrationOrgTargetHoldingOrg.contract.test.ts` lists the writers, per
 * route handler, and fails on one that does not call this.
 *
 * `isHoldingOrg` above refuses the holding org alone; that contract allows it
 * only where it is listed with a reason.
 *
 * Reads the type under a fresh system context keyed by id alone, so the
 * answer does not depend on whether the caller's RLS context can see the row
 * (a suspended org is outside every partner member's accessible set). Callers
 * MUST have made their own access decision first; this only classifies.
 */
export async function managedOrgRefusal(orgId: string): Promise<ManagedOrgRefusal | null> {
  const [row] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ type: organizations.type })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1)
    )
  );
  return managedOrgRefusalForType(row?.type);
}
