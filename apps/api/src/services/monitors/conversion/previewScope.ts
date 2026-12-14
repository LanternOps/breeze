import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext, type DbAccessContext } from '../../../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, devices, escalationPolicies, monitorDefinitions, notificationChannels, notificationRoutingRules, organizations, users } from '../../../db/schema';
import { buildOrgAccessClosures, computeAccessibleOrgIds, dbAccessContextFromAuth, siteAccessCheck, type AuthContext } from '../../../middleware/auth';
import { getConfigPolicy } from '../../configurationPolicy';
import { canManagePartnerWidePolicies } from '../../partnerWideAccess';
import { getUserPermissions, hasPermission, PERMISSIONS, type UserPermissions } from '../../permissions';
import { canMutateOrgWideGovernance } from '../../siteCeilingAccess';
import { assertActiveTenantContext, TenantInactiveError } from '../../tenantStatus';
import { ConversionError } from './convert';
import { resolveDeviceIdsForPolicy, type DbExecutor } from './legacyBaseline';
import { loadPolicySources, type PolicySources } from './loadSources';
import { canonical, sha } from './mapping';

export type SerializedAuth = Omit<AuthContext, 'orgCondition' | 'canAccessOrg' | 'canAccessSite' | 'token'>;
export interface PreviewAccessSnapshot { auth: SerializedAuth; dbContext: DbAccessContext }

export function snapshotPreviewAccess(auth: AuthContext): PreviewAccessSnapshot {
  // A conversion route is self-managed (no ambient context) precisely so its
  // isolated transaction is the only pooled connection it holds, so derive the
  // context from the caller's auth when there is none to read.
  const dbContext = getCurrentDbAccessContext() ?? dbAccessContextFromAuth(auth);
  const { orgCondition, canAccessOrg, canAccessSite, token, ...data } = auth;
  // Match the JSON boundary used by BullMQ, including omission of undefined fields.
  return JSON.parse(JSON.stringify({ auth: data, dbContext })) as PreviewAccessSnapshot;
}

/**
 * Rebuild a usable AuthContext from a queued snapshot. The access closures are
 * dropped at the JSON boundary, so they are rebuilt from the auth module's
 * single source of truth (#6445) rather than re-implemented here — a hand-rolled
 * copy silently drifts from the request path (`authMiddleware`) the moment
 * either axis changes, and this runs on a background path where that divergence
 * would be invisible.
 */
export function restorePreviewAuth(snapshot: PreviewAccessSnapshot): AuthContext {
  const a = structuredClone(snapshot.auth);
  // `accessibleOrgIds` is passed straight through: `null` (system scope) means
  // unrestricted and `[]` means no accessible orgs, and the two must not be
  // conflated by a `??` default.
  const { orgCondition, canAccessOrg } = buildOrgAccessClosures(a.accessibleOrgIds);
  return { ...a, token: null, canAccessOrg, orgCondition, canAccessSite: siteAccessCheck(a.allowedSiteIds) };
}

const PREVIEW_SCOPES = new Set(['system', 'partner', 'organization']);

/** Breadth of the partner-wide access value; a snapshot may not rank above live. */
const PARTNER_ORG_ACCESS_RANK: Record<string, number> = { none: 1, selected: 2, all: 3 };
const partnerOrgAccessRank = (value: unknown): number | null =>
  value === null || value === undefined ? 0
    : typeof value === 'string' && Object.hasOwn(PARTNER_ORG_ACCESS_RANK, value) ? PARTNER_ORG_ACCESS_RANK[value]! : null;

// Revisit restoreQueuedPreviewAuth (compare the snapshot's device list with the live one) if live permissions ever carry allowedDeviceIds.
const LIVE_PERMISSIONS_CARRY_NO_DEVICE_LIST: 'allowedDeviceIds' extends keyof UserPermissions ? never : true = true;
void LIVE_PERMISSIONS_CARRY_NO_DEVICE_LIST;

