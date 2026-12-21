/**
 * Who may work the holding area (#8318 spec §9, wave H).
 *
 * Without the partner's technician-triage switch
 * (`partners.holding_area_technician_access`, default off) the holding area
 * is a full-partner-admin surface, as it was before wave H (#7397): full
 * partner admins (`canManagePartnerWidePolicies`) and system scope only.
 *
 * With the switch on, a technician limited to selected orgs
 * (`partner_users.org_access = 'selected'`) may also:
 *   - list the partner's parked devices (the whole park: recognising their
 *     own machines is the point, §9.2);
 *   - assign one as new into an org they reach now (`accessibleOrgIds`, the
 *     live reachable set the auth middleware computes);
 *   - reattach a parked source into an org they reach
 *     (services/deviceReattach/access.ts), except a hint-only reattach of a
 *     device a deploy key parked (§9.3).
 *
 * Expiry, every deploy-key action and both switches stay with full partner
 * admins (§9.2, §13 decision 7): those routes keep `resolvePartner`.
 *
 * The switch is written under the partner's holding-area lock
 * (holdingAreaLock.ts, then the partners row), and every path that acts on a
 * technician's behalf re-reads it after taking that lock, so turning it off
 * stops the next assignment or reattach, never half of one.
 */
import { and, desc, eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devicePoolAssignmentEvents, partners } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';

type Exec = Pick<typeof db, 'select'>;

/** The caller's standing in a partner's holding area. */
export type HoldingAreaRole = 'full_admin' | 'technician';

/**
 * A partner user limited to selected orgs. `org_access = 'none'` reaches no
 * org and is never a technician here.
 */
export function isSelectedOrgTechnician(auth: Pick<AuthContext, 'scope' | 'partnerOrgAccess'>): boolean {
  return auth.scope === 'partner' && auth.partnerOrgAccess === 'selected';
}

/**
 * The switch, read through `exec` (a transaction that already holds the
 * holding-area lock), or in a fresh system context when `exec` is omitted:
 * `partners` is RLS-scoped and the answer must not depend on the caller's
 * context. False for an unknown partner.
 */
export async function readHoldingAreaTechnicianAccess(partnerId: string, exec?: Exec): Promise<boolean> {
  const read = (e: Exec) => e
    .select({ enabled: partners.holdingAreaTechnicianAccess })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);
  const [row] = exec
    ? await read(exec)
    : await runOutsideDbContext(() => withSystemDbAccessContext(() => read(db)));
  return row?.enabled === true;
}

/**
 * The pure rule: full admin, or a technician limited to selected orgs while
 * the switch is on. Null = no access (the route's 403).
 */
export function holdingAreaRole(
  auth: Pick<AuthContext, 'scope' | 'partnerOrgAccess'>,
  technicianAccess: boolean,
): HoldingAreaRole | null {
  if (canManagePartnerWidePolicies(auth)) return 'full_admin';
  if (technicianAccess && isSelectedOrgTechnician(auth)) return 'technician';
  return null;
}

/**
 * Whether a technician reaches `orgId` now. Only the live reachable set
 * counts (`accessibleOrgIds`: active or trial, undeleted, among their
 * selected orgs), never the raw `org_ids` list.
 */
export function technicianReachesOrg(auth: Pick<AuthContext, 'accessibleOrgIds'>, orgId: string): boolean {
  return Array.isArray(auth.accessibleOrgIds) && auth.accessibleOrgIds.includes(orgId);
}

/**
 * Whether a parked device was parked by a deploy key, from its `enrolled`
 * ledger row (`device_pool_assignment_events.deploy_key_id`, §10.6). The
 * ledger is system-only (F13): `exec` must be a system-context executor.
 * Fails closed (§9.3): a parked device with no `enrolled` row counts as
 * key-parked.
 */
export async function isParkedByDeployKey(exec: Exec, deviceId: string): Promise<boolean> {
  const [row] = await exec
    .select({ deployKeyId: devicePoolAssignmentEvents.deployKeyId })
    .from(devicePoolAssignmentEvents)
    .where(and(eq(devicePoolAssignmentEvents.deviceId, deviceId), eq(devicePoolAssignmentEvents.eventType, 'enrolled')))
    .orderBy(desc(devicePoolAssignmentEvents.createdAt))
    .limit(1);
  if (!row) return true;
  return row.deployKeyId !== null;
}

/**
 * The same provenance for a device that is NOT parked now (§9.3, #14051
 * review): assigning a key-parked device out of the holding area must not
 * clear the fact the rule keys on. The ledger is append-only and keyed by
 * device id with no FK, so a device's parking history outlives its
 * assignment. Three outcomes:
 *  - its latest `enrolled` row names a deploy key: key-parked;
 *  - it has holding-area rows but no `enrolled` row: key-parked (fails
 *    closed, as `isParkedByDeployKey` does for a parked device);
 *  - it has no holding-area rows at all: it was never parked, so not.
 * System-context executor only (F13).
 */
export async function wasParkedByDeployKey(exec: Exec, deviceId: string): Promise<boolean> {
  const rows = await exec
    .select({ eventType: devicePoolAssignmentEvents.eventType, deployKeyId: devicePoolAssignmentEvents.deployKeyId })
    .from(devicePoolAssignmentEvents)
    .where(eq(devicePoolAssignmentEvents.deviceId, deviceId))
    .orderBy(desc(devicePoolAssignmentEvents.createdAt));
  if (rows.length === 0) return false;
  const enrolled = rows.find((row) => row.eventType === 'enrolled');
  if (!enrolled) return true;
  return enrolled.deployKeyId !== null;
}

/** What `readParkProvenance` returns. */
export interface ParkProvenance {
  keyParked: boolean;
  deployKeyId: string | null;
}

/**
 * The device's ledger provenance, as the reattach ledger records it
 * (#8318 §9.3, #14051 follow-up): whether its holding-area ledger counts it
 * as key-parked, by the same rules as `isParkedByDeployKey` and
 * `wasParkedByDeployKey`, and the deploy key its latest `enrolled` row
 * names. This is the ledger's answer, not always what §9.3 judged: with the
 * technician switch off, the rule counts every parked source as key-parked
 * without reading the ledger. `parked`
 * picks the rule: a parked device with no `enrolled` row counts as
 * key-parked (`isParkedByDeployKey`); a device that is no longer parked
 * follows `wasParkedByDeployKey`. `deployKeyId` is null whenever no
 * `enrolled` row names a key, including the fail-closed cases.
 * System-context executor only (F13).
 */
export async function readParkProvenance(
  exec: Exec,
  deviceId: string,
  parked: boolean,
): Promise<ParkProvenance> {
  const rows = await exec
    .select({ eventType: devicePoolAssignmentEvents.eventType, deployKeyId: devicePoolAssignmentEvents.deployKeyId })
    .from(devicePoolAssignmentEvents)
    .where(eq(devicePoolAssignmentEvents.deviceId, deviceId))
    .orderBy(desc(devicePoolAssignmentEvents.createdAt));
  const enrolled = rows.find((row) => row.eventType === 'enrolled');
  if (enrolled) return { keyParked: enrolled.deployKeyId !== null, deployKeyId: enrolled.deployKeyId };
  return { keyParked: parked || rows.length > 0, deployKeyId: null };
}
