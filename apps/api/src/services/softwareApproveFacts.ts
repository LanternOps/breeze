/**
 * What an Approve of the software inventory says beside its answer
 * (`SoftwareApproveFacts`): the devices that another policy decides, the
 * removals that a person ordered and that still wait, the switched-off lists
 * that hold a title, and the other vendors a rule without a vendor allows.
 *
 * Reads only, in the request's transaction and the caller's DB context. The
 * devices that another policy decides are read before the write locks a row
 * (`readReachBeforeApprove`), the rest after it, because it is about the titles
 * that were answered. A policy that the caller may not open is counted without
 * a name.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import type {
  SoftwareApproveFacts,
  SoftwareListReach,
  SoftwareTitleAlsoAllowed,
  SoftwareTitleKey,
  SoftwareTitleSwitchedOffList,
} from '@breeze/shared/types';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { db } from '../db';
import {
  configPolicyAssignments,
  configPolicyEffectiveFeatureLinks,
  configurationPolicies,
  deviceCommands,
  devices,
  softwareInventory,
  softwarePolicies,
} from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { CommandTypes } from './commandTypes';
import { readExecutionGroupMembers } from './executionGroupMembers';
import { createExecutionTargetScan, type ExecutionTargetScan } from './executionTargetGating';
import { resolveSoftwarePolicyWinnersForDevices } from './featureConfigResolver';
import { activeDefaultListIds, blocklistRulesStillCovering, readDefaultLists, type DefaultListTitleResult } from './softwareInventoryDefaultLists';
import { softwarePolicyAccessCondition } from './softwarePolicyAccess';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';

const MAX_NAMED = 50;

/** The organization's devices that a software policy can decide, as checkDefaultListPlacement counts them. */
const orgDevices = (orgId: string) => and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), notParkedDeviceCondition());

/**
 * The devices of the organization that an assignment could bring another
 * software policy than `activeListIds`, as a condition on `devices`. Null when
 * there is no such assignment. Every other device keeps one of the lists, or no
 * policy, so only these are asked of the resolver. A group is the devices that
 * it executes on, as the resolver reads it; `scan` shares that read with it.
 */
async function reachedByAnotherPolicy(orgId: string, activeListIds: readonly string[], scan: ExecutionTargetScan): Promise<SQL | null> {
  const linked = configPolicyEffectiveFeatureLinks.featurePolicyId;
  const rows = await db
    .selectDistinct({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configPolicyAssignments.configPolicyId, configurationPolicies.id),
      eq(configurationPolicies.status, 'active'),
      or(eq(configurationPolicies.orgId, orgId), isNull(configurationPolicies.orgId)),
    ))
    .innerJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy'),
    ))
    .where(activeListIds.length > 0
      ? or(isNull(linked), sql`${linked} NOT IN (${sql.join(activeListIds.map((id) => sql`${id}`), sql`, `)})`)
      : undefined);
  // Another organization's assignment of a partner policy reaches no device here.
  const reaching = rows.filter((row) => row.level !== 'organization' || row.targetId === orgId);
  if (reaching.length === 0) return null;
  const targets = (level: 'site' | 'device' | 'device_group') => reaching.filter((row) => row.level === level).map((row) => row.targetId);
  const [sites, single, groupIds] = [targets('site'), targets('device'), targets('device_group')];
  if (sites.length + single.length + groupIds.length < reaching.length) return sql`TRUE`;
  const members = groupIds.length > 0
    ? (await readExecutionGroupMembers(groupIds, { scan })).groups.flatMap((group) => group.deviceIds)
    : [];
  const ids = [...new Set([...single, ...members])];
  return or(
    sites.length > 0 ? inArray(devices.siteId, sites) : undefined,
    ids.length > 0 ? sql`${devices.id} = ANY(${sql.param(ids)}::uuid[])` : undefined,
  ) ?? null;
}

/**
 * The devices of the organization that another software policy decides, by the
 * resolver that the compliance worker uses. A device that no software policy
 * decides is not counted. Undefined when there is none.
 */
