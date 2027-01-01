/**
 * The removal preview (#8959 W3a): which devices a removal of one title would
 * reach, per organization, and which it skips and why. Read-only. The remove
 * route re-runs the same resolution on the ids the user confirmed, so what
 * runs is what was shown and can never widen.
 */
import { and, eq, inArray } from 'drizzle-orm';
import {
  SOFTWARE_REMOVAL_MAX_DEVICES,
  SOFTWARE_REMOVAL_SAMPLE_SIZE,
  type SoftwareRemovalPreview,
  type SoftwareRemovalPreviewOrg,
  type SoftwareRemovalSkipReason,
} from '@breeze/shared';
import { db } from '../../db';
import { organizations, softwarePolicies } from '../../db/schema';
import { defaultListsByMode, listForKeepRemoving, type DefaultListRow } from '../softwareInventoryDefaultLists';
import { getSoftwarePolicyCoverage } from '../softwarePolicyCoverage';
import { readSoftwarePolicyAutoUninstall } from '../softwarePolicyService';
import { isProtectedSoftwareTitle } from '../softwareProtectedTitles';
import {
  findOpenUninstalls,
  findManagedDevices,
  findPolicySkips,
  type PolicySkipReason,
} from './refusals';
import { loadRemovalCandidates, removalIdsInSites, type RemovalCandidate, type RemovalScope, type RemovalTitle } from './scope';

export interface RefusalSets {
  managed: Set<string>;
  policy: Map<string, PolicySkipReason>;
  alreadyQueued: Set<string>;
}

/**
 * One skip reason per device, the first that applies, in this order:
 * outside the caller's sites (a guard only: the candidate query already
 * limits a caller with a site ceiling to their sites), a protected title, decommissioned, managed, installed by policy or approved,
 * ambiguous, already queued. A device with no entry is removed.
 */
export function classifyCandidates(
  candidates: readonly RemovalCandidate[],
  refusals: RefusalSets,
  opts: { allowedSiteIds: string[] | null; protectedTitle: boolean },
): Map<string, SoftwareRemovalSkipReason> {
  const allowed = opts.allowedSiteIds ? new Set(opts.allowedSiteIds) : null;
  const out = new Map<string, SoftwareRemovalSkipReason>();
  for (const c of candidates) {
    let reason: SoftwareRemovalSkipReason | undefined;
    if (allowed && !allowed.has(c.siteId)) reason = 'outside_sites';
    else if (opts.protectedTitle) reason = 'protected';
    else if (c.status === 'decommissioned') reason = 'decommissioned';
    else if (refusals.managed.has(c.deviceId)) reason = 'managed';
    else if (refusals.policy.has(c.deviceId)) reason = refusals.policy.get(c.deviceId);
    else if (c.ambiguous) reason = 'ambiguous';
    else if (refusals.alreadyQueued.has(c.deviceId)) reason = 'already_queued';
    if (reason) out.set(c.deviceId, reason);
  }
  return out;
}

export interface ResolvedRemoval {
  /** Device → why it is not removed. A device with no entry is removed. */
  skips: Map<string, SoftwareRemovalSkipReason>;
  /** Device → the held automatic uninstalls of the title that removing it replaces (#14841); may name skipped devices. */
  held: Map<string, string[]>;
}

/**
 * Reads the refusal sets and classifies. The batched refusal reads run only
 * for devices still in play (in the caller's sites, not decommissioned), and
 * not at all for a protected title. `lock` is the removal's own read
 * (`findOpenUninstalls`); the preview takes no lock.
 */
export async function resolveSkips(
  candidates: readonly RemovalCandidate[],
  title: RemovalTitle,
  allowedSiteIds: string[] | null,
  opts: { lock: boolean },
): Promise<ResolvedRemoval> {
  const protectedTitle = isProtectedSoftwareTitle(title.name);
  const refusals: RefusalSets = { managed: new Set(), policy: new Map(), alreadyQueued: new Set() };
  let held = new Map<string, string[]>();
  if (!protectedTitle) {
    const precheck = classifyCandidates(candidates, refusals, { allowedSiteIds, protectedTitle: false });
    const inPlay = candidates.filter((c) => {
      const reason = precheck.get(c.deviceId);
      return reason !== 'outside_sites' && reason !== 'decommissioned';
    });
    // Sequential on purpose: these share the request's connection.
    refusals.managed = await findManagedDevices(inPlay);
    refusals.policy = await findPolicySkips(inPlay.filter((c) => !refusals.managed.has(c.deviceId)));
    const open = await findOpenUninstalls(inPlay, title.name, opts);
    refusals.alreadyQueued = open.alreadyQueued;
    held = open.held;
  }
  return { skips: classifyCandidates(candidates, refusals, { allowedSiteIds, protectedTitle }), held };
}

