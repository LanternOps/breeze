/**
 * Tool Catalog W03 (#5218), spec §6.3 rule 6 — which literal asset ids in a
 * flow belong to the flow's owner.
 *
 * System context with explicit owner predicates: the validator runs inside
 * request and chat contexts whose RLS may not match the owner (a partner tech
 * drafting an org flow). Each function returns the subset of `ids` the owner
 * owns; the caller reports every other id with ONE message whether it is
 * foreign or nonexistent (no existence oracle).
 */
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups, devices, notificationChannels, organizations, scripts } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { scriptOwnershipCondition, type AutomationReferenceOwner } from '../automationReferenceAuthorization';
import { normalizeSiteAllowlist } from '../siteAllowlist';
import { hasExactDeviceCeiling, hasSiteCeiling, type SiteCeilingAuth } from '../siteCeilingAccess';
import type { ToolOwnerRef } from '../toolSources/resolver';
import { withFilterStatementTimeout } from '../filterEngine';
import { groupExecutionKinds, type GroupExecutionKind } from '../executionGroupMembers';
import { GroupCheckBudget, loadGatedGroups, type GroupReads } from './fleetFilterGroupGate';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only well-formed uuids reach SQL; malformed ones are rule-2 schema issues already. */
function uuidsOnly(ids: Iterable<string>): string[] {
  return [...new Set([...ids].filter((id) => UUID_RE.test(id)))];
}

function asReferenceOwner(owner: ToolOwnerRef): AutomationReferenceOwner {
  return owner.orgId
    ? { scope: 'organization', orgId: owner.orgId, partnerId: owner.partnerId }
    : { scope: 'partner', orgId: null, partnerId: owner.partnerId };
}

function system<T>(fn: () => Promise<T>, label: string): Promise<T> {
  return runOutsideDbContext(() => withSystemDbAccessContext(fn, label));
}

/**
 * Where a script read runs. The default is a fresh system context (the owner
 * predicate is explicit). Tool Catalog W06 (#5221) Task B3: the conversion
 * switch creates generated scripts in its own, still uncommitted, transaction
 * and passes that transaction here, so enable can see them. The owner
 * predicate is the same on both paths; RLS on a caller's transaction can only
 * hide more rows, never fewer (a hidden script reads as not owned).
 */
export type ScriptReadExecutor = Pick<typeof db, 'select'>;

export async function findOwnedScriptIds(
  owner: ToolOwnerRef,
  ids: Iterable<string>,
  opts: { executor?: ScriptReadExecutor } = {},
): Promise<Set<string>> {
  const wanted = uuidsOnly(ids);
  if (wanted.length === 0) return new Set();
  const read = (executor: ScriptReadExecutor) => executor
    .select({ id: scripts.id })
    .from(scripts)
    .where(and(inArray(scripts.id, wanted), isNull(scripts.deletedAt), scriptOwnershipCondition(asReferenceOwner(owner))));
  const rows = opts.executor ? await read(opts.executor) : await system(async () => read(db), 'flowValidator.scripts');
  return new Set(rows.map((r) => r.id));
}

/**
 * The site allowlist and exact-device ceiling of the person a draft is saved
 * or validated for (the AuthContext fields `deviceInSiteScope` reads,
 * routes/tickets/siteScope.ts). Passed only for a caller restricted on either
 * axis (`restrictedReferenceReach`); without it a lookup covers the owner's
 * whole organization, which is what enable, read-back and the runner use.
 */
export type ReferenceCallerReach = Pick<AuthContext, 'allowedSiteIds' | 'allowedDeviceIds'>;

/**
 * The caller's reach when it is narrower than the organization, else
 * undefined: the site ceiling (`hasSiteCeiling`) and the exact-device ceiling
 * (`hasExactDeviceCeiling`) as siteCeilingAccess.ts defines them.
 */
