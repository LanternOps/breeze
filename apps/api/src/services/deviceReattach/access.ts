/**
 * Who may reattach (#8318 spec §8 "Gates", §9.3, §13 decision 6).
 *
 *  - Only the partner reattaches: a customer-org user never can.
 *  - Full partner admins (`partner_users.org_access = 'all'`, the
 *    `canManagePartnerWidePolicies` capability) may reattach any source onto
 *    any target in the partner.
 *  - Technicians limited to selected orgs need the TARGET's org among theirs,
 *    and a real source org too (its row is retired). A PARKED source needs
 *    the partner's technician-triage switch on (§9, wave H), and even then a
 *    HINT-ONLY reattach of a source a deploy key parked stays with full
 *    partner admins (§9.3): 403 `full_admin_required` either way. That rule
 *    follows how the source was parked, not where it sits now: a key-parked
 *    device a technician (or anyone) assigned into an org stays behind it.
 *    Whether the source was key-parked is read from the holding-area ledger
 *    and fails closed (unassignedPool/holdingAreaAccess.ts).
 *  - Either way `devices:write` + `devices:delete` (the partner role's grants;
 *    wildcards honoured).
 *
 * "Theirs" is the LIVE reachable set, the same population RLS gives the user
 * (`computeAccessibleOrgIds`, middleware/auth.ts): orgs of the partner that
 * are `active` or `trial`, not soft-deleted, never the holding org, and, for a
 * technician, among `partner_users.org_ids`. A raw `org_ids` entry naming a
 * suspended, churned or deleted org grants nothing; neither does a full
 * admin's partner membership for such an org.
 *
 * The same rule runs at request and again at phase 1 and confirm, where the
 * requester is RE-READ from the database (still active, still a member of the
 * intent's partner, still allowed): `loadReattachActor` reads the user row,
 * the partner membership, the reachable orgs and the role's grants (own plus inherited, via
 * services/roleInheritance.ts, #11702) directly,
 * uncached, in the caller's transaction (system scope — `partner_users`,
 * `organizations` and the role tables are RLS-scoped). The rule itself,
 * `canActorReattach`, is pure.
 */
import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { db } from '../../db';
import { organizations, partnerUsers, users } from '../../db/schema';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { permissionGrantMatches } from '../permissionMatching';
import { getRolePermissionGrants } from '../roleInheritance';
import { UNASSIGNED_POOL_ORG_TYPE } from '../unassignedPool/orgType';
import { type ParkProvenance, readHoldingAreaTechnicianAccess, readParkProvenance } from '../unassignedPool/holdingAreaAccess';
import type { ReattachEvidenceLevel } from './evidence';

/** The org statuses a user can reach (middleware/auth.ts computeAccessibleOrgIds). */
export const REACHABLE_ORG_STATUSES = ['active', 'trial'] as const;

export interface ReattachActorAccess {
  userId: string;
  /** users.status — only `active` may reattach. */
  status: string;
  /** users.partner_id — null for a user that belongs to no partner. */
  partnerId: string | null;
  /** The membership in the partner the access is evaluated for; null = none. */
  membership: {
    orgAccess: 'all' | 'selected' | 'none';
    /**
     * The orgs this user can reach NOW: the partner's active/trial, undeleted,
     * non-holding orgs (all of them for `org_access = 'all'`, the selected ones
     * otherwise). Never the raw `org_ids` list.
     */
    reachableOrgIds: readonly string[];
    grants: ReadonlyArray<{ resource: string; action: string }>;
  } | null;
}

export interface ReattachAccessScope {
  partnerId: string;
  sourceOrgId: string;
  sourceParked: boolean;
  targetOrgId: string;
  /**
   * For any source acted on by a technician limited to selected orgs (§9.3):
   * the partner's technician-triage switch (only a parked source needs it),
   * whether a deploy key parked the source at any point, and the evidence
   * level of the reattach. Absent fails closed: the switch off and the source
   * treated as key-parked (`loadTechnicianTriageFacts` reads them).
   */
  triage?: TechnicianTriageFacts;
}

