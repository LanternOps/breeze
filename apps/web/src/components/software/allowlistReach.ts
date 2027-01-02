// #3381: what a default-deny software allowlist would do to devices, read when an
// action is about to put it in front of them.
import { fetchWithAuth } from '../../stores/auth';
import { fetchPolicyReach, dryRunAssignments } from '../configurationPolicies/appliesTo/appliesToApi';
import { saveReach, type ReachContext } from '../configurationPolicies/page/ReachLine';
import type { ApplyPayload } from '../configurationPolicies/appliesTo/appliesToDraft';

export type AllowlistRisk = {
  /** Enforced with automatic uninstall, or not known (a failed read counts as this). */
  uninstalls: boolean;
  /** The software policy could not be read. */
  unread: boolean;
  name: string | null;
  titles: number | null;
};

/** The devices an action would put the list in front of. `atLeast`: a lower bound. */
export type DeviceImpact = { count: number; atLeast: boolean };

const UNREAD: AllowlistRisk = { uninstalls: true, unread: true, name: null, titles: null };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

async function readData(url: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetchWithAuth(url);
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const data = isRecord(body) && isRecord(body.data) ? body.data : body;
    return isRecord(data) ? data : null;
  } catch {
    return null;
  }
}

/** null = no question to ask: a blocklist or audit policy, an inactive one, or an allowlist that allows unlisted software. */
export async function readAllowlistRisk(softwarePolicyId: string): Promise<AllowlistRisk | null> {
  const policy = await readData(`/software-policies/${softwarePolicyId}`);
  if (!policy || typeof policy.mode !== 'string') return UNREAD;
  const rules = isRecord(policy.rules) ? policy.rules : {};
  if (policy.mode !== 'allowlist' || rules.allowUnknown === true || policy.isActive === false) return null;
  const options = isRecord(policy.remediationOptions) ? policy.remediationOptions : {};
  return {
    uninstalls: policy.enforceMode === true && options.autoUninstall === true,
    unread: false,
    name: typeof policy.name === 'string' ? policy.name : null,
    titles: Array.isArray(rules.software) ? rules.software.length : null,
  };
}

const linkedSoftwarePolicy = (links: unknown): string | null => {
  if (!Array.isArray(links)) return null;
  const link = links.find((l) => isRecord(l) && l.featureType === 'software_policy');
  return isRecord(link) && typeof link.featurePolicyId === 'string' ? link.featurePolicyId : null;
};

/**
 * The software policy in effect on a Configuration Policy: its own link, else the
 * parent's. null = none; undefined = the policy could not be read.
 */
export async function readPolicySoftwareLink(policyId: string): Promise<string | null | undefined> {
  const policy = await readData(`/configuration-policies/${policyId}`);
  if (!policy || !Array.isArray(policy.featureLinks)) return undefined;
  const parent = isRecord(policy.parentPolicy) ? policy.parentPolicy : null;
  return linkedSoftwarePolicy(policy.featureLinks) ?? linkedSoftwarePolicy(parent?.featureLinks);
}

/** Devices targeted by the policy's own assignments. null = could not be read. */
export async function readDirectImpact(policyId: string): Promise<DeviceImpact | null> {
  try {
    const reach = await fetchPolicyReach(policyId);
    return reach ? { count: reach.direct, atLeast: reach.partial === true } : null;
  } catch {
    return null;
  }
}

/** Devices a feature save on the policy reaches, its children included. null = could not be read. */
export async function readSaveImpact(policyId: string, context: ReachContext): Promise<DeviceImpact | null> {
  try {
    const reach = await fetchPolicyReach(policyId);
    if (!reach) return null;
    const value = saveReach({ ...context, reach });
    return value ? { count: value.devices, atLeast: value.partial } : { count: 0, atLeast: reach.partial === true };
  } catch {
    return null;
  }
}

/** Devices an Apply of these targets would add. null = could not be read. */
export async function readAddedImpact(policyId: string, payload: ApplyPayload): Promise<DeviceImpact | null> {
  const outcome = await dryRunAssignments(policyId, payload);
  return outcome.ok ? { count: outcome.delta.added, atLeast: outcome.delta.partial === true } : null;
}
