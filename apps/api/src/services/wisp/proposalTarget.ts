/**
 * The device a Wisp proposal acts on (#12956, wave map C5).
 *
 * The target is never the model's to choose. It comes from the tool's own
 * device arguments, must be exactly one device, and that device must be in the
 * run's org and inside the grant's live site reach for that org. The
 * finalizer then passes `scope: { deviceId }` to `createActionIntent`, which
 * re-proves the org, that the arguments name that device, and the agent
 * guardrails with that device's site.
 */
import { eq } from 'drizzle-orm';
import type { WispProposalRefusalCode } from '@breeze/shared';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devices } from '../../db/schema/devices';
import { DEVICE_COMPLETE_TARGET_TOOLS } from '../actionIntents/intentApprovers';
import { aiTools } from '../aiTools';
import { ceilingSiteIdsForOrg, type GrantCeiling } from './grantAuthority';

export type ProposalTarget =
  | { kind: 'device'; deviceId: string; displayName: string }
  | { kind: 'none' } // the tool names no device argument
  | {
    kind: 'refused';
    code: Extract<WispProposalRefusalCode, 'target_unresolved' | 'target_indirect' | 'target_not_in_org' | 'target_outside_reach'>;
  };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The distinct device ids the tool's `deviceArgs` name, or `null` when any of
 * them holds something that is not a non-empty string or an array of them
 * (fail closed: a malformed argument is never read as "no device").
 */
function namedDeviceIds(deviceArgs: readonly string[], args: Record<string, unknown>): Set<string> | null {
  const ids = new Set<string>();
  for (const argName of deviceArgs) {
    const value = args[argName];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      if (!value) return null;
      ids.add(value);
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry !== 'string' || !entry) return null;
        ids.add(entry);
      }
    } else {
      return null;
    }
  }
  return ids;
}

export async function resolveProposalDeviceTarget(input: {
  toolName: string;
  args: Record<string, unknown>;
  orgId: string;          // the run's org, never the model's
  ceiling: GrantCeiling;  // the finalizer's live ceiling
}): Promise<ProposalTarget> {
  const deviceArgs = aiTools.get(input.toolName)?.deviceArgs ?? [];
  if (deviceArgs.length === 0) return { kind: 'none' };
  const ids = namedDeviceIds(deviceArgs, input.args);
  if (!ids) return { kind: 'refused', code: 'target_unresolved' };
  if (!DEVICE_COMPLETE_TARGET_TOOLS.has(input.toolName)) {
    // A call that names no device (a ticket action whose optional deviceId is
    // absent, a group-targeted call) has no device target to prove: no scope
    // is passed, and createActionIntent's agent guardrails refuse any mutating
    // call that is not device-bound (outside the guardrail's workspace-tool
    // exemption; stored as agent_policy_denied). A call
    // that does name devices on a tool outside the complete-target set is
    // refused here: assertArgsMatchScope only proves deviceId/deviceIds for
    // the complete-target tools, so such a scope would not be proved.
    return ids.size === 0 ? { kind: 'none' } : { kind: 'refused', code: 'target_indirect' };
  }
  if (ids.size !== 1) return { kind: 'refused', code: 'target_unresolved' };
  const [deviceId] = [...ids] as [string];
  // Not a uuid names no device; never hand it to the uuid column.
  if (!UUID_RE.test(deviceId)) return { kind: 'refused', code: 'target_not_in_org' };

  const device = await runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [row] = await db
        .select({
          id: devices.id,
          orgId: devices.orgId,
          siteId: devices.siteId,
          hostname: devices.hostname,
          displayName: devices.displayName,
        })
        .from(devices)
        .where(eq(devices.id, deviceId))
        .limit(1);
      return row ?? null;
    }),
  );
  // A missing device and another org's device are the same answer: no
  // cross-tenant existence oracle.
  if (!device || device.orgId !== input.orgId) return { kind: 'refused', code: 'target_not_in_org' };

  // Defence in depth: assessment admits no site-restricted org today, so this
  // is null for every assessed org (wave map C5).
  const sites = ceilingSiteIdsForOrg(input.ceiling, input.orgId);
  if (sites !== null && (!device.siteId || !sites.includes(device.siteId))) {
    return { kind: 'refused', code: 'target_outside_reach' };
  }

  return { kind: 'device', deviceId: device.id, displayName: device.displayName || device.hostname };
}
