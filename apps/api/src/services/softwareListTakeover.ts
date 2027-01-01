/**
 * What the default blocklist would take over if a write put it into force
 * (#15430, spec §4.2): the facts of the question that Deny and "keep removing"
 * ask first, and a code for exactly this state.
 *
 * Who decides a device now comes from the resolver that the workers use
 * (resolveSoftwarePolicyWinnersForDevices). It reads each device by itself, so
 * it is asked once per class: devices that the same assignments reach have the
 * same winner. The statements therefore grow with the assignments in use, not
 * with the devices.
 *
 * What the write changes: the list's configuration policy names the list in its
 * own link, with it each child policy without a link of its own, and an
 * assignment to the whole organization exists (a new one is the last of its
 * rank, so it loses every tie). Each candidate is ranked with the resolver's
 * own compareByHierarchy.
 *
 * Only reads, in the caller's transaction and DB context (RLS applies). Takes
 * no lock: the caller holds the organization's default-list lock.
 */
import { and, eq, exists, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { DEVICE_ROLES } from '@breeze/shared';
import type { SoftwareListTakeover, SoftwareTitleKey } from '@breeze/shared/types';
import { titleKeyIdentity } from '@breeze/shared/validators';
import { getCurrentDbAccessContext } from '../db';
import {
  configPolicyAssignments, configPolicyEffectiveFeatureLinks, configurationPolicies,
  deviceGroups, devices, organizations, sites, softwarePolicies,
} from '../db/schema';
import { readExecutionGroupMembers } from './executionGroupMembers';
import { createExecutionTargetScan } from './executionTargetGating';
import {
  compareByHierarchy, matchesRoleOsFilter, resolveSoftwarePolicyWinnersForDevices, sortByHierarchy, type SoftwarePolicyWinner,
} from './featureConfigResolver';
import { canonicalHash } from './m365Sync/hash';
import { policyWithParentLinks } from './configPolicyLinksInEffect';
import { coversEveryVersion, DEFAULT_BLOCKLIST_CONFIG_NAME, type DefaultListRow, type DefaultListTx } from './softwareInventoryDefaultLists';
import { readRemovalGracePeriodHours, rulesArmedForRemoval } from './softwarePolicyRemovalArming';
import { readRuleList } from './softwarePolicyRuleLists';
import { isProtectedSoftwareTitle } from './softwareProtectedTitles';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { isUnassignedPoolOrgType } from './unassignedPool/orgType';

export type ListTakeover =
  | { ask: false }
  | { ask: true; facts: SoftwareListTakeover; confirmCode: string; gainedDeviceIds: string[] };

export interface ListTakeoverInput {
  orgId: string;
  action: 'deny' | 'keep_removing';
  titles: SoftwareTitleKey[];
  /** The stored Default Blocklist, or null when the write would create it. */
  list: DefaultListRow | null;
}

const NAMED_RULES = 50;
/** Later than any assignment that is stored: the write's own one loses every tie. */
const LAST = new Date(8_640_000_000_000_000);
const NEW_ASSIGNMENT = 'new';
const OS_TYPES = ['windows', 'macos', 'linux'] as const;

interface Candidate {
  id: string;
  configPolicyId: string;
  assignmentLevel: string;
  targetId: string;
  assignmentPriority: number;
  assignmentCreatedAt: Date;
  roleFilter: string[] | null;
  osFilter: string[] | null;
  /** The configuration policy has a software policy link in effect now. */
  linked: boolean;
  /** The policy that link names. */
  policyId: string | null;
  /** The write puts the list behind this assignment. */
  family: boolean;
}

/** Where a device stands: what decides whether an assignment reaches it. */
interface Situation { deviceId: string | null; siteId: string | null; groupIds: ReadonlySet<string>; deviceRole: string | null; osType: string | null }
interface Owner { orgId: string; partnerId: string | null }

function reaches(candidate: Candidate, at: Situation, owner: Owner): boolean {
  const onTarget = (): boolean => {
    switch (candidate.assignmentLevel) {
      case 'device': return candidate.targetId === at.deviceId;
      case 'device_group': return at.groupIds.has(candidate.targetId.toLowerCase());
      case 'site': return candidate.targetId === at.siteId;
      case 'organization': return candidate.targetId === owner.orgId;
      case 'partner': return owner.partnerId !== null && candidate.targetId === owner.partnerId;
      default: return false;
    }
  };
  return onTarget() && matchesRoleOsFilter(candidate, at);
}

/** The configuration policies that name the list after the write, and the link each has now. */
async function readFamily(tx: DefaultListTx, orgId: string) {
  // Found as ensureDefaultConfigPolicyLink finds it.
  const [root] = await tx.select({ id: configurationPolicies.id, parentId: configurationPolicies.parentPolicyId })
    .from(configurationPolicies)
    .where(and(
      eq(configurationPolicies.orgId, orgId),
      eq(configurationPolicies.name, DEFAULT_BLOCKLIST_CONFIG_NAME),
      eq(configurationPolicies.status, 'active'),
    ))
    .limit(1);
  if (!root) return { root: null, ids: new Set<string>() };
  const children = await tx.select({ id: configurationPolicies.id })
    .from(configurationPolicies)
    .leftJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy'),
    ))
    .where(and(
      eq(configurationPolicies.parentPolicyId, root.id),
      eq(configurationPolicies.status, 'active'),
      // No link in effect, or the parent's: a link of its own keeps the child on its policy.
      or(isNull(configPolicyEffectiveFeatureLinks.id), eq(configPolicyEffectiveFeatureLinks.inherited, true)),
    ));
  return { root, ids: new Set([root.id, ...children.map((child) => child.id)]) };
}