/**
 * Restore the AuthContext of a QUEUED preview, re-derived from the live user.
 *
 * The queued snapshot is a request, not authority. Every field of it that the
 * preview reads is checked against the live rows, and may only be equal to
 * them or narrower:
 * - the requester must still be an active user whose CURRENT permissions (read
 *   uncached) resolve to the same scope on the same partner/org axis and still
 *   grant the preview's read permission; system scope needs a live platform
 *   admin;
 * - the org list and the partner-wide access value are compared with the ones
 *   the request path computes now (`computeAccessibleOrgIds`, the function
 *   authMiddleware uses), so a snapshot cannot list an org the user no longer
 *   reaches or claim "all" for a user who now has "selected";
 * - an organization snapshot's partner must be the org's live partner, and its
 *   site ceiling must sit inside the live one;
 * - the tenant must still be active, by the request path's own check;
 * - the report-history grant, which the preview route never carries, is refused.
 *
 * The snapshot's auth is then restored unchanged, so the scope hash the route
 * keyed the cache with still matches. Throws `partner_wide_denied` otherwise.
 */
export async function restoreQueuedPreviewAuth(snapshot: PreviewAccessSnapshot): Promise<AuthContext> {
  const denied = () => new ConversionError('partner_wide_denied', 'Preview requester authority no longer holds');
  const a = snapshot?.auth as Partial<SerializedAuth> | undefined;
  const userId = a?.user?.id;
  if (!a || typeof userId !== 'string' || typeof a.scope !== 'string' || !PREVIEW_SCOPES.has(a.scope)) throw denied();
  const scope = a.scope;
  const partnerId = typeof a.partnerId === 'string' ? a.partnerId : null;
  const orgId = typeof a.orgId === 'string' ? a.orgId : null;
  const orgIds = a.accessibleOrgIds;
  if (orgIds !== null && !(Array.isArray(orgIds) && orgIds.every((id) => typeof id === 'string'))) throw denied();
  const snapshotAccessRank = partnerOrgAccessRank(a.partnerOrgAccess);
  if (snapshotAccessRank === null) throw denied();
  if (a.reportHistory !== undefined) throw denied();

  const [user] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
    .select({ id: users.id, status: users.status, isPlatformAdmin: users.isPlatformAdmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1), 'monitorConversionPreview.requester'));
  if (!user || user.status !== 'active') throw denied();
  // The request path's live tenant-status check (authMiddleware), so a tenant
  // suspended after the request is refused here too.
  try {
    await assertActiveTenantContext({ scope, partnerId, orgId });
  } catch (err) {
    if (err instanceof TenantInactiveError) throw denied();
    throw err;
  }

  let perms: UserPermissions | null;
  if (scope === 'system') {
    if (!user.isPlatformAdmin) throw denied();
    perms = await getUserPermissions(userId, { scope: 'system', partnerId: partnerId ?? undefined, orgId: orgId ?? undefined }, { bypassCache: true });
    if (!perms) throw denied();
    // System scope carries no partner-wide access value on the request path.
    if (snapshotAccessRank !== 0) throw denied();
  } else {
    // Re-resolve the exact captured axis: passing orgId for a partner
    // snapshot would let the org-first precedence pick an org membership.
    perms = await getUserPermissions(userId, scope === 'partner'
      ? { partnerId: partnerId ?? undefined }
      : { partnerId: partnerId ?? undefined, orgId: orgId ?? undefined }, { bypassCache: true });
    if (!perms || perms.scope !== scope) throw denied();
    if (scope === 'partner' && (!partnerId || perms.partnerId !== partnerId)) throw denied();
    if (scope === 'organization' && (!orgId || perms.orgId !== orgId)) throw denied();
    if (scope === 'organization' && partnerId !== null) {
      // getUserPermissions echoes the partner it was given, so read the org's own.
      const [org] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
        .select({ partnerId: organizations.partnerId })
        .from(organizations)
        .where(eq(organizations.id, orgId!))
        .limit(1), 'monitorConversionPreview.requesterOrgPartner'));
      if (!org || org.partnerId !== partnerId) throw denied();
    }
    // An unrestricted org list is system scope only.
    if (orgIds === null || orgIds === undefined) throw denied();
    const live = await runOutsideDbContext(() => computeAccessibleOrgIds(scope, partnerId, orgId, userId));
    const liveOrgIds = new Set(live.orgIds ?? []);
    if (!orgIds.every((id) => liveOrgIds.has(id))) throw denied();
    if (snapshotAccessRank > (partnerOrgAccessRank(live.partnerOrgAccess) ?? 0)) throw denied();
    if (Array.isArray(perms.allowedSiteIds)) {
      const liveSites = new Set(perms.allowedSiteIds);
      if (!Array.isArray(a.allowedSiteIds) || !a.allowedSiteIds.every((id) => liveSites.has(id))) throw denied();
    }
  }
  if (!hasPermission(perms, PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action)) throw denied();
  return restorePreviewAuth(snapshot);
}

