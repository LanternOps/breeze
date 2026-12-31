/**
 * The reasons a device with the title is not removed (#8959 W3a). Each
 * function reads the whole candidate set in a fixed number of batched
 * queries, never one query per device, and runs in the request's DB context.
 *
 *  - managed: a policy generated from a Security Agents link installs the
 *    title on that device (#6960); removing it would fight the config policy.
 *  - approved / installed_by_policy: the device's governing software policy
 *    allows the title (installed_by_policy when that policy also installs it),
 *    or an active default list of the organization does. Install and uninstall
 *    must never alternate on one device. A denial is asked before an approval:
 *    an approved title that a wildcard denies is removed.
 *  - already_queued: an uninstall of that name and version is already pending
 *    or sent to the device, from any source, unless it is an automatic one a
 *    maintenance window holds: a person's removal replaces that (#14841).
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import { deviceCommands, devices, organizations, softwarePolicies } from '../../db/schema';
import type { SoftwarePolicyRuleDefinition } from '../../db/schema';
import { DEFAULT_ALLOWLIST_NAME, DEFAULT_BLOCKLIST_NAME } from '../softwareInventoryDefaultLists';
import { CommandTypes } from '../commandQueue';
import {
  resolveSecurityAgentsLinksForDevices,
  resolveSoftwarePolicyWinnersForDevices,
} from '../featureConfigResolver';
import { SOFTWARE_RULE_LISTS, type SoftwareRuleList } from '@breeze/shared';
import {
  matchesSoftwareRule,
  normalizeSoftwarePolicyRules,
  readSoftwarePolicyAutoInstall,
} from '../softwarePolicyService';
import { heldAutomaticUninstalls } from '../softwareUninstallClaimHold';
import type { RemovalCandidate } from './scope';

const CHUNK = 500;

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

type PolicyRow = {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  name: string;
  managedByLinkId: string | null;
  mode: string;
  remediationOptions: unknown;
  rules: Record<SoftwareRuleList, SoftwarePolicyRuleDefinition[]>;
};

/** The rules of one list of `policy` that match one of the device's rows for the title. */
function matchingRules(policy: PolicyRow, candidate: RemovalCandidate, list: SoftwareRuleList = 'software'): SoftwarePolicyRuleDefinition[] {
  return policy.rules[list].filter((rule) => candidate.rows.some((row) => matchesSoftwareRule(row, rule)));
}

/**
 * Active policies that can reach the candidates' organizations (owned by one
 * of them, or partner-wide for their partner) and have at least one rule that
 * matches one candidate. Read under RLS, as the caller sees them.
 */
async function loadMatchingPolicies(
  candidates: readonly RemovalCandidate[],
  filter: 'lists' | 'managed',
): Promise<PolicyRow[]> {
  const orgIds = Array.from(new Set(candidates.map((c) => c.orgId)));
  const orgRows = await db
    .select({ id: organizations.id, partnerId: organizations.partnerId })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));
  const partnerIds = Array.from(new Set(orgRows.map((r) => r.partnerId).filter((id): id is string => !!id)));

  const ownership = partnerIds.length > 0
    ? or(inArray(softwarePolicies.orgId, orgIds), and(isNull(softwarePolicies.orgId), inArray(softwarePolicies.partnerId, partnerIds)))
    : inArray(softwarePolicies.orgId, orgIds);

  const rows = await db
    .select({
      id: softwarePolicies.id,
      orgId: softwarePolicies.orgId,
      partnerId: softwarePolicies.partnerId,
      name: softwarePolicies.name,
      mode: softwarePolicies.mode,
      managedByLinkId: softwarePolicies.managedByLinkId,
      remediationOptions: softwarePolicies.remediationOptions,
      rules: softwarePolicies.rules,
    })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.isActive, true),
      filter === 'managed' ? isNotNull(softwarePolicies.managedByLinkId) : and(
        isNull(softwarePolicies.managedByLinkId),
        inArray(softwarePolicies.mode, ['allowlist', 'blocklist']),
      ),
      ownership,
    ));

  const policies = rows.map((row) => {
    const { software, approved = [], denied = [] } = normalizeSoftwarePolicyRules(row.rules);
    return { ...row, rules: { software, approved, denied } };
  });
  return policies.filter((policy) => candidates.some((c) =>
    SOFTWARE_RULE_LISTS.some((list) => matchingRules(policy, c, list).length > 0)));
}