const byHostname = (a: RemovalCandidate, b: RemovalCandidate) =>
  a.hostname.localeCompare(b.hostname) || a.deviceId.localeCompare(b.deviceId);

/**
 * Groups classified candidates by organization (ordered by name), caps the
 * removable devices at `SOFTWARE_REMOVAL_MAX_DEVICES` across the whole
 * preview, and counts the rest. Pure.
 */
export function assemblePreview(
  candidates: readonly RemovalCandidate[],
  skips: ReadonlyMap<string, SoftwareRemovalSkipReason>,
  orgNames: ReadonlyMap<string, string>,
  held: ReadonlyMap<string, readonly string[]> = new Map(),
): SoftwareRemovalPreview {
  const byOrg = new Map<string, RemovalCandidate[]>();
  for (const c of candidates) {
    const list = byOrg.get(c.orgId) ?? [];
    list.push(c);
    byOrg.set(c.orgId, list);
  }
  const orgIds = [...byOrg.keys()].sort((a, b) =>
    (orgNames.get(a) ?? '').localeCompare(orgNames.get(b) ?? '') || a.localeCompare(b));

  let remaining = SOFTWARE_REMOVAL_MAX_DEVICES;
  let totalDevices = 0;
  const orgs: SoftwareRemovalPreviewOrg[] = [];
  for (const orgId of orgIds) {
    const list = byOrg.get(orgId)!.slice().sort(byHostname);
    const skipped: Partial<Record<SoftwareRemovalSkipReason, number>> = {};
    const removable: RemovalCandidate[] = [];
    for (const c of list) {
      const reason = skips.get(c.deviceId);
      if (reason) skipped[reason] = (skipped[reason] ?? 0) + 1;
      else removable.push(c);
    }
    const taken = removable.slice(0, Math.max(remaining, 0));
    remaining -= taken.length;
    totalDevices += removable.length;
    orgs.push({
      orgId,
      orgName: orgNames.get(orgId) ?? '',
      deviceIds: taken.map((c) => c.deviceId),
      versionsByDevice: Object.fromEntries(taken.map((c) => [c.deviceId, c.versions])),
      totalDevices: removable.length,
      capped: taken.length < removable.length,
      offlineCount: removable.filter((c) => c.status === 'offline').length,
      samples: taken.slice(0, SOFTWARE_REMOVAL_SAMPLE_SIZE).map((c) => ({ deviceId: c.deviceId, hostname: c.hostname })),
      skipped,
      replacesWaiting: taken.filter((c) => held.has(c.deviceId)).length,
    });
  }
  return { orgs, totalDevices, capped: totalDevices > SOFTWARE_REMOVAL_MAX_DEVICES };
}