export function restrictedReferenceReach(auth: SiteCeilingAuth): ReferenceCallerReach | undefined {
  const site = hasSiteCeiling(auth);
  const device = hasExactDeviceCeiling(auth);
  if (!site && !device) return undefined;
  return { allowedSiteIds: site ? auth.allowedSiteIds : undefined, allowedDeviceIds: device ? auth.allowedDeviceIds : undefined };
}

/** `siteAccessCheck` (middleware/auth.ts) over the shared allowlist rule: no site, or a malformed list, is outside. */
function siteInReach(reach: ReferenceCallerReach, siteId: string | null): boolean {
  const allowed = normalizeSiteAllowlist(reach.allowedSiteIds);
  if (allowed === undefined) return true;
  return !!siteId && allowed.includes(siteId);
}

export async function findOwnedDeviceGroupIds(
  orgId: string,
  ids: Iterable<string>,
  opts: { reach?: ReferenceCallerReach } = {},
): Promise<Set<string>> {
  const wanted = uuidsOnly(ids);
  if (wanted.length === 0) return new Set();
  const rows = await system(
    async () => db
      .select({ id: deviceGroups.id, siteId: deviceGroups.siteId })
      .from(deviceGroups)
      .where(and(inArray(deviceGroups.id, wanted), eq(deviceGroups.orgId, orgId))),
    'flowValidator.deviceGroups',
  );
  const { reach } = opts;
  // A group is in reach when it sits at an allowed site (`groupSiteAllowed`,
  // routes/groups.ts); no group is inside an exact-device ceiling.
  const visible = reach
    ? rows.filter((r) => reach.allowedDeviceIds === undefined && siteInReach(reach, r.siteId ?? null))
    : rows;
  return new Set(visible.map((r) => r.id));
}

/**
 * #14682: which of `ids` name a device group of `partnerId` itself (no owning
 * organization). A partner-wide flow may name these in `target.groupIds` and
 * `fleetFilter.groupId`. With `reach`, none is kept for a caller limited to
 * sites or devices: a partner group sits at no site, and no group is inside an
 * exact-device ceiling (the rule `findOwnedDeviceGroupIds` applies to an
 * organization group with no site).
 */
export async function findOwnedPartnerDeviceGroupIds(
  partnerId: string,
  ids: Iterable<string>,
  opts: { reach?: ReferenceCallerReach } = {},
): Promise<Set<string>> {
  const wanted = uuidsOnly(ids);
  if (wanted.length === 0) return new Set();
  const rows = await system(
    async () => db
      .select({ id: deviceGroups.id, orgId: deviceGroups.orgId, partnerId: deviceGroups.partnerId })
      .from(deviceGroups)
      .where(and(inArray(deviceGroups.id, wanted), isNull(deviceGroups.orgId), eq(deviceGroups.partnerId, partnerId))),
    'flowValidator.partnerDeviceGroups',
  );
  const { reach } = opts;
  // The owner again on each row: a partner group of this partner, never an organization's.
  const own = rows.filter((r) => r.orgId === null && r.partnerId === partnerId);
  const visible = reach ? own.filter(() => reach.allowedDeviceIds === undefined && siteInReach(reach, null)) : own;
  return new Set(visible.map((r) => r.id));
}

/**
 * #14682: where each of `ids` (groups that passed `findOwnedPartnerDeviceGroupIds`)
 * takes its devices from as an execution target, by lower-case id: the judge
 * every execution target shares (`groupExecutionKinds`). Save judges a
 * partner `fleetFilter.groupId` with it; a run judges again when the step
 * resolves. System read: the ids are already pinned to the flow's partner.
 */
export function ownedPartnerGroupExecutionKinds(ids: string[]): Promise<Map<string, GroupExecutionKind>> {
  const wanted = uuidsOnly(ids);
  if (wanted.length === 0) return Promise.resolve(new Map());
  return system(() => groupExecutionKinds(wanted), 'flowValidator.partnerGroupJudge');
}

/**
 * #14682: which of `ids` name a device group of one of `partnerId`'s
 * organizations. Lets a partner-wide flow's save say "an organization's group"
 * for its own organizations only; any other id reads as not available, so the
 * answer reveals nothing about another partner.
 */