/** Devices where a Security Agents generated policy installs the title. */
export async function findManagedDevices(candidates: readonly RemovalCandidate[]): Promise<Set<string>> {
  const managed = new Set<string>();
  if (candidates.length === 0) return managed;
  const policies = await loadMatchingPolicies(candidates, 'managed');
  if (policies.length === 0) return managed;

  const byLink = new Map<string, PolicyRow[]>();
  for (const policy of policies) {
    const list = byLink.get(policy.managedByLinkId!) ?? [];
    list.push(policy);
    byLink.set(policy.managedByLinkId!, list);
  }
  const winners = await resolveSecurityAgentsLinksForDevices(candidates.map((c) => c.deviceId));
  for (const candidate of candidates) {
    const linkId = winners.get(candidate.deviceId);
    if (!linkId) continue;
    if ((byLink.get(linkId) ?? []).some((policy) => matchingRules(policy, candidate).length > 0)) {
      managed.add(candidate.deviceId);
    }
  }
  return managed;
}

export type PolicySkipReason = 'approved' | 'installed_by_policy';

/** What one policy says about the title on the device. A denial is asked before an approval; null: it names the title in no list. */
function policyAnswer(policy: PolicyRow, candidate: RemovalCandidate): 'denied' | PolicySkipReason | null {
  const allowlist = policy.mode === 'allowlist';
  if (matchingRules(policy, candidate, allowlist ? 'denied' : 'software').length > 0) return 'denied';
  const approvals = matchingRules(policy, candidate, allowlist ? 'software' : 'approved');
  if (approvals.length === 0) return null;
  return allowlist && readSoftwarePolicyAutoInstall(policy.remediationOptions) && approvals.some((rule) => !!rule.catalogId)
    ? 'installed_by_policy' : 'approved';
}

/** An active default list of an organization, as the inventory writes it. */
const isDefaultList = (policy: PolicyRow) => policy.orgId !== null && (
  (policy.mode === 'allowlist' && policy.name === DEFAULT_ALLOWLIST_NAME)
  || (policy.mode === 'blocklist' && policy.name === DEFAULT_BLOCKLIST_NAME));

/**
 * Devices a policy keeps the title on. The device's governing software policy
 * answers first: `installed_by_policy` when it has autoInstall and the matching
 * rule names a catalog item to install. Where it says nothing, or is a default
 * list itself, the organization's active default lists answer together, whatever
 * policy governs the device, and a denial on either comes before an approval on
 * the other.
 */
export async function findPolicySkips(candidates: readonly RemovalCandidate[]): Promise<Map<string, PolicySkipReason>> {
  const skips = new Map<string, PolicySkipReason>();
  if (candidates.length === 0) return skips;
  const policies = await loadMatchingPolicies(candidates, 'lists');
  if (policies.length === 0) return skips;

  const defaultsByOrg = new Map<string, PolicyRow[]>();
  for (const policy of policies.filter(isDefaultList)) {
    defaultsByOrg.set(policy.orgId!, [...(defaultsByOrg.get(policy.orgId!) ?? []), policy]);
  }
  const byId = new Map(policies.map((p) => [p.id, p]));

  const skipOf = (governing: PolicyRow | undefined, candidate: RemovalCandidate): PolicySkipReason | null => {
    const answer = governing ? policyAnswer(governing, candidate) : null;
    if (answer === 'denied') return null;
    if (governing && answer && (answer === 'installed_by_policy' || !isDefaultList(governing))) return answer;
    const answers = (defaultsByOrg.get(candidate.orgId) ?? []).map((policy) => policyAnswer(policy, candidate));
    return !answers.includes('denied') && answers.some((a) => a !== null) ? 'approved' : null;
  };

  // Each installed version on its own: a removal takes every version, so one that stays keeps the device out.
  const versionsOf = (candidate: RemovalCandidate) => candidate.rows.map((row) => ({ ...candidate, rows: [row] }));
  // The governing policy is read device by device, so only where a policy approves the title: nothing else is a skip.
  const approvedSomewhere = candidates.filter((candidate) => versionsOf(candidate).some((version) => policies.some((policy) => {
    const answer = policyAnswer(policy, version);
    return answer !== null && answer !== 'denied';
  })));
  if (approvedSomewhere.length === 0) return skips;
  const winners = await resolveSoftwarePolicyWinnersForDevices(approvedSomewhere.map((c) => c.deviceId));
  for (const candidate of approvedSomewhere) {
    const winnerId = winners.get(candidate.deviceId)?.featurePolicyId ?? null;
    const governing = winnerId ? byId.get(winnerId) : undefined;
    const reasons = versionsOf(candidate).map((version) => skipOf(governing, version));
    const reason = reasons.includes('installed_by_policy') ? 'installed_by_policy' : reasons.find((r) => r !== null);
    if (reason) skips.set(candidate.deviceId, reason);
  }
  return skips;
}