async function loadOrgNames(orgIds: readonly string[]): Promise<Map<string, string>> {
  if (orgIds.length === 0) return new Map();
  const rows = await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(inArray(organizations.id, [...orgIds]));
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * What "keep removing" would cover in one organization: the devices among
 * the removable ones that the default list which would hold the flag governs
 * (`lists` names it when that is the Default Allowlist), the policies that
 * govern the rest, and whether that list already uninstalls everything that it
 * denies. Beside a Default Blocklist that gets the flag, an active Default
 * Allowlist denies the title too and does not remove it: it is always among the
 * other policies with the devices that it decides, assigned to the Blocklist or not.
 */
async function keepRemovingCoverage(
  orgId: string,
  deviceIds: readonly string[],
): Promise<NonNullable<SoftwareRemovalPreviewOrg['keepRemovingCoverage']>> {
  const nothing = { governedByDefaultBlocklist: 0, otherPolicies: [], autoUninstallAlreadyOn: false };
  if (deviceIds.length === 0) return nothing;
  const rows = await db
    .select({
      id: softwarePolicies.id,
      name: softwarePolicies.name,
      mode: softwarePolicies.mode,
      isActive: softwarePolicies.isActive,
      enforceMode: softwarePolicies.enforceMode,
      remediationOptions: softwarePolicies.remediationOptions,
      rules: softwarePolicies.rules,
      createdAt: softwarePolicies.createdAt,
    })
    .from(softwarePolicies)
    .where(and(eq(softwarePolicies.orgId, orgId), defaultListsByMode()));
  // The oldest of a name first, as the write finds them.
  const lists = rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1)) as DefaultListRow[];
  const list = await listForKeepRemoving(orgId, lists);
  if (!list) return nothing;
  const coverage = await getSoftwarePolicyCoverage(list.id, { restrictToDeviceIds: deviceIds });
  const otherPolicies = coverage.overriddenBy
    .filter((p) => p.policyId !== null)
    .map((p) => ({ id: p.policyId!, name: p.name ?? '', devices: p.deviceCount }));
  const allowlist = list.mode === 'allowlist' ? undefined : lists.find((row) => row.mode === 'allowlist' && row.isActive);
  if (allowlist) {
    const { appliesToDeviceCount: devices } = await getSoftwarePolicyCoverage(allowlist.id, { restrictToDeviceIds: deviceIds });
    const entry = otherPolicies.find((p) => p.id === allowlist.id);
    if (entry) entry.devices = devices;
    else if (devices > 0) otherPolicies.push({ id: allowlist.id, name: allowlist.name, devices });
  }
  return {
    governedByDefaultBlocklist: coverage.appliesToDeviceCount,
    otherPolicies,
    autoUninstallAlreadyOn: readSoftwarePolicyAutoUninstall(list.remediationOptions),
    ...(list.mode === 'allowlist' ? { lists: [list.name] } : {}),
  };
}

/**
 * The posted ids no organization line lists: outside the caller's sites (the
 * remove route refuses those) or in reach without the title (it drops those).
 */
async function describeUnlisted(
  scope: RemovalScope,
  deviceIds: readonly string[],
  candidates: readonly RemovalCandidate[],
): Promise<NonNullable<SoftwareRemovalPreview['selection']>> {
  const listed = new Set(candidates.map((c) => c.deviceId));
  const unlisted = deviceIds.filter((id) => !listed.has(id));
  const inSites = unlisted.length > 0 ? await removalIdsInSites(scope, unlisted) : null;
  const outside = inSites ? unlisted.filter((id) => !inSites.has(id)).length : 0;
  return {
    skipped: outside > 0 ? { outside_sites: outside } : {},
    dropped: unlisted.length - outside,
  };
}

export async function buildRemovalPreview(params: {
  scope: RemovalScope;
  title: RemovalTitle;
  /**
   * Set when the caller asked for one organization; only then is keep-removing
   * coverage computed, and never for a caller limited to some sites or to exact
   * devices (`scope.orgWideGovernance`), whom /keep-removing and
   * remove-with-keepRemoving refuse, nor under one site (#14786): keep
   * removing is an organization-level setting.
   */
  orgId?: string;
  /**
   * The devices the person ticked (#14757): the preview answers for exactly
   * these, and says how many of them it lists nowhere (`selection`).
   */
  deviceIds?: readonly string[];
}): Promise<SoftwareRemovalPreview> {
  const { scope, title, deviceIds } = params;
  if (scope.allowedSiteIds && scope.allowedSiteIds.length === 0) {
    return {
      orgs: [],
      totalDevices: 0,
      capped: false,
      ...(deviceIds ? { selection: { skipped: { outside_sites: deviceIds.length }, dropped: 0 } } : {}),
    };
  }
  const candidates = await loadRemovalCandidates(scope, title, deviceIds ? { deviceIds } : {});
  const { skips, held } = await resolveSkips(candidates, title, scope.allowedSiteIds, { lock: false });
  const orgNames = await loadOrgNames(Array.from(new Set(candidates.map((c) => c.orgId))));
  const preview = assemblePreview(candidates, skips, orgNames, held);
  if (deviceIds) preview.selection = await describeUnlisted(scope, deviceIds, candidates);

  if (params.orgId && scope.allowedSiteIds === null && scope.orgWideGovernance) {
    const org = preview.orgs.find((o) => o.orgId === params.orgId);
    if (org) {
      const removable = candidates.filter((c) => c.orgId === params.orgId && !skips.has(c.deviceId)).map((c) => c.deviceId);
      org.keepRemovingCoverage = await keepRemovingCoverage(params.orgId, removable);
    }
  }
  return preview;
}
