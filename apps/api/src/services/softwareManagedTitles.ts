/**
 * Software that Breeze manages: a policy generated from a Security agents
 * setting (`managedByLinkId`, #6960) installs it, so no other policy and no
 * removal takes it off the devices where that setting is in force (#15430,
 * spec §4.7). The three removals (Remove, Remediate, the automatic uninstall)
 * and the check at delivery ask here, per device.
 *
 * Where a setting is in force comes from resolveSecurityAgentsLinksForDevices,
 * as for the install side. A title is the managed one when the rule of the
 * managed policy matches the installed row. The finding of another policy about
 * it stays.
 *
 * Each function reads the whole set in a fixed number of batched queries, in
 * the caller's DB context, and takes no lock.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { SoftwareTitleKey } from '@breeze/shared/types';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { db, getCurrentDbAccessContext } from '../db';
import {
  configPolicyEffectiveFeatureLinks, configurationPolicies, devices, organizations, softwarePolicies,
  type SoftwarePolicyRuleDefinition,
} from '../db/schema';
import { resolveSecurityAgentsLinksForDevices } from './featureConfigResolver';
import { rulesCanMeet } from './softwarePolicyRuleLists';
import { matchesSoftwareRule, normalizeSoftwarePolicyRules, type SoftwareInventoryRow } from './softwarePolicyService';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

/** An installed title as an inventory row or a finding holds it. */
type InstalledTitle = { name?: string | null; version?: string | null; vendor?: string | null; catalogId?: string | null };
/** True when a managed policy that is in force on the device installs this title. */
export type ManagedCheck = (title: InstalledTitle | null | undefined) => boolean;
type DeviceTitles = { deviceId: string; rows: readonly InstalledTitle[] };

export const nothingManaged: ManagedCheck = () => false;

const matches = (title: InstalledTitle, rule: SoftwarePolicyRuleDefinition): boolean => !!title.name && matchesSoftwareRule({
  name: title.name, version: title.version ?? null, vendor: title.vendor ?? null, catalogId: title.catalogId ?? null,
} satisfies SoftwareInventoryRow, rule);

type ManagedRules = Array<{ linkId: string; rules: SoftwarePolicyRuleDefinition[] }>;
const managedRules = (rows: Array<{ managedByLinkId: string | null; rules: unknown }>): ManagedRules => rows.flatMap((row) =>
  (row.managedByLinkId ? [{ linkId: row.managedByLinkId, rules: normalizeSoftwarePolicyRules(row.rules).software }] : []));

/** The policies generated from a setting; each caller adds isManagedPolicy and who owns them. */
const managedPolicies = () => db.select({ managedByLinkId: softwarePolicies.managedByLinkId, rules: softwarePolicies.rules }).from(softwarePolicies);
const isManagedPolicy = [eq(softwarePolicies.isActive, true), isNotNull(softwarePolicies.managedByLinkId)];

/** For each device with a managed title among `rows`, the check of its titles. A device without one is not in the map. */
export async function managedSoftwareOnDevices(candidates: readonly DeviceTitles[]): Promise<Map<string, ManagedCheck>> {
  const checks = new Map<string, ManagedCheck>();
  const asked = candidates.filter((candidate) => candidate.rows.length > 0);
  if (asked.length === 0) return checks;
  const deviceIds = [...new Set(asked.map((candidate) => candidate.deviceId))];
  const policies = managedRules(await managedPolicies().where(and(
    ...isManagedPolicy,
    // Owned by the organization of one of the devices, or by its partner.
    sql`exists (
      select 1 from ${devices} inner join ${organizations} on ${organizations.id} = ${devices.orgId}
      where ${devices.id} = any(${sql.param(deviceIds)}::uuid[])
        and (${softwarePolicies.orgId} = ${devices.orgId}
          or (${softwarePolicies.orgId} is null and ${softwarePolicies.partnerId} = ${organizations.partnerId}))
    )`,
  )));

  const touched = asked.filter((candidate) => candidate.rows.some((row) => policies.some(({ rules }) => rules.some((rule) => matches(row, rule)))));
  if (touched.length === 0) return checks;
  const links = await resolveSecurityAgentsLinksForDevices(touched.map((candidate) => candidate.deviceId));
  for (const { deviceId, rows } of touched) {
    const linkId = links.get(deviceId);
    const inForce = linkId ? policies.filter((policy) => policy.linkId === linkId).flatMap((policy) => policy.rules) : [];
    const check: ManagedCheck = (title) => !!title && inForce.some((rule) => matches(title, rule));
    if (rows.some(check)) checks.set(deviceId, check);
  }
  return checks;
}

