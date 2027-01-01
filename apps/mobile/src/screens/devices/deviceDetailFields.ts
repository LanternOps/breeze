/**
 * Pure formatting rules for the Device Details v1 fields (#5140, decision
 * #5117-2): IP (LAN, with public on a second line when present), logged-in
 * user, OS version alongside OS, and the open alert/ticket counts.
 *
 * "Empty values render '—', never blank" per the decision doc — kept here as
 * pure string functions (no react-native import) so DeviceDetailScreen's JSX
 * stays a straight prop-to-JSX mapping and this stays node-testable, matching
 * lib/osLabel.ts's rationale.
 */

import type { Device } from '../../services/api';

const EM_DASH = '—';

function isBlank(value: string | null | undefined): value is null | undefined {
  return value == null || value.trim().length === 0;
}

/** A single detail-row value: the string itself, or an em dash when absent. */
export function formatDetailValue(value: string | null | undefined): string {
  return isBlank(value) ? EM_DASH : value;
}

/**
 * The IP detail row's value: LAN IP on the first line (em-dashed if absent),
 * with the public/WAN IP appended on a second line only when present. A
 * device with neither collapses to a single em dash rather than a dangling
 * blank second line.
 */
export function formatIpValue(lanIp: string | null | undefined, publicIp: string | null | undefined): string {
  const lanLine = formatDetailValue(lanIp);
  if (isBlank(publicIp)) return lanLine;
  return `${lanLine}\n${publicIp}`;
}

/**
 * The OPERATING SYSTEM row's value: the OS label with its version appended
 * when known. Unlike the other new fields, an absent version falls back to
 * the bare OS label rather than an em dash — "Linux · —" reads as broken data
 * where "Linux" reads as simply not yet reported.
 */
export function formatOsVersionValue(osLabel: string, osVersion: string | null | undefined): string {
  return isBlank(osVersion) ? osLabel : `${osLabel} · ${osVersion}`;
}

/**
 * "Open alerts · N" / "Open tickets · N". A real zero renders as `· 0` (the
 * device genuinely has none open). Null where the count is not known: the page
 * then leaves the row out, because a dash there reads as "none".
 */
export function formatCountLabel(label: string, count: number | null | undefined): string | null {
  return count == null ? null : `${label} · ${count}`;
}

/** How far the page's own read of the device has come. */
export type ReadPhase = 'reading' | 'read' | 'failed';

/**
 * A value that the row the page was opened from may not carry. Only once the
 * device itself was read does a missing value mean that there is none.
 */
export function formatReadValue(formatted: string, known: boolean, phase: ReadPhase): string {
  if (known || phase === 'read') return formatted;
  return phase === 'failed' ? 'Unavailable' : 'Loading…';
}

/** What to say when the read failed. `gone`: no action makes sense any more. */
export function deviceReadFailure(failure: unknown): { text: string; gone: boolean } | null {
  if (!failure) return null;
  const status = (failure as { statusCode?: unknown }).statusCode;
  if (status === 404) return { text: 'This device is no longer available. What you see is the last known state.', gone: true };
  if (status === 403) return { text: 'You do not have access to this device. What you see is the last known state.', gone: true };
  return { text: 'Could not refresh this device. What you see may be out of date.', gone: false };
}

/**
 * The device to show: what was known, with everything the newer answer carries
 * on top. The single read has fewer fields than the list, so a field it leaves
 * out keeps the list's value instead of turning into a dash.
 */
export function mergeDevice(known: Device, answer: Partial<Device> | null): Device {
  if (!answer) return known;
  const carried = Object.fromEntries(Object.entries(answer).filter(([, value]) => value !== undefined));
  return { ...known, ...carried };
}
