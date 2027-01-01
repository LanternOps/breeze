/**
 * #15461: what a person reads before they approve an assistant's software
 * deployment into the maintenance window of each device (`create` with
 * `policy_window`). A light leaf, as softwareRemovalImpact.ts, so that the
 * stored approval summary and the chat approval card say the same. The facts
 * come from approvalDeploymentWindows.ts.
 */
import { POLICY_WINDOW_WAIT_DAYS } from '@breeze/shared';
import { quoted } from './softwareRemovalImpact';

export interface DeploymentWindowFacts {
  /** The package; null when it could not be read. `version` is set for an uploaded or URL installer. */
  package: { name: string; version: string | null } | null;
  /** Null when the windows could not be counted: that is never shown as zero. */
  counts: {
    asOf: string;
    /** The listed devices that are in the organization: the others get no install. */
    devices: number;
    withWindow: number;
    /** Of `withWindow`: open when they were counted. */
    openNow: number;
    withoutWindow: number;
  } | null;
}

export function isWindowDeploymentCreate(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === 'manage_software_deployments' && input.action === 'create' && input.scheduleType === 'policy_window';
}

function packageText(input: Record<string, unknown>, found: DeploymentWindowFacts['package']): string {
  const exact = input.versionMode === 'exact' && typeof input.requestedVersion === 'string' ? input.requestedVersion : null;
  const version = found?.version ?? exact;
  const named = found ? quoted(version ? `${found.name} ${version}` : found.name) : null;
  if (!named) return 'a catalog package (its name could not be read)';
  if (found!.version) return named;
  // Only winget can pin a version; the Homebrew half of a request takes the latest one.
  return exact ? `${named} (Homebrew always installs the latest version)` : `the latest version of ${named} at the time of each install`;
}

/** The text for this call, or null for every other tool, action and schedule. */
export function describeWindowDeploymentImpact(
  input: Record<string, unknown>,
  facts: DeploymentWindowFacts | null | undefined,
): string | null {
  if (!isWindowDeploymentCreate('manage_software_deployments', input)) return null;
  const devices = Array.isArray(input.deviceIds) ? new Set(input.deviceIds.map((id) => String(id).toLowerCase())).size : 0;
  const have = (count: number) => (count === 1 ? 'has' : 'have');
  const counts = facts?.counts;
  const listed = devices > 0 ? `${devices} device${devices === 1 ? '' : 's'}` : 'the listed devices';
  const on = counts && counts.devices < devices
    ? `${counts.devices} of the ${devices} listed devices (the others are not in this organization)`
    : listed;
  const open = counts && counts.openNow > 0 ? `; ${counts.openNow} of the windows ${counts.openNow === 1 ? 'was' : 'were'} open then, and an install into an open window starts soon after the approval` : '';
  const counted = counts
    ? `${counts.withWindow} of them ${have(counts.withWindow)} a window in that time and ${counts.withoutWindow} ${have(counts.withoutWindow)} none,`
      + ` counted ${counts.asOf.slice(0, 16).replace('T', ' ')} UTC${open}.`
    : 'How many of them have a window could not be counted.';
  return `Installs ${packageText(input, facts?.package ?? null)} on ${on}, in each device's maintenance window, for up to ${POLICY_WINDOW_WAIT_DAYS} days.`
    + ` ${counted} A device without one gets no install, unless a policy gives it a window in that time.`
    + ' Nor does a device whose system the package does not support.';
}
