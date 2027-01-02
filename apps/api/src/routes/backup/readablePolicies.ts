// The configuration policies behind a backup profile or a backup job, by name.
// Who may read which policy is decided where the list of configuration
// policies decides it: `devices:read` (the grant that list asks for) plus
// `policyReadCondition`.

import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../../db';
import { configPolicyBackupSettings, configPolicyFeatureLinks, configurationPolicies } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { policyReadCondition } from '../../services/configPolicyReadScope';
import { hasPermission, PERMISSIONS, type UserPermissions } from '../../services/permissions';

export type NamedPolicy = { id: string; name: string };

function mayReadPolicies(permissions: UserPermissions | undefined): boolean {
  return !!permissions && hasPermission(permissions, PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
}

/** The readable policies that use each of these backup profiles, by name. */
export async function readablePoliciesByProfile(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  profileIds: readonly string[],
): Promise<Map<string, NamedPolicy[]>> {
  const byProfile = new Map<string, NamedPolicy[]>();
  if (profileIds.length === 0 || !mayReadPolicies(permissions)) return byProfile;
  const rows = await db
    .select({
      profileId: configPolicyBackupSettings.backupProfileId,
      id: configurationPolicies.id,
      name: configurationPolicies.name,
    })
    .from(configurationPolicies)
    .innerJoin(configPolicyFeatureLinks, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
    .innerJoin(configPolicyBackupSettings, eq(configPolicyBackupSettings.featureLinkId, configPolicyFeatureLinks.id))
    .where(and(inArray(configPolicyBackupSettings.backupProfileId, [...profileIds]), policyReadCondition(auth)))
    .orderBy(asc(configurationPolicies.name), asc(configurationPolicies.id));
  for (const { profileId, id, name } of rows) {
    if (profileId === null) continue;
    const named = byProfile.get(profileId);
    if (named) named.push({ id, name });
    else byProfile.set(profileId, [{ id, name }]);
  }
  return byProfile;
}

/** The readable policy that a feature link belongs to, or null. */
export async function readablePolicyOfFeatureLink(
  auth: AuthContext,
  permissions: UserPermissions | undefined,
  featureLinkId: string | null,
): Promise<NamedPolicy | null> {
  if (featureLinkId === null || !mayReadPolicies(permissions)) return null;
  const [policy] = await db
    .select({ id: configurationPolicies.id, name: configurationPolicies.name })
    .from(configurationPolicies)
    .innerJoin(configPolicyFeatureLinks, eq(configPolicyFeatureLinks.configPolicyId, configurationPolicies.id))
    .where(and(eq(configPolicyFeatureLinks.id, featureLinkId), policyReadCondition(auth)))
    .limit(1);
  return policy ?? null;
}
