/**
 * Software that Breeze manages: a policy generated from a Security agents
 * setting (`managedByLinkId`, #6960) installs it, so no other policy and no
 * removal takes it off the devices where that setting is in force (#15430,
 * spec §4.7). The three removals (Remove, Remediate, the automatic uninstall)
 * and the check at delivery ask here, per device.
 *
 * Where a setting is in force comes from resolveSecurityAgentsLinksForDevices,
 * as for the install side. A title is the managed one when the rule of the
 * managed policy matches the installed row, and the setting installs it on the
 * device's platform. A setting whose installer or mapping is not ready counts
 * as in force. The finding of another policy about the title stays.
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
import { loadManagedRulePlatforms } from './securityAgents/managedRuleApplicability';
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

type InstallsOn = (linkId: string, rule: SoftwarePolicyRuleDefinition, osType: string | undefined) => boolean;
const NOT_ON_THIS_PLATFORM: ReadonlySet<string> = new Set(['platform_unsupported', 'platform_not_selected', 'requires_mdm_approval']);
/** False only where the platform is known to be the wrong one: what cannot be judged stays managed. */
async function readInstallsOn(policies: ManagedRules): Promise<InstallsOn> {
  if (!policies.some(({ rules }) => rules.some((rule) => rule.catalogId))) return () => true;
  const platforms = await loadManagedRulePlatforms(policies.map(({ linkId, rules }) => ({
    linkId, catalogIds: rules.flatMap((rule) => (rule.catalogId ? [rule.catalogId] : [])),
  })));
  return (linkId, rule, osType) => {
    if (!rule.catalogId || osType === undefined) return true;
    const result = platforms.readiness(linkId, rule.catalogId, osType);
    return result.ok || !NOT_ON_THIS_PLATFORM.has(result.reason);
  };
}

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
  const settled = touched.filter(({ deviceId }) => policies.some((policy) => policy.linkId === links.get(deviceId)));
  if (settled.length === 0) return checks;
  const osOfDevice = new Map((await db.select({ id: devices.id, osType: devices.osType }).from(devices)
    .where(sql`${devices.id} = any(${sql.param(settled.map(({ deviceId }) => deviceId))}::uuid[])`)).map((device) => [device.id, device.osType]));
  const inUse = new Set(settled.map(({ deviceId }) => links.get(deviceId)));
  const installsOn = await readInstallsOn(policies.filter((policy) => inUse.has(policy.linkId)));
  for (const { deviceId, rows } of settled) {
    const inForce = policies.filter((policy) => policy.linkId === links.get(deviceId))
      .flatMap(({ linkId, rules }) => rules.filter((rule) => installsOn(linkId, rule, osOfDevice.get(deviceId))));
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
  const rulesOfTitle = new Map(titles.map((title) => {
    const asRule = { name: title.name, vendor: title.vendor, literalName: true };
    return [titleKeyIdentity(title), policies.flatMap(({ linkId, rules }) =>
      rules.filter((rule) => rulesCanMeet(asRule, rule)).map((rule) => ({ linkId, rule })))] as const;
  }));
  const named = new Set([...rulesOfTitle.values()].flat().map(({ linkId }) => linkId));
  if (named.size === 0) return managed;

  const orgDevices = await db.select({ id: devices.id, osType: devices.osType }).from(devices)
    .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), notParkedDeviceCondition()));
  const links = await resolveSecurityAgentsLinksForDevices(orgDevices.map((device) => device.id));
  const systemsOfLink = new Map<string, Set<string>>();
  for (const { id, osType } of orgDevices) {
    const linkId = links.get(id);
    if (linkId && named.has(linkId)) systemsOfLink.set(linkId, (systemsOfLink.get(linkId) ?? new Set<string>()).add(osType));
  }
  if (systemsOfLink.size === 0) return managed;
  const installsOn = await readInstallsOn(policies.filter(({ linkId }) => systemsOfLink.has(linkId)));
  const linksOfTitle = new Map([...rulesOfTitle].map(([key, rules]) => [key, rules
    .filter(({ linkId, rule }) => [...systemsOfLink.get(linkId) ?? []].some((osType) => installsOn(linkId, rule, osType)))
    .map(({ linkId }) => linkId)] as const));
  const used = [...new Set([...linksOfTitle.values()].flat())];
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
  for (const [key, own] of linksOfTitle) {
    if (own.length === 0) continue;
    const names = own.map((linkId) => nameOfLink.get(linkId)).filter((name): name is string => !!name).sort();
    managed.set(key, { configPolicyName: names[0] ?? null });
  }
  return managed;
}