/**
 * Copy of `record` with each listed set-valued key sorted. Keys that are absent
 * stay absent and null stays null: "unrestricted", "none" and "no ceiling" are
 * distinct scopes and must keep distinct hashes.
 */
function withSortedSets<T extends object>(record: T, keys: ReadonlyArray<keyof T & string>): T {
  const copy = { ...record } as Record<string, unknown>;
  for (const key of keys) {
    const value = copy[key];
    if (Array.isArray(value)) copy[key] = [...(value as string[])].sort();
  }
  return copy as T;
}

/**
 * The scope fingerprint folded into the policy, template-group and partner
 * conversion preview hashes and the preview job key (the network-check preview
 * hash does not use it). The access ceilings are sets with no guaranteed order:
 * authMiddleware loads a partner user's `accessibleOrgIds` with no ORDER BY, so
 * two requests with identical access can list the same orgs differently and a
 * preview would go stale between preview and confirm with nothing changed
 * (#6888). Every set-valued ceiling is hashed sorted, the others defensively;
 * every other field is hashed as it is.
 */
export const previewScopeHash = (snapshot: PreviewAccessSnapshot): string => sha(canonical({
  ...snapshot,
  auth: withSortedSets(snapshot.auth, ['accessibleOrgIds', 'allowedSiteIds', 'allowedDeviceIds']),
  dbContext: withSortedSets(snapshot.dbContext, ['accessibleOrgIds', 'accessiblePartnerIds', 'reportHistoryOrgIds']),
}));

export async function authorizePreview(policyId: string, auth: AuthContext) {
  if (!canMutateOrgWideGovernance(auth)) throw new ConversionError('partner_wide_denied', 'Full policy scope is required');
  const policy = await getConfigPolicy(policyId, auth);
  if (!policy) throw new ConversionError('policy_not_found', 'Policy not found');
  if (!policy.orgId && (!canManagePartnerWidePolicies(auth)
    || (auth.scope !== 'system' && auth.partnerId !== policy.partnerId))) {
    throw new ConversionError('partner_wide_denied', 'Partner-wide access required');
  }
  return policy;
}

// Normalize unordered row sets without changing ordered response actions or escalation steps.
function sourceRows(source: PolicySources) {
  const byId = <T extends { id: string }>(rows: T[]): T[] => [...rows].sort((a, b) => a.id.localeCompare(b.id));
  return { ...source, inlineRules: byId(source.inlineRules), watches: byId(source.watches),
    policyAutomations: byId(source.policyAutomations), standaloneAutomations: byId(source.standaloneAutomations),
    openAlertsBySource: [...source.openAlertsBySource].sort(([a], [b]) => a.localeCompare(b)) };
}