export interface TechnicianTriageFacts {
  technicianAccess: boolean;
  keyParked: boolean;
  evidenceLevel: ReattachEvidenceLevel;
  /**
   * The ledger read behind `keyParked`, when the ledger was read (not for a
   * parked source while the switch is off). Confirm records it rather than
   * reading the ledger a second time under the same lock.
   */
  provenance?: ParkProvenance;
}

export type ReattachAccessDenial =
  | 'not_partner_user'
  | 'user_inactive'
  | 'partner_mismatch'
  | 'permission_denied'
  | 'org_access_denied'
  | 'full_admin_required';

export type ReattachAccessDecision =
  | { allowed: true; fullAdmin: boolean }
  | { allowed: false; code: ReattachAccessDenial };

const REQUIRED_GRANTS = [
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'delete' },
] as const;

/** The checks every rule here starts with: an active member of the partner holding both grants. */
function baseDenial(
  actor: ReattachActorAccess | null,
  partnerId: string,
): { code: ReattachAccessDenial } | { membership: NonNullable<ReattachActorAccess['membership']> } {
  if (!actor || !actor.partnerId) return { code: 'not_partner_user' };
  if (actor.status !== 'active') return { code: 'user_inactive' };
  if (actor.partnerId !== partnerId) return { code: 'partner_mismatch' };
  // No partner membership means a customer-org user (or a partner user whose
  // membership was removed): never.
  const membership = actor.membership;
  if (!membership) return { code: 'not_partner_user' };

  for (const required of REQUIRED_GRANTS) {
    if (!membership.grants.some((grant) => permissionGrantMatches(grant, required.resource, required.action))) {
      return { code: 'permission_denied' };
    }
  }
  if (membership.orgAccess !== 'all' && membership.orgAccess !== 'selected') return { code: 'org_access_denied' };
  return { membership };
}

/** The §8 access rule. Pure; `actor` is null when the user no longer exists. */
export function canActorReattach(
  actor: ReattachActorAccess | null,
  scope: ReattachAccessScope,
): ReattachAccessDecision {
  const base = baseDenial(actor, scope.partnerId);
  if ('code' in base) return { allowed: false, code: base.code };
  const { membership } = base;
  const reachable = (orgId: string) => membership.reachableOrgIds.includes(orgId);
  // The target, and a real source, must be orgs the user can reach now.
  if (!reachable(scope.targetOrgId)) return { allowed: false, code: 'org_access_denied' };

  if (canManagePartnerWidePolicies({ scope: 'partner', partnerOrgAccess: membership.orgAccess })) {
    // A parked source lives in the holding org, which nobody reaches; a full
    // partner admin may act on it (§9: the holding area is theirs).
    if (!scope.sourceParked && !reachable(scope.sourceOrgId)) return { allowed: false, code: 'org_access_denied' };
    return { allowed: true, fullAdmin: true };
  }

  // §9.2 / §9.3 (wave H): a parked source needs the partner's technician-
  // triage switch, and a hint-only reattach of a source a deploy key parked
  // stays with full partner admins (the route for adopting a rogue device: a
  // leaked image key parks it, forged hints make it look like a known one).
  // The second rule follows the source's provenance, wherever it is now: a
  // key-parked device assigned into an org first is held to it all the same,
  // or two permitted steps (assign, then reattach) would add up to it.
  const triage = scope.triage;
  if (scope.sourceParked) {
    if (!triage?.technicianAccess || membership.orgAccess !== 'selected') {
      return { allowed: false, code: 'full_admin_required' };
    }
  } else if (!reachable(scope.sourceOrgId)) {
    return { allowed: false, code: 'org_access_denied' };
  }
  if ((triage?.evidenceLevel ?? 'hint') !== 'tpm_continuity' && (triage?.keyParked ?? true)) {
    return { allowed: false, code: 'full_admin_required' };
  }
  return { allowed: true, fullAdmin: false };
}

/**
 * The same rule for an action on ONE device that changes what a reattach of
 * it can prove: accepting or dismissing a held TPM key change (wave T2,
 * services/tpmBaseline). The device's org must be reachable (a technician's
 * selected org), and a PARKED device needs a full partner admin, whatever the
 * technician-triage switch (wave H): accepting a new key on a parked device
 * would let it pass the §9.3 rule as `tpm_continuity`. Pure.
 */
