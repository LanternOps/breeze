/**
 * The reasons a device with the title is not removed (#8959 W3a). Each
 * function reads the whole candidate set in a fixed number of batched
 * queries, never one query per device, and runs in the request's DB context.
 *
 *  - managed: a policy generated from a Security Agents link installs the
 *    title on that device (#6960); removing it would fight the config policy.
 *  - approved / installed_by_policy: the device's governing software policy
 *    is an allowlist that lists the title (installed_by_policy when that
 *    policy also installs it), or the organization's Default Allowlist lists
 *    it. Install and uninstall must never alternate on one device.
 *  - already_queued: an uninstall of that name and version is already pending
 *    or sent to the device, from any source, unless it is an automatic one a
 *    maintenance window holds: a person's removal replaces that (#14841).
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import { deviceCommands, devices, organizations, softwarePolicies } from '../../db/schema';
import type { SoftwarePolicyRuleDefinition } from '../../db/schema';
import { CommandTypes } from '../commandQueue';
import {
  resolveSecurityAgentsLinksForDevices,
  resolveSoftwarePolicyWinnersForDevices,
} from '../featureConfigResolver';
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
  remediationOptions: unknown;
  rules: SoftwarePolicyRuleDefinition[];
};

/** The rules of `policy` that match one of the device's rows for the title. */
function matchingRules(policy: PolicyRow, candidate: RemovalCandidate): SoftwarePolicyRuleDefinition[] {
  return policy.rules.filter((rule) => candidate.rows.some((row) => matchesSoftwareRule(row, rule)));
}

/**
 * Active policies that can reach the candidates' organizations (owned by one
 * of them, or partner-wide for their partner) and have at least one rule that
 * matches one candidate. Read under RLS, as the caller sees them.
 */
async function loadMatchingPolicies(
  candidates: readonly RemovalCandidate[],
  filter: 'allowlist' | 'managed',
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
      managedByLinkId: softwarePolicies.managedByLinkId,
      remediationOptions: softwarePolicies.remediationOptions,
      rules: softwarePolicies.rules,
    })
    .from(softwarePolicies)
    .where(and(
      eq(softwarePolicies.isActive, true),
      filter === 'managed' ? isNotNull(softwarePolicies.managedByLinkId) : eq(softwarePolicies.mode, 'allowlist'),
      ownership,
    ));

  const policies = rows.map((row) => ({ ...row, rules: normalizeSoftwarePolicyRules(row.rules).software }));
  return policies.filter((policy) => candidates.some((c) => matchingRules(policy, c).length > 0));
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

/**
 * Devices an allowlist keeps the title on: the device's governing software
 * policy lists it (installed_by_policy when that policy has autoInstall and
 * the matching rule names a catalog item to install), or the organization's
 * Default Allowlist lists it.
 */
export async function findPolicySkips(candidates: readonly RemovalCandidate[]): Promise<Map<string, PolicySkipReason>> {
  const skips = new Map<string, PolicySkipReason>();
  if (candidates.length === 0) return skips;
  const policies = (await loadMatchingPolicies(candidates, 'allowlist')).filter((p) => p.managedByLinkId === null);
  if (policies.length === 0) return skips;

  const defaultAllowlistByOrg = new Map<string, PolicyRow>();
  for (const policy of policies) {
    if (policy.orgId && policy.name === 'Default Allowlist') defaultAllowlistByOrg.set(policy.orgId, policy);
  }
  const byId = new Map(policies.map((p) => [p.id, p]));

  const winners = await resolveSoftwarePolicyWinnersForDevices(candidates.map((c) => c.deviceId));
  for (const candidate of candidates) {
    const winnerId = winners.get(candidate.deviceId)?.featurePolicyId ?? null;
    const governing = winnerId ? byId.get(winnerId) : undefined;
    const rules = governing ? matchingRules(governing, candidate) : [];
    if (governing && rules.length > 0) {
      const installs = readSoftwarePolicyAutoInstall(governing.remediationOptions) && rules.some((rule) => !!rule.catalogId);
      skips.set(candidate.deviceId, installs ? 'installed_by_policy' : 'approved');
      continue;
    }
    const defaultAllowlist = defaultAllowlistByOrg.get(candidate.orgId);
    if (defaultAllowlist && matchingRules(defaultAllowlist, candidate).length > 0) {
      skips.set(candidate.deviceId, 'approved');
    }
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