/**
 * The device columns conversion reads: assignment targeting (legacyBaseline,
 * monitorResolver) keys on org, site, role and OS, and equivalence on id, org
 * and site. Hash these, never the whole row: an agent heartbeat rewrites
 * last_seen_at, status and partner_export_updated_at every minute, so a hash
 * over telemetry goes stale before anyone can confirm the preview. The v0.118
 * boot sweep failed a partner on every retry this way.
 */
export const conversionDeviceColumns = {
  id: devices.id, orgId: devices.orgId, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType,
};

/**
 * Policy, delivery and monitor rows that can decide behaviour for devices in
 * `orgIds`: each org's own rows plus partner-wide rows of `partnerIds`. Scoped
 * explicitly rather than by RLS alone, so a system-scope caller (the sweep)
 * does not hash every tenant's rows and go stale on an unrelated write.
 */
export async function ownerAxisInputs(orgIds: string[], partnerIds: string[], executor: DbExecutor) {
  const axis = (table: { orgId: PgColumn; partnerId: PgColumn }) => or(inArray(table.orgId, orgIds), and(isNull(table.orgId), inArray(table.partnerId, partnerIds)));
  const routes = await executor.select().from(notificationRoutingRules).where(axis(notificationRoutingRules)).orderBy(notificationRoutingRules.id);
  const channels = await executor.select().from(notificationChannels).where(axis(notificationChannels)).orderBy(notificationChannels.id);
  // Escalation steps are JSON on the policy row, included in full here.
  const escalation = await executor.select().from(escalationPolicies).where(axis(escalationPolicies)).orderBy(escalationPolicies.id);
  const policies = await executor.select().from(configurationPolicies).where(axis(configurationPolicies)).orderBy(configurationPolicies.id);
  const policyIds = policies.map((p) => p.id);
  const assignments = policyIds.length ? await executor.select().from(configPolicyAssignments).where(inArray(configPolicyAssignments.configPolicyId, policyIds)).orderBy(configPolicyAssignments.id) : [];
  const links = policyIds.length ? await executor.select().from(configPolicyFeatureLinks).where(inArray(configPolicyFeatureLinks.configPolicyId, policyIds)).orderBy(configPolicyFeatureLinks.id) : [];
  const definitions = await executor.select().from(monitorDefinitions).where(axis(monitorDefinitions)).orderBy(monitorDefinitions.id);
  return { routes, channels, escalation, policies, assignments, links, definitions };
}

/** Only the digest crosses the queue boundary; channel configuration stays in the caller's DB context. */
export async function previewFreshness(policyId: string, executor: DbExecutor): Promise<string> {
  const sources = await loadPolicySources(policyId, executor);
  if (!sources) throw new ConversionError('policy_not_found', 'Policy not found');
  const ids = [...await resolveDeviceIdsForPolicy(policyId, executor)].sort();
  const deviceRows = ids.length ? await executor.select(conversionDeviceColumns).from(devices).where(inArray(devices.id, ids)).orderBy(devices.id) : [];
  // Include the owner even for an empty scope, so its settings still invalidate previews.
  const orgIds = [...new Set([sources.policy.orgId, ...deviceRows.map((d) => d.orgId)].filter((id): id is string => !!id))];
  const orgs = orgIds.length ? await executor.select().from(organizations).where(inArray(organizations.id, orgIds)).orderBy(organizations.id) : [];
  const partnerIds = [...new Set([sources.policy.partnerId, ...orgs.map((o) => o.partnerId)].filter((id): id is string => !!id))];
  const { routes, channels, escalation, policies, assignments, links, definitions } = await ownerAxisInputs(orgIds, partnerIds, executor);
  const competitors = await Promise.all([...policies].sort((a, b) => a.id.localeCompare(b.id)).map((p) => loadPolicySources(p.id, executor)));
  return sha(canonical({ sources: sourceRows(sources), competitors: competitors.map((p) => p ? sourceRows(p) : null),
    ids, deviceRows, orgs, policies, assignments, links, definitions, routes, channels, escalation }));
}