async function readListReach(auth: AuthContext, orgId: string, activeListIds: readonly string[]): Promise<SoftwareListReach | undefined> {
  const scan = createExecutionTargetScan();
  const reached = await reachedByAnotherPolicy(orgId, activeListIds, scan);
  if (!reached) return undefined;
  const ids = (await db.select({ id: devices.id }).from(devices).where(and(orgDevices(orgId), reached))).map((row) => row.id);
  const ours = new Set(activeListIds);
  const counts = new Map<string | null, number>();
  for (const winner of (await resolveSoftwarePolicyWinnersForDevices(ids, { scan })).values()) {
    if (!winner || (winner.featurePolicyId !== null && ours.has(winner.featurePolicyId))) continue;
    counts.set(winner.featurePolicyId, (counts.get(winner.featurePolicyId) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;
  const policyIds = [...counts.keys()].filter((id): id is string => id !== null);
  const names = new Map(policyIds.length === 0 ? [] : (await db
    .select({ id: softwarePolicies.id, name: softwarePolicies.name })
    .from(softwarePolicies)
    .where(and(inArray(softwarePolicies.id, policyIds), softwarePolicyAccessCondition(auth)))).map((row) => [row.id, row.name]));
  const by = [...counts]
    .map(([id, deviceCount]) => ({ name: (id && names.get(id)) ?? null, deviceCount }))
    .sort((a, b) => b.deviceCount - a.deviceCount || (a.name ?? '').localeCompare(b.name ?? ''));
  return { decidedElsewhere: by.reduce((sum, entry) => sum + entry.deviceCount, 0), by };
}

/** The reach as read before the write, and the active default lists that it was read for. */
export interface ReachBeforeApprove {
  activeListIds: readonly string[];
  reach: SoftwareListReach | undefined;
}

/**
 * The reach, read before the write locks a row: it asks the resolver about
 * devices, which can take long. The write changes rules only, and no rule, and
 * no removal that it cancels, decides which policy a device follows. Without an
 * active default list every policy is another one: the list that the write then
 * creates is assigned to nothing.
 */
export async function readReachBeforeApprove(auth: AuthContext, orgId: string): Promise<ReachBeforeApprove> {
  const activeListIds = await activeDefaultListIds(orgId);
  return { activeListIds, reach: await readListReach(auth, orgId, activeListIds) };
}

const sameIds = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id) => b.includes(id));

/** One bind for the lower-cased names of the titles. */
const nameSet = (titles: readonly SoftwareTitleKey[]) =>
  sql`(SELECT lower(btrim(n)) FROM jsonb_array_elements_text(${JSON.stringify(titles.map((title) => title.name))}::jsonb) AS n)`;

/** Devices on which an uninstall of one of the titles still waits that no policy ordered by itself. */
export async function countWaitingRemovals(orgId: string, titles: readonly SoftwareTitleKey[]): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(DISTINCT ${deviceCommands.deviceId})::int` })
    .from(deviceCommands)
    .where(and(
      eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
      eq(deviceCommands.status, 'pending'),
      or(isNotNull(deviceCommands.createdBy), sql`${deviceCommands.payload} ->> 'source' IS DISTINCT FROM 'software_policy'`),
      inArray(deviceCommands.deviceId, db.select({ id: devices.id }).from(devices).where(eq(devices.orgId, orgId))),
      sql`lower(${deviceCommands.payload} ->> 'name') IN ${nameSet(titles)}`,
    ));
  return Number(row?.n ?? 0);
}

/**
 * For each title without a vendor, the vendors under which the organization's
 * inventory also holds its name. Read after the write: a vendor that a denial of
 * an active default list still covers is left out, because a denial wins.
 */
async function readAlsoAllowed(orgId: string, titles: readonly SoftwareTitleKey[]): Promise<SoftwareTitleAlsoAllowed[]> {
  const byName = new Map(titles.filter((title) => !title.vendor?.trim())
    .map((title) => [titleKeyIdentity({ name: title.name, vendor: null }), title]));
  if (byName.size === 0) return [];
  const rows = await db
    .select({ name: sql<string>`min(${softwareInventory.name})`, vendor: sql<string>`min(${softwareInventory.vendor})` })
    .from(softwareInventory)
    .innerJoin(devices, and(eq(softwareInventory.deviceId, devices.id), eq(softwareInventory.orgId, devices.orgId)))
    .where(and(
      eq(softwareInventory.orgId, orgId),
      orgDevices(orgId),
      sql`btrim(coalesce(${softwareInventory.vendor}, '')) <> ''`,
      sql`lower(btrim(${softwareInventory.name})) IN ${nameSet([...byName.values()])}`,
    ))
    .groupBy(sql`lower(btrim(${softwareInventory.name}))`, sql`lower(btrim(${softwareInventory.vendor}))`);
  if (rows.length === 0) return [];
  const lists = await readDefaultLists(orgId);
  const written = { changed: new Map() };
  const vendors = new Map<string, string[]>();
  for (const row of rows) {
    if (blocklistRulesStillCovering(lists, written, { name: row.name, vendor: row.vendor }).length > 0) continue;
    const key = titleKeyIdentity({ name: row.name, vendor: null });
    vendors.set(key, [...(vendors.get(key) ?? []), row.vendor]);
  }
  return [...byName].flatMap(([key, title]) => {
    const found = vendors.get(key);
    return found ? [{ title, vendors: found.sort((a, b) => a.localeCompare(b)).slice(0, MAX_NAMED) }] : [];
  }).slice(0, MAX_NAMED);
}

/** Everything an Approve says beside its answer; a field with nothing to say is absent. */
export async function readApproveFacts(params: {
  auth: AuthContext;
  orgId: string;
  reachBefore: ReachBeforeApprove;
  /** The organization's active default lists, as the write locked them. Not one that it created. */
  activeListIds: readonly string[];
  /** The answer is stored on a list. */
  allowlisted: boolean;
  results: readonly DefaultListTitleResult[];
}): Promise<SoftwareApproveFacts> {
  const { orgId } = params;
  const answered = params.results.filter((result) => result.outcome !== 'skipped');
  const titles = answered.map((result) => result.title);

  const alreadyRequired = answered.filter((result) => result.alreadyRequired).length;
  const switchedOff = new Map<string, SoftwareTitleSwitchedOffList>();
  for (const { switchedOff: lists = [] } of params.results) {
    const seen = new Set<string>();
    for (const { name, answer } of lists) {
      const key = `${name}\n${answer}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = switchedOff.get(key) ?? { name, answer, titleCount: 0 };
      switchedOff.set(key, { ...entry, titleCount: entry.titleCount + 1 });
    }
  }

  // Only when a person switched, made or deleted a default list between the read and the lock.
  const reach = sameIds(params.reachBefore.activeListIds, params.activeListIds)
    ? params.reachBefore.reach
    : await readListReach(params.auth, orgId, params.activeListIds);
  const waitingRemovals = titles.length > 0 ? await countWaitingRemovals(orgId, titles) : 0;
  const alsoAllows = params.allowlisted ? await readAlsoAllowed(orgId, titles) : [];
  return {
    ...(alreadyRequired > 0 ? { alreadyRequired } : {}),
    ...(reach ? { reach } : {}),
    ...(waitingRemovals > 0 ? { waitingRemovals } : {}),
    ...(switchedOff.size > 0 ? { switchedOffLists: [...switchedOff.values()] } : {}),
    ...(alsoAllows.length > 0 ? { alsoAllows } : {}),
  };
}