/** Each item by itself (the code sorts them; an item holds its own place), and the order within an item as it is. */
function contentMark(settings: unknown): unknown {
  const items = (settings as { items?: unknown } | null)?.items;
  return Array.isArray(items)
    ? { items: items.map((item) => JSON.stringify(item)), rest: JSON.stringify({ ...(settings as object), items: null }) }
    : JSON.stringify(settings ?? null);
}

/**
 * The links in effect of a configuration policy, its own and those of its
 * parent that it does not override: what a new assignment brings into force
 * beside the list. Read as assertAssignmentAllowed reads them for its checks.
 */
async function readCarriedLinks(tx: DefaultListTx, policy: { id: string; parentId: string | null }) {
  const { featureLinks: own, parentPolicy } = await policyWithParentLinks(tx, { id: policy.id, parentPolicyId: policy.parentId });
  const overridden = new Set(own.map((link) => link.featureType));
  const inherited = (parentPolicy?.featureLinks ?? []).filter((link) => !overridden.has(link.featureType));
  return [...own, ...inherited].map((link) => ({
    featureType: link.featureType, featurePolicyId: link.featurePolicyId, content: contentMark(link.inlineSettings),
  }));
}

/** Every assignment that reaches the organization and carries a software policy, now or after the write. */
async function readCandidates(tx: DefaultListTx, owner: Owner, family: ReadonlySet<string>): Promise<Candidate[]> {
  const { orgId, partnerId } = owner;
  const ofPartner = (column: typeof configurationPolicies.partnerId | typeof deviceGroups.partnerId) =>
    (partnerId ? [eq(column, partnerId)] : []);
  const at = (level: 'partner' | 'organization' | 'site' | 'device_group' | 'device', target: SQL) =>
    and(eq(configPolicyAssignments.level, level), target)!;
  const target = configPolicyAssignments.targetId;
  const rows = await tx.select({
    id: configPolicyAssignments.id,
    configPolicyId: configPolicyAssignments.configPolicyId,
    assignmentLevel: configPolicyAssignments.level,
    targetId: target,
    assignmentPriority: configPolicyAssignments.priority,
    assignmentCreatedAt: configPolicyAssignments.createdAt,
    roleFilter: configPolicyAssignments.roleFilter,
    osFilter: configPolicyAssignments.osFilter,
    linkId: configPolicyEffectiveFeatureLinks.id,
    policyId: configPolicyEffectiveFeatureLinks.featurePolicyId,
  })
    .from(configPolicyAssignments)
    .innerJoin(configurationPolicies, and(
      eq(configurationPolicies.id, configPolicyAssignments.configPolicyId),
      eq(configurationPolicies.status, 'active'),
      or(eq(configurationPolicies.orgId, orgId), ...ofPartner(configurationPolicies.partnerId)),
    ))
    .leftJoin(configPolicyEffectiveFeatureLinks, and(
      eq(configPolicyEffectiveFeatureLinks.configPolicyId, configurationPolicies.id),
      eq(configPolicyEffectiveFeatureLinks.featureType, 'software_policy'),
    ))
    .where(and(
      or(
        isNotNull(configPolicyEffectiveFeatureLinks.id),
        ...(family.size > 0 ? [inArray(configPolicyAssignments.configPolicyId, [...family])] : []),
      ),
      or(
        at('organization', eq(target, orgId)),
        ...(partnerId ? [at('partner', eq(target, partnerId))] : []),
        at('site', exists(tx.select({ one: sql`1` }).from(sites).where(and(eq(sites.id, target), eq(sites.orgId, orgId))))),
        at('device', exists(tx.select({ one: sql`1` }).from(devices).where(and(eq(devices.id, target), eq(devices.orgId, orgId))))),
        at('device_group', exists(tx.select({ one: sql`1` }).from(deviceGroups).where(and(
          eq(deviceGroups.id, target),
          or(eq(deviceGroups.orgId, orgId), ...ofPartner(deviceGroups.partnerId)),
        )))),
      ),
    ));
  return rows.map(({ linkId, ...row }) => ({ ...row, linked: linkId !== null, family: family.has(row.configPolicyId) }));
}