/** Devices where a managed policy installs the title that `rows` holds. */
export async function findManagedDevices(candidates: readonly DeviceTitles[]): Promise<Set<string>> {
  return new Set((await managedSoftwareOnDevices(candidates)).keys());
}

/**
 * Of `titles`, those that a managed policy installs on at least one device of
 * the organization, by titleKeyIdentity, with the configuration policy that
 * holds the setting. A title without a vendor stands for every vendor, as a
 * denial without one does. The name is null where the caller may not see it.
 */
export async function managedTitlesInOrg(
  orgId: string,
  titles: SoftwareTitleKey[],
): Promise<Map<string, { configPolicyName: string | null }>> {
  const managed = new Map<string, { configPolicyName: string | null }>();
  if (titles.length === 0) return managed;
  const policies = managedRules(await managedPolicies().where(and(
    ...isManagedPolicy,
    or(
      eq(softwarePolicies.orgId, orgId),
      and(isNull(softwarePolicies.orgId), sql`${softwarePolicies.partnerId} = (
        select ${organizations.partnerId} from ${organizations} where ${organizations.id} = ${orgId}
      )`),
    ),
  )));
  const linksOfTitle = new Map(titles.map((title) => {
    const asRule = { name: title.name, vendor: title.vendor, literalName: true };
    const linkIds = policies.filter(({ rules }) => rules.some((rule) => rulesCanMeet(asRule, rule))).map(({ linkId }) => linkId);
    return [titleKeyIdentity(title), linkIds] as const;
  }));
  if (![...linksOfTitle.values()].some((linkIds) => linkIds.length > 0)) return managed;

  const orgDevices = await db.select({ id: devices.id }).from(devices)
    .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), notParkedDeviceCondition()));
  const inForce = new Set((await resolveSecurityAgentsLinksForDevices(orgDevices.map((device) => device.id))).values());
  const used = [...new Set([...linksOfTitle.values()].flat())].filter((linkId) => inForce.has(linkId));
  if (used.length === 0) return managed;

  // The policy that holds the setting itself, not a child that inherits it.
  const owners = await db
    .select({ linkId: configPolicyEffectiveFeatureLinks.id, name: configurationPolicies.name, orgId: configurationPolicies.orgId })
    .from(configPolicyEffectiveFeatureLinks)
    .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyEffectiveFeatureLinks.configPolicyId))
    .where(and(inArray(configPolicyEffectiveFeatureLinks.id, used), eq(configPolicyEffectiveFeatureLinks.inherited, false)));
  // As softwarePolicyAccessCondition: an organization's own person opens no partner-wide policy.
  const hidesPartnerWide = getCurrentDbAccessContext()?.scope === 'organization';
  const nameOfLink = new Map(owners.map((owner) => [owner.linkId, owner.orgId === null && hidesPartnerWide ? null : owner.name]));
  for (const [key, linkIds] of linksOfTitle) {
    const own = linkIds.filter((linkId) => used.includes(linkId));
    if (own.length === 0) continue;
    const names = own.map((linkId) => nameOfLink.get(linkId)).filter((name): name is string => !!name).sort();
    managed.set(key, { configPolicyName: names[0] ?? null });
  }
  return managed;
}
