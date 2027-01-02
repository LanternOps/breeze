/**
 * Who and what `POST /devices/query` may list (feature #13852, contract C2):
 * the same exclusions and organization and site rules as `GET /devices`
 * (`routes/devices/core.ts`), as SQL conditions on `devices`.
 *
 * - Quick Support (ephemeral) and parked devices are never listed;
 *   decommissioned devices only with `includeDecommissioned`.
 * - Organizations: the caller's accessible organizations; `scope.orgIds` may
 *   only name organizations the caller can access (403 otherwise).
 * - Sites: with a site allowlist, a requested site outside it is 403 and an
 *   empty allowlist lists nothing; without one, requested sites still narrow.
 *
 * The organization and site rules also hold the network and manual asset
 * branches (`orgAndSiteConditions`).
 *
 * RLS stays the floor under every condition here.
 */
import { eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceListQueryInput } from '@breeze/shared';
import { devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import type { UserPermissions } from '../permissions';
import { normalizeSiteAllowlist } from '../siteAllowlist';
import { notParkedDeviceCondition } from '../unassignedPool/selectorPredicate';
import { listAccessDenied } from './errors';

export type DeviceListAuth = Pick<
  AuthContext,
  'scope' | 'orgId' | 'partnerId' | 'partnerOrgAccess' | 'accessibleOrgIds' | 'canAccessOrg' | 'orgCondition'
>;

/** `permissions` decides the facts that need more than `devices:read` (`factPermissions.ts`); absent, those are refused. */
export type DeviceListPermissions = (Pick<UserPermissions, 'allowedSiteIds'> & Partial<Pick<UserPermissions, 'permissions'>>) | undefined;

type ScopeQuery = Pick<DeviceListQueryInput, 'scope' | 'includeDecommissioned'>;

/** Throws the 403 for an organization or site the caller may not name. */
export function deviceListScopeConditions(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: ScopeQuery,
  /** `devices`, or an alias of it (the guest count of a VM host, `rows.ts`), so both follow one rule. */
  table: Record<'isEphemeral' | 'orgId' | 'siteId' | 'status', PgColumn> = devices,
): SQL[] {
  const conditions: SQL[] = [
    eq(table.isEphemeral, false),
    notParkedDeviceCondition(table.orgId),
    ...orgAndSiteConditions(auth, permissions, query, { orgId: table.orgId, siteId: table.siteId }),
  ];
  if (query.includeDecommissioned !== true) conditions.push(ne(table.status, 'decommissioned'));
  return conditions;
}

/**
 * The organization and site rules of the list on any table with `org_id` and
 * `site_id` columns: the device branch above, and the network and manual asset
 * branches (`classes.ts`, feature #13852 W3a1), so every class is held to the
 * same organizations and sites.
 */
export function orgAndSiteConditions(
  auth: DeviceListAuth,
  permissions: DeviceListPermissions,
  query: Pick<DeviceListQueryInput, 'scope'>,
  columns: { orgId: PgColumn; siteId: PgColumn },
): SQL[] {
  const conditions: SQL[] = [];
  const orgFilter = auth.orgCondition(columns.orgId);
  if (orgFilter) conditions.push(orgFilter);

  const orgIds = [...new Set((query.scope.orgIds ?? []).map((id) => id.toLowerCase()))];
  for (const orgId of orgIds) {
    if (!auth.canAccessOrg(orgId)) throw listAccessDenied('Access to this organization denied');
  }
  if (orgIds.length > 0) conditions.push(inArray(columns.orgId, orgIds));

  const requestedSiteIds = [...new Set((query.scope.siteIds ?? []).map((id) => id.toLowerCase()))];
  const allowedSiteIds = normalizeSiteAllowlist(permissions?.allowedSiteIds);
  if (allowedSiteIds !== undefined) {
    const allowed = new Set(allowedSiteIds.map((id) => id.toLowerCase()));
    if (requestedSiteIds.some((siteId) => !allowed.has(siteId))) {
      throw listAccessDenied('Access to this site denied');
    }
    const effectiveSiteIds = requestedSiteIds.length > 0 ? requestedSiteIds : [...allowedSiteIds];
    conditions.push(effectiveSiteIds.length > 0 ? inArray(columns.siteId, effectiveSiteIds) : sql`false`);
  } else if (requestedSiteIds.length > 0) {
    conditions.push(inArray(columns.siteId, requestedSiteIds));
  }
  return conditions;
}