/**
 * True when the list decides after the write, where `winner` decides now and
 * `reaching` is every assignment that applies: the winner's own link changes to
 * the list, or an assignment that the write puts the list behind outranks it.
 */
function listDecidesAfter(
  winner: SoftwarePolicyWinner | Candidate | null, reaching: readonly Candidate[], familyIds: ReadonlySet<string>,
): boolean {
  if (winner && familyIds.has(winner.configPolicyId)) return true;
  return reaching.some((candidate) => candidate.family && (!winner || compareByHierarchy(candidate, winner) < 0));
}

/**
 * True when the list would newly decide some device that is not there yet, over
 * another policy or with stored rules. Two assignments make such a case: the
 * one that brings the list, and the one that decides now (or none). A place
 * that holds these two and as little else as possible shows it if any does: an
 * assignment that ranks below both changes neither answer. Any role and system
 * counts, and a site without an assignment: a new site has none.
 */
function holdsForFutureDevices(input: {
  candidates: readonly Candidate[]; owner: Owner; listId: string | null; bringsRules: boolean; familyIds: ReadonlySet<string>;
}): boolean {
  const { candidates, owner, listId, bringsRules, familyIds } = input;
  const general = candidates.filter((candidate) => candidate.assignmentLevel !== 'device');
  const newlyDecides = (at: Situation): boolean => {
    const reaching = general.filter((candidate) => reaches(candidate, at, owner));
    const winner = sortByHierarchy(reaching.filter((candidate) => candidate.linked))[0] ?? null;
    if (winner && listId !== null && winner.policyId === listId) return false;
    if (!winner && !bringsRules) return false;
    return listDecidesAfter(winner, reaching, familyIds);
  };

  for (const brings of general.filter((candidate) => candidate.family)) {
    for (const decides of [null, ...general.filter((candidate) => candidate.linked)]) {
      const pair = decides ? [brings, decides] : [brings];
      const pairSites = new Set(pair.flatMap((candidate) => (candidate.assignmentLevel === 'site' ? [candidate.targetId] : [])));
      if (pairSites.size > 1) continue;
      const groupIds = new Set(pair.flatMap((candidate) => (candidate.assignmentLevel === 'device_group' ? [candidate.targetId.toLowerCase()] : [])));
      const siteId = [...pairSites][0] ?? null;
      for (const deviceRole of DEVICE_ROLES) {
        for (const osType of OS_TYPES) {
          if (newlyDecides({ deviceId: null, siteId, groupIds, deviceRole, osType })) return true;
        }
      }
    }
  }
  return false;
}

/** The rules that start to work with the list: its denials, and its executable rules. An approval denies nothing. */
function storedRuleCount(list: DefaultListRow | null): number {
  if (!list || !list.isActive) return 0;
  const executable = (list.rules as { executable?: unknown } | null)?.executable;
  return readRuleList(list.rules, 'software').length
    + (list.mode === 'allowlist' ? readRuleList(list.rules, 'denied').length : 0)
    + (Array.isArray(executable) ? executable.length : 0);
}