export function canActorActOnReattachEvidence(
  actor: ReattachActorAccess | null,
  scope: { partnerId: string; orgId: string; parked: boolean },
): ReattachAccessDecision {
  const base = baseDenial(actor, scope.partnerId);
  if ('code' in base) return { allowed: false, code: base.code };
  const fullAdmin = canManagePartnerWidePolicies({ scope: 'partner', partnerOrgAccess: base.membership.orgAccess });
  if (scope.parked) return fullAdmin ? { allowed: true, fullAdmin } : { allowed: false, code: 'full_admin_required' };
  if (!base.membership.reachableOrgIds.includes(scope.orgId)) return { allowed: false, code: 'org_access_denied' };
  return { allowed: true, fullAdmin };
}

/**
 * The §9.3 facts for a technician's reattach, read through `exec` (the
 * caller's system-scope transaction, after the holding-area lock where the
 * caller holds it): the partner's technician-triage switch and whether a
 * deploy key parked the source, now (a parked source) or before it was
 * assigned out of the holding area (any other). Only needed when the actor is
 * not a full partner admin; `canActorReattach` treats their absence as the
 * switch off and the source key-parked.
 */
export async function loadTechnicianTriageFacts(
  exec: Pick<typeof db, 'select'>,
  input: { partnerId: string; sourceDeviceId: string; sourceParked: boolean; evidenceLevel: ReattachEvidenceLevel },
): Promise<TechnicianTriageFacts> {
  const technicianAccess = await readHoldingAreaTechnicianAccess(input.partnerId, exec);
  // Off: nothing else matters for a parked source, and the ledger is not read.
  if (input.sourceParked && !technicianAccess) {
    return { technicianAccess, keyParked: true, evidenceLevel: input.evidenceLevel };
  }
  // The same answers as isParkedByDeployKey (parked) and wasParkedByDeployKey
  // (not parked), with the key id the ledger names.
  const provenance = await readParkProvenance(exec, input.sourceDeviceId, input.sourceParked);
  return { technicianAccess, keyParked: provenance.keyParked, evidenceLevel: input.evidenceLevel, provenance };
}

/** Whether `actor` needs the §9.3 facts: not a full partner admin, whatever the source. */
export function needsTechnicianTriageFacts(actor: ReattachActorAccess | null): boolean {
  return actor?.membership?.orgAccess === 'selected';
}

/** A query handle: the ambient `db` or a transaction. */
type Exec = Pick<typeof db, 'select'>;

/**
 * Re-read the requester for `partnerId`, uncached, through `exec` (the
 * caller's system-scope transaction). Null when the user no longer exists.
 */
export async function loadReattachActor(
  exec: Exec,
  userId: string,
  partnerId: string,
): Promise<ReattachActorAccess | null> {
  const [user] = await exec
    .select({ id: users.id, status: users.status, partnerId: users.partnerId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) return null;

  const [member] = await exec
    .select({ roleId: partnerUsers.roleId, orgAccess: partnerUsers.orgAccess, orgIds: partnerUsers.orgIds })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, partnerId)))
    .limit(1);

  let membership: ReattachActorAccess['membership'] = null;
  if (member) {
    // The role's runtime grants INCLUDING inherited ones, read through the
    // caller's executor (services/roleInheritance.ts, #11702).
    const grants = await getRolePermissionGrants(member.roleId, exec);

    const selected = (Array.isArray(member.orgIds) ? member.orgIds : [])
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    let reachableOrgIds: string[] = [];
    if (member.orgAccess === 'all' || (member.orgAccess === 'selected' && selected.length > 0)) {
      const rows = await exec
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(
          eq(organizations.partnerId, partnerId),
          inArray(organizations.status, [...REACHABLE_ORG_STATUSES]),
          isNull(organizations.deletedAt),
          ne(organizations.type, UNASSIGNED_POOL_ORG_TYPE),
          ...(member.orgAccess === 'selected' ? [inArray(organizations.id, selected)] : []),
        ));
      reachableOrgIds = rows.map((row) => row.id);
    }
    membership = { orgAccess: member.orgAccess, reachableOrgIds, grants };
  }

  return { userId: user.id, status: user.status, partnerId: user.partnerId ?? null, membership };
}
