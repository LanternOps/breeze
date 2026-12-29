import { eq } from 'drizzle-orm';
import { db } from '../db';
import { pamOrgConfig } from '../db/schema';
import { PAM_DEFAULTS, parsePamSettings } from '../routes/agents/pamSettings';
import type { ApplicabilityRule, DevicePolicySet } from './devicePolicySet';
import { loadDevicePolicySets, POLICY_SET_BATCH_SIZE } from './devicePolicySetBatch';
import { executionCandidatesWithLink, primeExecutionGroups } from './executionGatedAssignments';

export interface UacInterceptionCount {
  /** Windows devices asked; no other system has UAC. */
  windowsDevices: number;
  /** Of those, the ones the configuration policies (or the fallback) turn it on for. */
  enabledDevices: number;
}

/** PAM's own rule, as in `resolveDevicePamSettings` (routes/agents/helpers.ts). */
const PAM_APPLICABILITY: ApplicabilityRule = { ownership: 'orgOrPartner', partnerTarget: 'partner', roleOs: 'none' };

/** The nearest level wins, as in the resolver. */
const LEVEL_PRIORITY: Record<string, number> = { device: 5, device_group: 4, site: 3, organization: 2, partner: 1 };

/** What the nearest PAM policy says, or null when no policy decides. */
async function policyAnswer(set: DevicePolicySet): Promise<boolean | null> {
  const [nearest] = (await executionCandidatesWithLink(set, 'pam', PAM_APPLICABILITY)).sort((a, b) =>
    (LEVEL_PRIORITY[b.candidate.level] ?? 0) - (LEVEL_PRIORITY[a.candidate.level] ?? 0)
    || a.candidate.priority - b.candidate.priority);
  return nearest?.link.inlineSettings ? parsePamSettings(nearest.link.inlineSettings).uacInterceptionEnabled : null;
}

/** The organization's own setting, for a device that no policy decides. */
async function organizationAnswer(orgId: string): Promise<boolean> {
  const [config] = await db
    .select({ enabled: pamOrgConfig.uacInterceptionEnabled })
    .from(pamOrgConfig)
    .where(eq(pamOrgConfig.orgId, orgId))
    .limit(1);
  return config?.enabled ?? PAM_DEFAULTS.uacInterceptionEnabled;
}

/**
 * How many Windows devices have UAC interception on: configuration policy
 * first, then the organization's own PAM setting, the answer that the heartbeat
 * gives the agent. The policies are read once for each batch of devices. The
 * heartbeat's builder is not called: its module is too large for the workers
 * that render a report, so uacInterceptionCount.integration.test.ts compares
 * the two device by device. Runs in the caller's context.
 */
export async function countUacInterception(
  orgId: string,
  devices: ReadonlyArray<{ id: string; osType: string | null }>,
): Promise<UacInterceptionCount> {
  const ids = devices.filter((device) => device.osType === 'windows').map((device) => device.id);
  if (ids.length === 0) return { windowsDevices: 0, enabledDevices: 0 };
  const byOrganization = await organizationAnswer(orgId);
  let enabledDevices = 0;
  for (let i = 0; i < ids.length; i += POLICY_SET_BATCH_SIZE) {
    const sets = [...(await loadDevicePolicySets(ids.slice(i, i + POLICY_SET_BATCH_SIZE), ['pam'])).values()];
    // The device groups that a policy names, judged for the whole batch in one read.
    await primeExecutionGroups(sets);
    for (const set of sets) {
      if ((await policyAnswer(set)) ?? byOrganization) enabledDevices += 1;
    }
  }
  return { windowsDevices: ids.length, enabledDevices };
}