export interface OpenUninstalls {
  /** Devices already being removed: an open uninstall that a person's removal does not replace. */
  alreadyQueued: Set<string>;
  /** Per device not already being removed: its automatic uninstalls of the title that a maintenance window holds (#14841). */
  held: Map<string, string[]>;
}

/**
 * The open uninstalls of the title on the candidates, from any source (a
 * removal run, a policy, the device tab). A queued uninstall pinned to a
 * version the device no longer reports does not count as being removed.
 *
 * An automatic uninstall that is still pending and held by a maintenance
 * window (the claim path's own answer, `heldAutomaticUninstalls`) does not
 * count either: a person's removal replaces it. One already sent does.
 *
 * With `lock` (the removal itself) the pending automatic rows are locked
 * first, until the caller's transaction ends. The devices come before them, in
 * the mode the later command insert takes: an organization move, a purge and a
 * deletion lock the device first and its commands after. A claim skips a locked row, and
 * a claim that came first makes this wait and then read the row as sent, so
 * an uninstall is either replaced or delivered, never both. Only a row locked
 * here can be replaced: one queued in between counts as being removed.
 */
export async function findOpenUninstalls(
  candidates: readonly RemovalCandidate[],
  name: string,
  opts: { lock: boolean },
): Promise<OpenUninstalls> {
  const out: OpenUninstalls = { alreadyQueued: new Set(), held: new Map() };
  const byId = new Map(candidates.map((c) => [c.deviceId, c]));
  // Every device before any command, in one order.
  if (opts.lock) {
    for (const ids of chunks([...byId.keys()].sort())) {
      await db.select({ id: devices.id }).from(devices).where(inArray(devices.id, ids)).orderBy(devices.id).for('key share');
    }
  }
  for (const ids of chunks([...byId.keys()].sort())) {
    const ofTitle = and(
      inArray(deviceCommands.deviceId, ids),
      eq(deviceCommands.type, CommandTypes.SOFTWARE_UNINSTALL),
      sql`lower(${deviceCommands.payload} ->> 'name') = lower(${name})`,
    );
    const locked = opts.lock
      ? new Set((await db
        .select({ id: deviceCommands.id })
        .from(deviceCommands)
        .where(and(
          ofTitle,
          eq(deviceCommands.status, 'pending'),
          isNull(deviceCommands.createdBy),
          sql`${deviceCommands.payload} ->> 'source' = 'software_policy'`,
        ))
        .orderBy(deviceCommands.id)
        .for('update')).map((row) => row.id))
      : null;
    const rows = await db
      .select({
        id: deviceCommands.id,
        deviceId: deviceCommands.deviceId,
        type: deviceCommands.type,
        status: deviceCommands.status,
        payload: deviceCommands.payload,
        createdBy: deviceCommands.createdBy,
        submittedOrgId: deviceCommands.submittedOrgId,
      })
      .from(deviceCommands)
      .where(and(ofTitle, inArray(deviceCommands.status, ['pending', 'sent'])));
    const held = await heldAutomaticUninstalls(rows.filter((row) =>
      row.status === 'pending'
      && (!locked || locked.has(row.id))
      && (row.submittedOrgId === null || row.submittedOrgId === byId.get(row.deviceId)?.orgId)));
    for (const row of rows) {
      const candidate = byId.get(row.deviceId);
      if (!candidate) continue;
      if (held.has(row.id)) {
        out.held.set(row.deviceId, [...(out.held.get(row.deviceId) ?? []), row.id]);
        continue;
      }
      const version = (row.payload as Record<string, unknown> | null)?.version;
      if (typeof version !== 'string' || version === '' || candidate.versions.length === 0 || candidate.versions.includes(version)) {
        out.alreadyQueued.add(row.deviceId);
      }
    }
  }
  for (const deviceId of out.alreadyQueued) out.held.delete(deviceId);
  return out;
}
