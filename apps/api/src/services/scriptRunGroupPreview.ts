/**
 * What a script run on saved device groups takes, before it runs and at the
 * moment it is asked for.
 *
 *  - `previewScriptRunGroups` answers `POST /scripts/group-target/preview`: the
 *    run's own resolution (`resolveScriptRunTargets`, with the same access
 *    checks), worded as numbers per group and per organization, with what each
 *    group leaves out and why (`summarizeGroupExecution`, the group list's
 *    summary, so a person reads the same reason in both places).
 *  - `scriptRunConfirmationChange` compares the devices a run resolved with the
 *    preview the person confirmed. The route refuses the run with the present
 *    preview when they differ, and dispatches the compared devices otherwise.
 *
 * The digest stands for the run's devices, each with its organization, and for
 * each group whether it is a target and its number of devices: what the
 * confirmation dialog shows. A device waiting for a person's admission changes
 * neither the run nor the digest.
 *
 * Both run in the caller's DB context and write nothing but the judge's own
 * record of a refused group.
 */
import { createHash } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import type { GroupExecutionSummary, ScriptRunGroupPreview } from '@breeze/shared';
import { db } from '../db';
import { devices } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { createExecutionTargetScan, type ExecutionTargetScan } from './executionTargetGating';
import { summarizeGroupExecution } from './groupExecutionSummary';
import type { UserPermissions } from './permissions';
import {
  MAX_SCRIPT_RUN_TARGETS,
  resolveScriptRunTargets,
  scriptRunPartnerGroupAccess,
  type ResolvedScriptRunGroup,
  type ResolveScriptRunTargetsResult,
  type ScriptRunGroupTarget,
} from './scriptRunTargets';

type Refusal = Extract<ResolveScriptRunTargetsResult, { ok: false }>;

/** A resolution that answers a number: a run, or one with no device or too many. */
export type CountedResolution =
  | Extract<ResolveScriptRunTargetsResult, { ok: true }>
  | (Refusal & { code: 'NO_TARGETS' | 'TOO_MANY_TARGETS' });

export type ScriptRunConfirmation = { confirmedCount?: number; previewDigest?: string };

type Caller = { auth: AuthContext; permissions: UserPermissions | undefined };

/** The resolution's scan: the summary words the verdicts of the groups as the resolution read them. */
type Scanned = { scan: ExecutionTargetScan };

/** Whether the resolution answers a number; the others name a group the caller may not use. */
export function isCountedResolution(resolution: ResolveScriptRunTargetsResult): resolution is CountedResolution {
  return resolution.ok || resolution.code === 'NO_TARGETS' || resolution.code === 'TOO_MANY_TARGETS';
}

const countOf = (resolution: CountedResolution): number =>
  resolution.ok ? resolution.deviceIds.length : resolution.count ?? 0;

/** Null when nothing can run. */
function digestOf(resolution: CountedResolution): string | null {
  if (!resolution.ok) return null;
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const deviceLines = resolution.deviceIds.map((id) => `${id}:${resolution.resolvedDeviceOrgIds[id]}`).sort(byText);
  const groupLines = resolution.resolvedGroups
    .map((group) => `${group.id.toLowerCase()}:${group.refused ? 'refused' : 'target'}:${group.memberCount}`)
    .sort(byText);
  return createHash('sha256').update(JSON.stringify([deviceLines, groupLines])).digest('hex');
}

/** The reason shown for a group the resolution refused because its rules changed twice while it was read. */
const refusedWithoutReason = (memberCount: number): GroupExecutionSummary =>
  ({ source: 'refused', reason: 'unavailable', memberCount });

async function buildPreview(resolution: CountedResolution, caller: Caller & Scanned): Promise<ScriptRunGroupPreview> {
  const resolvedGroups: ResolvedScriptRunGroup[] = resolution.resolvedGroups ?? [];
  // The resolution has checked that the caller may use every one of these groups.
  const summaries = await summarizeGroupExecution(
    resolvedGroups.map((group) => group.id), caller.auth, caller.permissions, { scan: caller.scan },
  );
  const groups = resolvedGroups.map((group) => {
    const summary = summaries.get(group.id.toLowerCase()) ?? refusedWithoutReason(0);
    return {
      groupId: group.id,
      count: group.memberCount,
      refused: group.refused,
      execution: group.refused && summary.source !== 'refused' ? refusedWithoutReason(summary.memberCount) : summary,
    };
  });

  const perOrg = new Map<string, number>();
  let osTypes: string[] = [];
  if (resolution.ok) {
    for (const deviceId of resolution.deviceIds) {
      const orgId = resolution.resolvedDeviceOrgIds[deviceId]!;
      perOrg.set(orgId, (perOrg.get(orgId) ?? 0) + 1);
    }
    osTypes = (await db
      .selectDistinct({ osType: devices.osType })
      .from(devices)
      .where(inArray(devices.id, resolution.deviceIds))).map((row) => row.osType).sort();
  }

  return {
    count: countOf(resolution),
    previewDigest: digestOf(resolution),
    maxTargets: MAX_SCRIPT_RUN_TARGETS,
    groups,
    organizations: [...perOrg].map(([orgId, count]) => ({ orgId, count })),
    osTypes,
    outsideSites: resolution.outsideSites ?? 0,
  };
}

export async function previewScriptRunGroups(
  input: Caller & { target: ScriptRunGroupTarget },
): Promise<{ ok: true; preview: ScriptRunGroupPreview } | Refusal> {
  const { auth, permissions, target } = input;
  const scan = createExecutionTargetScan();
  const resolution = await resolveScriptRunTargets({
    auth,
    permissions,
    target,
    partnerGroups: scriptRunPartnerGroupAccess(auth, permissions),
    scan,
  });
  if (!isCountedResolution(resolution)) return resolution;
  return { ok: true, preview: await buildPreview(resolution, { auth, permissions, scan }) };
}

/**
 * Null when the run would take what the person confirmed; else the present
 * preview. Call it in the DB context that resolved the run, with its scan.
 */
export async function scriptRunConfirmationChange(
  input: Caller & Scanned & { resolution: CountedResolution; confirmation: ScriptRunConfirmation },
): Promise<ScriptRunGroupPreview | null> {
  const { resolution, confirmation } = input;
  const sameCount = confirmation.confirmedCount === undefined || confirmation.confirmedCount === countOf(resolution);
  const sameDevices = confirmation.previewDigest === undefined || confirmation.previewDigest === digestOf(resolution);
  return sameCount && sameDevices ? null : buildPreview(resolution, input);
}
