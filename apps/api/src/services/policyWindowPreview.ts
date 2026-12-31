/**
 * What the maintenance windows of Configuration Policies mean for the devices
 * of a software deployment, before it is created
 * (`POST /software/deployments/window-preview`).
 *
 * The devices are the ones a create with the same target fields would reach:
 * the same refusals, then `resolveSoftwareTargetDeviceIds`, which holds the
 * caller's organization and sites. The windows come from `readDeviceWindows`,
 * the read of the scheduler. Creates no deployment, row or command.
 */
import { POLICY_WINDOW_WAIT_DAYS, type PolicyWindowCounts, type PolicyWindowOpening } from '@breeze/shared';
import type { AuthContext } from '../middleware/auth';
import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from './deviceGroupOwnership';
import { readDeviceWindows, type DeviceWindow } from './deviceWindows';
import { checkGroupTargetsForSave } from './groupTargetSaveRule';
import type { UserPermissions } from './permissions';
import { checkRequestTargetFilter } from './requestRule';
import { resolveSoftwareTargetDeviceIds, type SoftwareOpResult } from './softwareDeploymentOps';

const WAIT_MS = POLICY_WINDOW_WAIT_DAYS * 24 * 60 * 60 * 1000;

/**
 * - `open`: the window is open now.
 * - `later`: it opens before the wait ends.
 * - `too_late`: the device has a window that does not open before the wait
 *   ends, also when no opening is in reach at all (`open` and `next` both null).
 * - `none`: no policy gives the device a window.
 */
export type PolicyWindowState = 'open' | 'later' | 'none' | 'too_late';

export function policyWindowStateOf(window: DeviceWindow | null, asOf: Date): PolicyWindowState {
  if (!window) return 'none';
  if (window.open) return 'open';
  return window.next && window.next.opensAt.getTime() <= asOf.getTime() + WAIT_MS ? 'later' : 'too_late';
}

/** The counts over the given devices. Runs in the caller's DB context; a device that is not visible there is not counted. */
export async function countPolicyWindows(deviceIds: readonly string[], asOf: Date): Promise<PolicyWindowCounts> {
  const windows = [...(await readDeviceWindows(deviceIds, asOf)).values()];
  const byState = { open: 0, later: 0, none: 0, too_late: 0 };
  let suppressPatching = 0;
  let first: { at: Date; timezone: string } | null = null;
  let last: { at: Date; timezone: string } | null = null;
  for (const window of windows) {
    const state = policyWindowStateOf(window, asOf);
    byState[state] += 1;
    if (!window || state === 'none' || state === 'too_late') continue;
    if (window.suppressPatching) suppressPatching += 1;
    if (state !== 'later') continue;
    const opening = { at: window.next!.opensAt, timezone: window.timezone };
    if (!first || opening.at < first.at) first = opening;
    if (!last || opening.at > last.at) last = opening;
  }
  const shown = (opening: { at: Date; timezone: string } | null): PolicyWindowOpening | null =>
    opening && { at: opening.at.toISOString(), timezone: opening.timezone };
  return {
    devices: windows.length,
    withWindow: byState.open + byState.later,
    openNow: byState.open,
    withoutWindow: { none: byState.none, opensTooLate: byState.too_late },
    suppressPatching,
    nextOpening: shown(first),
    lastDeviceOpening: shown(last),
  };
}

export interface PreviewPolicyWindowsInput {
  auth: AuthContext;
  permissions: UserPermissions | undefined;
  /** The organization of the deployment, resolved for this caller. */
  orgId: string;
  /** The target fields of a create request. */
  target: Parameters<typeof resolveSoftwareTargetDeviceIds>[2];
  now: Date;
}

/** 200 with a `PolicyWindowPreview`, or the refusal that the create gives for this target. */
export async function previewPolicyWindows(input: PreviewPolicyWindowsInput): Promise<SoftwareOpResult> {
  const { auth, permissions, orgId, now } = input;
  let { target } = input;

  if (target.targetType === 'groups') {
    const groupIds = target.targetIds ?? [];
    const partnerGroupIds = await findPartnerOwnedGroupIds(groupIds);
    if (partnerGroupIds.length > 0) return { status: 400, body: { ...partnerGroupTargetRefusal(partnerGroupIds) } };
    const groupCheck = await checkGroupTargetsForSave(groupIds, { orgId }, auth);
    if (!groupCheck.ok) return { status: 400, body: { ...groupCheck.body } };
  }
  if (target.targetType === 'filter') {
    const checked = checkRequestTargetFilter(target.targetFilter);
    if (!checked.ok) {
      return { status: 400, body: { error: 'Invalid filter conditions', details: checked.errors, ...(checked.code ? { code: checked.code } : {}) } };
    }
    target = { ...target, targetFilter: checked.filter };
  }

  const resolved = await resolveSoftwareTargetDeviceIds(orgId, permissions, target);
  if (resolved.error) return { status: resolved.status ?? 400, body: { error: resolved.error } };

  const counts = await countPolicyWindows(resolved.deviceIds, now);
  return { status: 200, body: { asOf: now.toISOString(), organizations: [{ orgId, counts }] } };
}