/**
 * The rules that remove by themselves once the list is in force. With the
 * list-wide option that is every rule, so also those that this write adds.
 */
function removingRules({ list, action, titles }: ListTakeoverInput): SoftwareListTakeover['removing'] {
  if (!list) return { count: 0, rules: [] };
  const stored = readRuleList(list.rules, 'software');
  const added = titles.filter((title) => !stored.some((rule) => coversEveryVersion(rule, title)));
  // "Keep removing" switches the enforcement of the list on.
  const armed = rulesArmedForRemoval({
    ...list, rules: { ...(list.rules as object | null), software: [...added, ...stored] }, enforceMode: list.enforceMode || action === 'keep_removing',
  })
    .filter((rule) => typeof rule.name === 'string' && rule.name.trim() !== '' && !isProtectedSoftwareTitle(rule.name));
  const waitHours = readRemovalGracePeriodHours(list.remediationOptions);
  return {
    count: armed.length,
    rules: armed.slice(0, NAMED_RULES).map((rule) => ({
      name: String(rule.name), vendor: typeof rule.vendor === 'string' && rule.vendor.trim() !== '' ? rule.vendor : null, waitHours,
    })),
  };
}

/**
 * Each policy that loses devices, the one that loses most first. Named only
 * when it belongs to the organization or to its partner.
 */