export async function findPartnerOrgDeviceGroupIds(partnerId: string, ids: Iterable<string>): Promise<Set<string>> {
  const wanted = uuidsOnly(ids);
  if (wanted.length === 0) return new Set();
  const rows = await system(
    async () => db
      .select({ id: deviceGroups.id, orgPartnerId: organizations.partnerId })
      .from(deviceGroups)
      .innerJoin(organizations, eq(organizations.id, deviceGroups.orgId))
      .where(and(inArray(deviceGroups.id, wanted), eq(organizations.partnerId, partnerId))),
    'flowValidator.partnerOrgDeviceGroups',
  );
  return new Set(rows.filter((r) => r.orgPartnerId === partnerId).map((r) => r.id));
}

/**
 * Reads of `orgId`'s device groups with what decides each one's membership, for
 * the execution-provenance gate of `fleetFilter.groupId` (#12418 W02). All of
 * `check`'s reads share ONE transaction and one time budget; `check` must read
 * nothing else. Throws `FilterQueryTimeoutError` when a read is cancelled or
 * the budget is used up.
 */
export function withOwnedDeviceGroupReads<T>(orgId: string, budgetMs: number, check: (reads: GroupReads) => Promise<T>): Promise<T> {
  return system(
    () => withFilterStatementTimeout((tx) => {
      const budget = new GroupCheckBudget(budgetMs);
      return check({
        budget,
        load: async (ids) => {
          const wanted = uuidsOnly(ids);
          return wanted.length === 0 ? [] : loadGatedGroups(tx, orgId, wanted, budget);
        },
      });
    }),
    'flowValidator.deviceGroupRules',
  );
}

export async function findOwnedDeviceIds(
  orgId: string,
  ids: Iterable<string>,
  opts: { reach?: ReferenceCallerReach } = {},
): Promise<Set<string>> {
  const wanted = uuidsOnly(ids);
  if (wanted.length === 0) return new Set();
  const rows = await system(
    async () => db
      .select({ id: devices.id, siteId: devices.siteId })
      .from(devices)
      .where(and(inArray(devices.id, wanted), eq(devices.orgId, orgId))),
    'flowValidator.devices',
  );
  const { reach } = opts;
  const visible = reach
    ? rows.filter((r) => (reach.allowedDeviceIds === undefined || reach.allowedDeviceIds.includes(r.id)) && siteInReach(reach, r.siteId ?? null))
    : rows;
  return new Set(visible.map((r) => r.id));
}

/** A notification channel a flow owner may send to (W5 #5220, Decision 14). */
export interface OwnedNotificationChannel {
  id: string;
  type: string;
  orgId: string | null;
  partnerId: string | null;
  enabled: boolean;
}

/**
 * Rule 6 for notification channels (W5 #5220, Decision 14): an org flow may
 * use its org's channels and its partner's partner-wide channels; a
 * partner-wide flow only its partner's partner-wide channels (an org channel
 * would send one customer's notices from every customer's runs). Null for
 * foreign and nonexistent alike.
 */
export async function findOwnedNotificationChannel(owner: ToolOwnerRef, channelId: string): Promise<OwnedNotificationChannel | null> {
  if (!UUID_RE.test(channelId)) return null;
  const partnerWide = and(isNull(notificationChannels.orgId), eq(notificationChannels.partnerId, owner.partnerId));
  const [row] = await system(
    async () => db
      .select({
        id: notificationChannels.id,
        type: notificationChannels.type,
        orgId: notificationChannels.orgId,
        partnerId: notificationChannels.partnerId,
        enabled: notificationChannels.enabled,
      })
      .from(notificationChannels)
      .where(and(
        eq(notificationChannels.id, channelId),
        owner.orgId ? or(eq(notificationChannels.orgId, owner.orgId), partnerWide) : partnerWide,
      ))
      .limit(1),
    'flowValidator.notificationChannel',
  );
  return row ? { ...row, type: String(row.type) } : null;
}
