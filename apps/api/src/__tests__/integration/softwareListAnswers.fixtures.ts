/**
 * The world that every integration suite of the approve-and-deny feature uses:
 * two partners, two organizations under the first, two sites in the first
 * organization, and beside its unrestricted editor a person who is limited to
 * one of those sites.
 *
 * Written through the privileged integration connection. The global setup
 * resets the database between tests, so seed it in each test (or `beforeEach`).
 */
import { randomUUID } from 'node:crypto';
import { eq, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';

import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { organizationUsers, softwarePolicies, type SoftwarePolicyRulesDefinition } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import {
  assignUserToOrganization,
  createOrganization,
  createSite,
  createUser,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

export type RolePermission = { resource: string; action: string };

export const LIST_EDITOR: RolePermission[] = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
];

type Site = TestEnvironment['site'];

export interface ListAnswersWorld {
  /** Organization A of the first partner, signed in as a person without a site limit. */
  a: TestEnvironment;
  siteA1: Site;
  siteA2: Site;
  /** The same organization and role, signed in as a person who is limited to `siteA1`. */
  siteLimited: TestEnvironment & { siteIds: string[] };
  /** Organization B of the first partner. */
  orgB: TestEnvironment['organization'];
  siteB: Site;
  /** The second partner, with an organization, a site and a person of its own. */
  other: TestEnvironment;
}

export async function seedListAnswersWorld(rolePermissions: RolePermission[] = LIST_EDITOR): Promise<ListAnswersWorld> {
  const a = await setupTestEnvironment({ scope: 'organization', rolePermissions, sessionWithSecondFactor: true });
  const siteA2 = await createSite({ orgId: a.organization.id, name: `Site A2 ${randomUUID().slice(0, 8)}` });
  const orgB = await createOrganization({ partnerId: a.partner.id });
  const siteB = await createSite({ orgId: orgB.id });
  const other = await setupTestEnvironment({ scope: 'organization', rolePermissions, sessionWithSecondFactor: true });

  const siteIds = [a.site.id];
  const user = await createUser({ partnerId: a.partner.id, orgId: a.organization.id });
  await assignUserToOrganization(user.id, a.organization.id, a.role.id);
  await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  await clearPermissionCache(user.id);
  const token = await createAccessToken({
    sub: user.id,
    email: user.email,
    roleId: a.role.id,
    orgId: a.organization.id,
    partnerId: a.partner.id,
    scope: 'organization',
    mfa: true,
    mfa_src: 'factor',
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });

  return { a, siteA1: a.site, siteA2, siteLimited: { ...a, user, token, siteIds }, orgB, siteB, other };
}

export async function insertListPolicy(
  owner: { orgId: string } | { partnerId: string },
  values: { mode: 'allowlist' | 'blocklist' | 'audit'; rules: SoftwarePolicyRulesDefinition },
): Promise<string> {
  const [row] = await getTestDb().insert(softwarePolicies).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    name: `List ${randomUUID().slice(0, 8)}`,
    enforceMode: false,
    isActive: true,
    ...values,
  }).returning({ id: softwarePolicies.id });
  return row!.id;
}

/** The person of `env` as a tool sees them. `siteIds` puts their site limit on it. */
export function toolAuth(env: TestEnvironment & { siteIds?: string[] }): AuthContext {
  const orgId = env.organization.id;
  return {
    user: { id: env.user.id, email: env.user.email, name: env.user.name, isPlatformAdmin: false },
    token: { mfa: true },
    scope: 'organization',
    orgId,
    partnerId: env.partner.id,
    accessibleOrgIds: [orgId],
    ...(env.siteIds ? { allowedSiteIds: env.siteIds } : {}),
    orgCondition: (column: PgColumn): SQL => eq(column, orgId),
    canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
}

/** As aiTools.ts runs a tool: inside the caller's own DB context transaction. */
export function inToolContext<T>(env: TestEnvironment, run: () => Promise<T>): Promise<T> {
  const orgId = env.organization.id;
  return runOutsideDbContext(() => withDbAccessContext(
    { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: env.user.id },
    run,
  ));
}