async function describeDisplaced(
  tx: DefaultListTx, lost: ReadonlyMap<string | null, number>, owner: Owner,
): Promise<SoftwareListTakeover['displaced']> {
  const ids = [...lost.keys()].filter((id): id is string => id !== null);
  const rows = ids.length === 0 ? [] : await tx
    .select({ id: softwarePolicies.id, name: softwarePolicies.name, orgId: softwarePolicies.orgId, partnerId: softwarePolicies.partnerId })
    .from(softwarePolicies).where(inArray(softwarePolicies.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  // As softwarePolicyAccessCondition: an organization's own person opens no partner-wide policy.
  const hidesPartnerWide = getCurrentDbAccessContext()?.scope === 'organization';
  return [...lost]
    .map(([id, deviceCount]) => {
      const row = id ? byId.get(id) : undefined;
      const ownList = row?.orgId === owner.orgId;
      const ofPartner = !!row && row.orgId === null && owner.partnerId !== null && row.partnerId === owner.partnerId;
      const name = row && (ownList || (ofPartner && !hidesPartnerWide)) ? row.name : null;
      // A policy that is in force here and is not the organization's comes from above it.
      return { id: id ?? '', entry: { name, partnerWide: id !== null && !ownList, deviceCount } };
    })
    .sort((a, b) => b.entry.deviceCount - a.entry.deviceCount || (a.id < b.id ? -1 : 1))
    .map(({ entry }) => entry);
}

export async function readListTakeover(tx: DefaultListTx, input: ListTakeoverInput): Promise<ListTakeover> {
  const { orgId, action, titles, list } = input;
  const [org] = await tx.select({ partnerId: organizations.partnerId, type: organizations.type })
    .from(organizations).where(eq(organizations.id, orgId)).limit(1);
  // As the resolver: nothing partner-wide reaches a device in the partner's holding organization.
  const owner: Owner = { orgId, partnerId: isUnassignedPoolOrgType(org?.type) ? null : org?.partnerId ?? null };

  const family = await readFamily(tx, orgId);
  const stored = await readCandidates(tx, owner, family.ids);
  const orgDevices = await tx
    .select({ id: devices.id, siteId: devices.siteId, deviceRole: devices.deviceRole, osType: devices.osType })
    .from(devices)
    .where(and(eq(devices.orgId, orgId), eq(devices.isEphemeral, false), notParkedDeviceCondition()));

  const scan = createExecutionTargetScan();
  const groupIds = [...new Set(stored.flatMap((row) => (row.assignmentLevel === 'device_group' ? [row.targetId] : [])))];
  const members = groupIds.length > 0 ? await readExecutionGroupMembers(groupIds, { scan }) : { groups: [], refusedGroups: [] };
  const runningGroups = new Set(members.groups.map((group) => group.groupId.toLowerCase()));
  const groupsOfDevice = new Map<string, Set<string>>();
  for (const group of members.groups) {
    for (const id of group.deviceIds) {
      const own = groupsOfDevice.get(id) ?? new Set<string>();
      groupsOfDevice.set(id, own.add(group.groupId.toLowerCase()));
    }
  }

  const assignedToOrg = stored.some((row) => row.configPolicyId === family.root?.id && row.assignmentLevel === 'organization');
  const familyIds = new Set([...family.ids, NEW_ASSIGNMENT]);
  const candidates: Candidate[] = [
    ...stored.filter((row) => row.assignmentLevel !== 'device_group' || runningGroups.has(row.targetId.toLowerCase())),
    ...(assignedToOrg ? [] : [{
      id: NEW_ASSIGNMENT, configPolicyId: family.root?.id ?? NEW_ASSIGNMENT, assignmentLevel: 'organization', targetId: orgId,
      assignmentPriority: 0, assignmentCreatedAt: LAST, roleFilter: null, osFilter: null, linked: false, policyId: null, family: true,
    }]),
  ];

  // One class per set of assignments that reaches a device.
  const classes = new Map<string, { reaching: Candidate[]; deviceIds: string[] }>();
  for (const device of orgDevices) {
    const at = { ...device, deviceId: device.id, groupIds: groupsOfDevice.get(device.id) ?? new Set<string>() };
    const reaching = candidates.filter((candidate) => reaches(candidate, at, owner));
    const key = reaching.map((candidate) => candidate.id).sort().join(' ');
    const known = classes.get(key);
    if (known) known.deviceIds.push(device.id);
    else classes.set(key, { reaching, deviceIds: [device.id] });
  }
  const winners = await resolveSoftwarePolicyWinnersForDevices([...classes.values()].map((entry) => entry.deviceIds[0]!), { scan });

  const gained: Array<{ deviceId: string; decidedBy: { policyId: string | null; configPolicyId: string } | null }> = [];
  const lost = new Map<string | null, number>();
  for (const { reaching, deviceIds } of classes.values()) {
    const winner = winners.get(deviceIds[0]!) ?? null;
    if (winner && list && winner.featurePolicyId === list.id) continue;
    if (!listDecidesAfter(winner, reaching, familyIds)) continue;
    const decidedBy = winner ? { policyId: winner.featurePolicyId, configPolicyId: winner.configPolicyId } : null;
    gained.push(...deviceIds.map((deviceId) => ({ deviceId, decidedBy })));
    if (winner) lost.set(winner.featurePolicyId, (lost.get(winner.featurePolicyId) ?? 0) + deviceIds.length);
  }

  const rules = storedRuleCount(list);
  const futureDevices = holdsForFutureDevices({ candidates, owner, listId: list?.id ?? null, bringsRules: rules > 0, familyIds });
  if (lost.size === 0 && !(rules > 0 && gained.length > 0) && !futureDevices) return { ask: false };

  const [listState] = list ? await tx.select({ approvalGeneration: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.id, list.id)).limit(1) : [];
  // No clock, no count of devices that stay where they are: only what the question is about.
  const confirmCode = canonicalHash({
    orgId, action,
    titles: [...new Set(titles.map(titleKeyIdentity))],
    gained,
    list: list && {
      id: list.id, mode: list.mode, isActive: list.isActive, enforceMode: list.enforceMode,
      remediationOptions: list.remediationOptions, rules: list.rules, approvalGeneration: String(listState?.approvalGeneration ?? ''),
    },
    configPolicies: [...family.ids],
    carried: family.root && !assignedToOrg ? await readCarriedLinks(tx, family.root) : null,
    assignments: candidates
      .filter((row) => row.id !== NEW_ASSIGNMENT && (row.family || row.assignmentLevel !== 'device'))
      .map((row) => ({ ...row, assignmentCreatedAt: row.assignmentCreatedAt.toISOString() })),
  });
  return {
    ask: true,
    facts: {
      displaced: await describeDisplaced(tx, lost, { orgId, partnerId: org?.partnerId ?? null }),
      gainedDeviceCount: gained.length,
      futureDevices,
      storedRuleCount: rules,
      removing: removingRules(input),
    },
    confirmCode,
    gainedDeviceIds: gained.map((entry) => entry.deviceId).sort(),
  };
}
