import type { LockSkipReason } from '@breeze/shared';
import { i18n } from '../lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import { fetchForOrg } from '@/lib/orgFetch';
import { fetchFromAgentOwner } from '@/lib/agentOwnerFetch';
import { apiErrorMessage } from '../lib/apiErrorMessage';
import { scriptOutcomeNotKnown } from '../lib/scriptExecute';
import { wasNeverSent } from '../lib/neverSent';
import { isUnknownOutcome } from '../lib/unknownOutcome';
import { createCancellableRequest } from '../lib/cancellableRequest';
import { namedRefusals } from '../lib/refusedDevices';
import type { ScriptAdmissionResult } from '@breeze/shared';

export interface CommandResult {
  id: string;
  deviceId: string;
  type: string;
  status: string;
  createdAt: string;
  // #5128 W2 — present on the single-command POST response: how the command
  // was handed over, and (for a queued one) when it expires undelivered.
  // 'cancelled' = the server's claim-time check refused the command before it
  // reached the agent; it will never run. `cancelReason` says why.
  delivery?: 'delivered' | 'queued_offline' | 'queued_live' | 'cancelled';
  deliverBy?: string | null;
  cancelReason?: string;
}

export type BulkCommandFailureCode =
  | 'TARGET_NOT_FOUND'
  | 'SITE_ACCESS_DENIED'
  | 'DECOMMISSIONED'
  | 'INSERT_FAILED'
  // The device's organization or partner is not active.
  | 'TENANT_INACTIVE'
  // The command was created but cancelled before delivery; `message` carries the reason.
  | 'CANCELLED'
  | 'AGENT_UPGRADE_REQUIRED'
  | 'BITLOCKER_SUSPEND_DELAY'
  | 'BITLOCKER_SUSPEND_NOT_ALLOWED'
  | 'BITLOCKER_CHOICE_NOT_APPLICABLE';

export interface BulkCommandFailed {
  deviceId: string;
  code: BulkCommandFailureCode;
  message: string;
}

export type BulkCommandSkipped =
  | {
    deviceId: string;
    code: 'ALREADY_PENDING';
    commandId: string;
  }
  // #14375: the device's agent cannot lock its session (macOS, another
  // unsupported OS, or an agent older than the helper-based lock); `lock` was
  // not sent to it. `reason` is @breeze/shared's LockSkipReason.
  | {
    deviceId: string;
    code: 'LOCK_NOT_SUPPORTED' | 'AGENT_UPGRADE_REQUIRED';
    reason?: LockSkipReason;
    message: string;
    minAgentVersion?: string;
  };

export interface BulkCommandResponse {
  commands: CommandResult[];
  failed: BulkCommandFailed[];
  // Present for the refresh_inventory and reboot dedup and lock's unsupported devices;
  // older API responses may omit it.
  skipped?: BulkCommandSkipped[];
  // #5128 W2 — device IDs whose command was queued for the device's next
  // reconnect rather than delivered immediately (subset of `commands`).
  queuedOffline?: string[];
}

/**
 * Render a one-line failure-code summary suitable for the bulk-command
 * toast, grouping by code so a 50-device bulk doesn't spam the user.
 * Returns an empty string when there are no failures.
 * With `nameOf` each reason names its devices; null from it: the name is not known.
 */
export function summarizeBulkCommandFailures(failed: BulkCommandFailed[], nameOf?: (deviceId: string) => string | null): string {
  if (failed.length === 0) return '';
  if (nameOf) return nameBulkCommandFailures(failed, nameOf);
  return joinFailureReasons(
    failed,
    (failure) => bulkCommandFailureLabel(failure.code),
    () => i18n.t('devices:devicesPage.bulkFailureReasons.other'),
  );
}

/** "host-1, host-2, host-3 and 4 more (removed); ...". A reason whose devices are not all known by name keeps its count. */
function nameBulkCommandFailures(failed: BulkCommandFailed[], nameOf: (deviceId: string) => string | null): string {
  const byReason = new Map<string, BulkCommandFailed[]>();
  for (const failure of failed) {
    const reason = bulkCommandFailureLabel(failure.code) ?? errorCodeText(failure.code) ?? i18n.t('devices:devicesPage.bulkFailureReasons.other');
    byReason.set(reason, [...(byReason.get(reason) ?? []), failure]);
  }
  return namedRefusals([...byReason].map(([reason, of]) => {
    const names = of.flatMap(({ deviceId }) => nameOf(deviceId) ?? []);
    // A device without a name here: the number, as before.
    return names.length === of.length ? { names, sentence: (devices) => `${devices} (${reason})` } : { names: [], sentence: () => summarizeBulkCommandFailures(of) };
  }));
}

/**
 * The reasons with their counts. A short label reads "2 removed"; a code without
 * one takes its `errors:<code>` sentence, or `other`, with the count after it.
 */
function joinFailureReasons<T extends { code: string }>(failed: T[], labelOf: (failure: T) => string | null, other: () => string): string {
  const short = new Map<string, number>();
  const sentences = new Map<string, number>();
  const add = (counts: Map<string, number>, text: string) => counts.set(text, (counts.get(text) ?? 0) + 1);
  for (const failure of failed) {
    const label = labelOf(failure);
    if (label) add(short, label);
    else add(sentences, errorCodeText(failure.code) ?? other());
  }
  return [
    ...[...short].map(([label, count]) => `${count} ${label}`),
    ...[...sentences].map(([text, count]) => `${text} (${count})`),
  ].join('; ');
}

/** The text of an error code in the language of the user, or null when it has none. */
function errorCodeText(code: string): string | null {
  return i18n.exists(`errors:${code}`) ? i18n.t(/* i18n-dynamic */ `errors:${code}`) : null;
}

function bulkCommandFailureLabel(code: BulkCommandFailureCode): string | null {
  switch (code) {
    case 'TARGET_NOT_FOUND':
      return i18n.t('devices:devicesPage.bulkFailureReasons.targetNotFound');
    case 'SITE_ACCESS_DENIED':
      return i18n.t('devices:devicesPage.bulkFailureReasons.siteAccessDenied');
    case 'DECOMMISSIONED':
      return i18n.t('devices:devicesPage.bulkFailureReasons.decommissioned');
    case 'INSERT_FAILED':
      return i18n.t('devices:devicesPage.bulkFailureReasons.insertFailed');
    case 'CANCELLED':
      return i18n.t('devices:devicesPage.bulkFailureReasons.cancelled');
    case 'AGENT_UPGRADE_REQUIRED':
      return i18n.t('devices:devicesPage.bulkFailureReasons.agentUpgradeRequired');
    default:
      return null;
  }
}

async function getErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = await response.json();
    return apiErrorMessage(data, fallback);
  } catch {
    return fallback;
  }
}

/**
 * `bitLockerChoice: 'none'` (#13204) tells the server to skip the BitLocker
 * suspend for this one restart. It is only ever sent when asked, never as a
 * default, and 'none' is the only value the API accepts.
 */
export interface RestartBitLockerOptions {
  bitLockerChoice?: 'none';
}

export function requestDeviceCommand(
  deviceId: string,
  type: string,
  payload?: Record<string, unknown>,
  options?: RestartBitLockerOptions,
): Promise<Response> {
  const body = {
    type,
    ...(payload ? { payload } : {}),
    ...(options?.bitLockerChoice ? { bitLockerChoice: options.bitLockerChoice } : {}),
  };
  return fetchWithAuth(`/devices/${deviceId}/commands`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}
export async function sendDeviceCommand(
  deviceId: string,
  type: string,
  payload?: Record<string, unknown>,
  options?: RestartBitLockerOptions,
): Promise<CommandResult> {
  const response = await requestDeviceCommand(deviceId, type, payload, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { code?: string } | null;
    throw new DeviceActionError(apiErrorMessage(body, i18n.t('devices:deviceActions.errors.command')), response.status, body?.code);
  }
  const data = await response.json();
  return data.command ?? data.data ?? data;
}

export type WakeFailureCode =
  | 'TARGET_ONLINE'
  | 'TARGET_NOT_FOUND'
  | 'NO_MACS'
  | 'NO_SUBNET'
  | 'IPV6_ONLY'
  | 'NO_RELAY'
  | 'RELAY_OVERRIDE_INVALID'
  | 'WS_SEND_FAILED'
  | 'COMMAND_CANCELLED'
  | 'DEVICE_PENDING_ASSIGNMENT'
  | 'WAKE_NOT_READY'
  | 'WAKE_LOOKUP_FAILED';

export interface WakeResponse {
  id: string;
  deviceId: string;
  type: 'wake_on_lan';
  status: string;
  wakeAttemptId: string;
  relay: { deviceId: string; hostname: string };
  network: string;
  broadcast: string;
  macs: string[];
}

export class WakeCommandError extends Error {
  readonly code: WakeFailureCode | undefined;
  constructor(message: string, code?: WakeFailureCode) {
    super(message);
    this.name = 'WakeCommandError';
    this.code = code;
  }
}

const WAKE_ERRORS = new Set([
  'NO_MACS', 'NO_SUBNET', 'IPV6_ONLY', 'NO_RELAY', 'RELAY_OVERRIDE_INVALID', 'WS_SEND_FAILED',
  'TARGET_NOT_FOUND', 'WAKE_NOT_READY', 'WAKE_LOOKUP_FAILED',
]);

export function wakeFriendlyErrorMessage(code: string | undefined): string | null {
  return code && WAKE_ERRORS.has(code) ? i18n.t(/* i18n-dynamic */ `devices:deviceRecord.wakeError.${code}`) : null;
}

export type WakeOutcome = 'online' | 'timeout' | 'aborted' | 'still-offline';

export interface WatchWakeOutcomeOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

// Polls /devices/:id after a successful wake dispatch and resolves when the
// device transitions to 'online' or the timeout elapses. Best-effort: a
// transient HTTP error doesn't abort, it just skips one poll. Caller fires
// the user-visible follow-up toast based on the resolved outcome.
//
// Defaults: 8s poll interval, 4-minute total timeout. The existing
// 5-min wake guidance covers the worst-case BIOS POST + Windows boot;
// 4 min on the watcher prevents the toast from outlasting the user's
// attention while still catching most successful wakes.
export async function watchWakeOutcome(
  deviceId: string,
  opts: WatchWakeOutcomeOptions = {}
): Promise<WakeOutcome> {
  const interval = opts.pollIntervalMs ?? 8000;
  const totalTimeout = opts.timeoutMs ?? 4 * 60 * 1000;
  const deadline = Date.now() + totalTimeout;

  while (Date.now() < deadline) {
    if (opts.signal?.aborted) return 'aborted';

    const remaining = deadline - Date.now();
    const sleepFor = Math.min(interval, remaining);
    if (sleepFor <= 0) break;
    await waitOrAbort(sleepFor, opts.signal);
    if (opts.signal?.aborted) return 'aborted';

    try {
      const resp = await fetchWithAuth(`/devices/${deviceId}`);
      if (!resp.ok) continue;
      const body = await resp.json();
      const device = body.device ?? body.data ?? body;
      if (device?.status === 'online') return 'online';
    } catch {
      // Network blip during polling is not an error condition for the
      // wake outcome — just try again on the next tick.
    }
  }

  return 'timeout';
}

function waitOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function requestWakeCommand(deviceId: string): Promise<Response> {
  return fetchWithAuth(`/devices/${deviceId}/commands`, {
    method: 'POST',
    body: JSON.stringify({ type: 'wake' })
  });
}

export async function sendWakeCommand(deviceId: string): Promise<WakeResponse> {
  const response = await requestWakeCommand(deviceId);

  if (!response.ok) {
    let code: WakeFailureCode | undefined;
    let message = i18n.t('devices:deviceActions.errors.wake');
    try {
      const data = await response.json();
      if (typeof data?.code === 'string') code = data.code as WakeFailureCode;
      if (typeof data?.error === 'string') message = data.error;
      else if (typeof data?.message === 'string') message = data.message;
    } catch {
      // ignore JSON parse failure; use fallback message
    }
    throw new WakeCommandError(message, code);
  }

  return await response.json();
}

/** Bulk-wake result codes: WakeFailureCode plus DECOMMISSIONED, which the bulk
 *  handler emits before reaching dispatchWake. It also emits TARGET_NOT_FOUND
 *  early, for "not found OR partner-scope access denied". */
export type BulkWakeFailureCode = WakeFailureCode | 'DECOMMISSIONED' | 'SITE_ACCESS_DENIED' | 'TENANT_INACTIVE';

export interface BulkWakeSucceeded {
  deviceId: string;
  commandId: string;
  wakeAttemptId: string;
  relayDeviceId: string;
  relayHostname: string;
  broadcast: string;
}

export interface BulkWakeFailed {
  deviceId: string;
  code: BulkWakeFailureCode;
  message: string;
}

export interface BulkWakeSummary {
  bulkId: string;
  succeeded: BulkWakeSucceeded[];
  failed: BulkWakeFailed[];
}

export function requestBulkWakeCommand(deviceIds: string[]): Promise<Response> {
  return fetchWithAuth('/devices/bulk/commands', {
    method: 'POST',
    body: JSON.stringify({ deviceIds, type: 'wake' })
  });
}

/**
 * Render a one-line failure-code summary suitable for the bulk-wake toast,
 * grouping by code. Returns an empty string when there are no failures.
 *
 * Example: "3 with no online peer at their site; 1 with no MAC on file"
 */
export function summarizeBulkWakeFailures(failed: BulkWakeFailed[]): string {
  return joinFailureReasons(
    failed,
    (failure) => bulkWakeFailureLabel(failure),
    () => i18n.t('devices:devicesPage.wakeSkipReasons.other'),
  );
}

function bulkWakeFailureLabel(failure: BulkWakeFailed): string | null {
  switch (failure.code) {
    case 'TARGET_ONLINE':
      return i18n.t('devices:devicesPage.wakeSkipReasons.online');
    case 'NO_RELAY':
      return i18n.t('devices:devicesPage.wakeSkipReasons.relayUnavailable');
    case 'NO_MACS':
      return i18n.t('devices:devicesPage.wakeSkipReasons.missingMac');
    case 'NO_SUBNET':
      return i18n.t('devices:devicesPage.wakeSkipReasons.missingSubnet');
    case 'IPV6_ONLY':
      return i18n.t('devices:devicesPage.wakeSkipReasons.ipv6');
    case 'WS_SEND_FAILED':
      return i18n.t('devices:devicesPage.wakeSkipReasons.relayDisconnected');
    case 'TARGET_NOT_FOUND':
      return i18n.t('devices:devicesPage.wakeSkipReasons.missingTarget');
    case 'DECOMMISSIONED':
      return i18n.t('devices:devicesPage.wakeSkipReasons.removed');
    case 'RELAY_OVERRIDE_INVALID':
      return i18n.t('devices:devicesPage.wakeSkipReasons.invalidRelay');
    case 'WAKE_NOT_READY':
      return i18n.t('devices:devicesPage.wakeSkipReasons.policyNotReady');
    case 'WAKE_LOOKUP_FAILED':
      return i18n.t('devices:devicesPage.wakeSkipReasons.policyLookupFailed');
    case 'SITE_ACCESS_DENIED':
      return i18n.t('devices:devicesPage.bulkFailureReasons.siteAccessDenied');
    case 'DEVICE_PENDING_ASSIGNMENT':
      return i18n.t('devices:devicesPage.wakeSkipReasons.notAssigned');
    default:
      return errorCodeText(failure.code) ? null : i18n.t('devices:devicesPage.wakeSkipReasons.other');
  }
}

export async function sendBulkCommand(
  deviceIds: string[],
  type: string,
  payload?: Record<string, unknown>,
  options?: RestartBitLockerOptions
): Promise<BulkCommandResponse> {
  const body = {
    deviceIds,
    type,
    ...(payload ? { payload } : {}),
    ...(options?.bitLockerChoice ? { bitLockerChoice: options.bitLockerChoice } : {}),
  };
  const response = await fetchWithAuth('/devices/bulk/commands', {
    method: 'POST',
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.bulkCommand')));
  }

  const data = await response.json();
  return data.data ?? data;
}

export type ScriptRunAsOverride = 'system' | 'user';

/** Rejects with `UnknownOutcomeError` when no answer says whether the script was queued. */
export async function executeScript(
  scriptId: string,
  deviceIds: string[],
  parameters?: Record<string, unknown>,
  runAs?: ScriptRunAsOverride,
  targetSessionId?: number,
  /** The devices' organization, for a caller whose header may stand on another one. */
  orgId?: string,
): Promise<ScriptAdmissionResult> {
  const body: Record<string, unknown> = { deviceIds };
  if (parameters) body.parameters = parameters;
  if (runAs) body.runAs = runAs;
  if (targetSessionId != null) body.targetSessionId = targetSessionId;

  const notKnown = () => scriptOutcomeNotKnown(deviceIds.length);
  let response: Response;
  try {
    response = await fetchForOrg(orgId, `/scripts/${scriptId}/execute`, {
      method: 'POST',
      body: JSON.stringify(body)
    });
  } catch (err) {
    // The session could not be renewed: the script was not asked for.
    if (wasNeverSent(err)) throw err;
    console.warn('[deviceActions] no answer to a script run', err);
    throw notKnown();
  }

  const answer = await response.json().catch(() => null) as
    (Partial<ScriptAdmissionResult> & { code?: string }) | null;
  if (isUnknownOutcome(response.status, answer?.code, answer)) throw notKnown();
  if (!response.ok) throw new Error(apiErrorMessage(answer, i18n.t('devices:deviceActions.errors.script')));
  if (!Array.isArray(answer?.targets)) throw notKnown();
  return answer as ScriptAdmissionResult;
}

export interface RemoveDeviceOptions {
  /**
   * Queue a durable self_uninstall alongside the Remove (#3986/#4001). The
   * API defaults this to false for back-compat; the WEB defaults it to true
   * in RemoveDeviceDialog — defaulting to "leave installed" is what produces
   * zombie agents nobody notices (owner decision 2026-08-24).
   */
  uninstallAgent: boolean;
  /** The page is going away: the request must outlive it. */
  keepalive?: boolean;
}

export async function decommissionDevice(
  deviceId: string,
  opts: RemoveDeviceOptions,
): Promise<{ success: boolean; uninstallQueued?: boolean }> {
  const response = await fetchWithAuth(`/devices/${deviceId}`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uninstallAgent: opts.uninstallAgent }),
    ...(opts.keepalive ? { keepalive: true } : {}),
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.remove')));
  }

  const data = await response.json();
  return data.data ?? data;
}

/**
 * Read-only knobs the Remove dialog needs. `uninstallDrainWindowHours` is
 * env-driven on the API (DEVICE_UNINSTALL_DRAIN_WINDOW_HOURS) — operators tune
 * it per deployment, so the web must fetch it and never hardcode it.
 */
export async function fetchRemovalConfig(orgId?: string): Promise<{ uninstallDrainWindowHours: number }> {
  const response = await fetchForOrg(orgId, '/devices/removal-config');
  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.removalSettings')));
  }
  return response.json();
}

/**
 * Link 2+ devices as boot profiles of one physical machine (#2138). All must
 * belong to the same organization and be currently unlinked; the API enforces
 * both.
 */
export async function linkDevicesMultiboot(
  deviceIds: string[],
  name?: string,
): Promise<{ id: string }> {
  const response = await fetchWithAuth('/devices/link-groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(name ? { deviceIds, name } : { deviceIds }),
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.link')));
  }

  const data = await response.json();
  return data.data ?? data;
}

/**
 * Create a vm_host link group (#2308): `hostDeviceId` becomes the host server,
 * every other member of `deviceIds` becomes a guest VM nested under it in the
 * device list. `hostDeviceId` must be included in `deviceIds`; same-org and
 * not-already-linked rules match the multiboot path (the API enforces all).
 */
export async function linkDevicesVmHost(
  hostDeviceId: string,
  deviceIds: string[],
  name?: string,
): Promise<{ id: string }> {
  const response = await fetchWithAuth('/devices/link-groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'vm_host', hostDeviceId, deviceIds, ...(name ? { name } : {}) }),
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.link')));
  }

  const data = await response.json();
  return data.data ?? data;
}

// Single-device permanent delete lives in components/devices/ForcePermanentDeleteDialog.tsx
// (permanentDeleteRequest): it goes through runAction and handles the #11153
// UNINSTALL_NOT_CONFIRMED refusal, which this thin service could not express.

export interface BulkDecommissionFailed {
  id: string;
  hostname: string;
}

export interface BulkDecommissionResult {
  succeeded: number;
  failed: BulkDecommissionFailed[];
}

/**
 * Fires one `DELETE /devices/:id` per device. Per-device try/catch: one
 * device 404'ing/erroring must NOT abort the batch and silently skip every
 * device after it (mirrors the maintenance-toggle loop in DevicesPage.tsx).
 * Collects id + hostname for every failure so the caller can render a
 * summary naming which devices failed, not just a count.
 */
export async function bulkDecommissionDevices(
  devices: Array<{ id: string; hostname: string }>,
  opts: RemoveDeviceOptions,
): Promise<BulkDecommissionResult> {
  let succeeded = 0;
  const failed: BulkDecommissionFailed[] = [];

  for (const device of devices) {
    try {
      // One radio for the whole selection (#3987) — every DELETE carries the
      // same agent choice the operator made once in RemoveDeviceDialog.
      await decommissionDevice(device.id, opts);
      succeeded++;
    } catch {
      failed.push({ id: device.id, hostname: device.hostname || device.id });
    }
  }

  return { succeeded, failed };
}

export async function clearDeviceSessions(deviceId: string, orgId?: string): Promise<{ cleaned: number }> {
  const response = await fetchForOrg(orgId, `/remote/sessions/stale?deviceId=${encodeURIComponent(deviceId)}`, {
    method: 'DELETE'
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.clearSessions')));
  }

  return await response.json();
}

export type LiveSession = {
  sessionId: number;
  username: string;
  state: string;
  type: string;
  helperConnected: boolean;
  idleMinutes: number | null;
  /**
   * The Windows console at the sign-in screen: nobody is signed in and
   * `username` is ''. A desktop target (connecting shows the sign-in screen);
   * script pickers leave it out via `scriptTargetSessions`. Absent from agents
   * older than #13072, which never list that session.
   */
  signInScreen?: boolean;
};

/**
 * Sessions a user-context script can target: every live session except the
 * sign-in screen console, which has no user to run as (#13072).
 */
export function scriptTargetSessions(sessions: LiveSession[]): LiveSession[] {
  return sessions.filter((s) => !s.signInScreen);
}

/**
 * Synchronously probe the device's live interactive sessions (Task 2:
 * GET /devices/:id/sessions/live). Throws with the server's `error` string
 * on a non-OK response so the caller can surface the agent-offline / probe
 * failure loudly rather than showing an empty picker.
 */
export async function fetchLiveSessions(deviceId: string): Promise<LiveSession[]> {
  const response = await fetchFromAgentOwner(`/devices/${deviceId}/sessions/live`);
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error((body as { error?: string } | null)?.error ?? i18n.t('devices:deviceActions.errors.listSessions'));
  }
  return (body as { data?: { sessions?: LiveSession[] } } | null)?.data?.sessions ?? [];
}

/**
 * Typed error for gated device mutations (maintenance entry, org move).
 * `code` is what dialogs branch on: STEP_UP_REQUIRED reveals the factor step,
 * MFA_REQUIRED does not (a full MFA sign-in is needed, and a step-up factor
 * cannot substitute for it). `details` carries structured refusal context
 * (e.g. the 409 TICKET_MOVE_CURRENCY_BLOCKED guard summary).
 */
export class DeviceActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = 'DeviceActionError';
  }
}

/** The server refused a reboot because one already waits for the device (#14905). */
export const rebootAlreadyWaiting = (action: string, err: unknown): boolean =>
  action === 'reboot' && err instanceof DeviceActionError && err.code === 'ALREADY_PENDING';

/**
 * Manual maintenance mode (RMM-QA-176 D10). Replaces `toggleMaintenanceMode`,
 * whose `{ enable[, durationHours] }` body the server now rejects: entry takes
 * a required reason and duration, and — when 2FA is enabled — a single-use
 * step-up grant bound to the digest of `{ deviceIds, reason, durationHours }`.
 *
 * Kept as an alias so existing imports keep compiling; it IS DeviceActionError.
 */
export const MaintenanceActionError = DeviceActionError;
export type MaintenanceActionError = DeviceActionError;

async function gatedRequest(
  path: string,
  body: unknown,
  fallback: string,
  options: { timeoutMs?: number } = {}
): Promise<any> {
  // A caller-supplied signal replaces fetchWithAuth's 30s default, so a
  // long-running gated action gets its own (still bounded) ceiling this way.
  const request = options.timeoutMs !== undefined ? createCancellableRequest(options.timeoutMs) : null;
  try {
    const response = await fetchWithAuth(path, {
      method: 'POST',
      body: JSON.stringify(body),
      ...(request ? { signal: request.signal } : {})
    });
    if (!response.ok) {
      const parsed = await response.json().catch(() => null);
      throw new DeviceActionError(
        (parsed as { error?: string } | null)?.error ?? fallback,
        response.status,
        (parsed as { code?: string } | null)?.code,
        (parsed as { details?: unknown } | null)?.details
      );
    }
    const data = await response.json();
    return data.data ?? data;
  } finally {
    request?.settle();
  }
}

async function maintenanceRequest(path: string, body: unknown): Promise<any> {
  return gatedRequest(path, body, i18n.t('devices:deviceActions.errors.maintenance'));
}

// ---------------------------------------------------------------------------
// Bulk lifecycle on REMOVED devices (#2787)
// ---------------------------------------------------------------------------

export type BulkLifecycleFailureCode =
  | 'NOT_FOUND'
  | 'NOT_REMOVED'
  | 'UNINSTALL_PENDING'
  | 'UNINSTALL_NOT_CONFIRMED'
  | 'SITE_ACCESS_DENIED'
  | 'STATE_CHANGED'
  | 'DEVICE_LIMIT_REACHED'
  | 'ERROR';

export interface BulkLifecycleFailure {
  deviceId: string;
  code: BulkLifecycleFailureCode | string;
  message: string;
}

export interface BulkRestoreResult {
  succeeded: Array<{ deviceId: string; uninstallAlreadyDispatched: boolean }>;
  failed: BulkLifecycleFailure[];
}

/**
 * Restore several removed devices in one call. Synchronous on the API side —
 * the response already carries the final per-device outcome, so there is
 * nothing to poll.
 *
 * Never throws for a per-DEVICE failure; a rejection here means the whole
 * request was refused (auth, MFA, >500 ids).
 */
export async function bulkRestoreDevices(deviceIds: string[]): Promise<BulkRestoreResult> {
  const response = await fetchWithAuth('/devices/bulk/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceIds }),
  });

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.restore')));
  }

  return await response.json();
}

export interface BulkPurgeStart {
  jobId: string;
  accepted: number;
  rejected: BulkLifecycleFailure[];
}

/**
 * Thrown when the API refuses the WHOLE selection (409). Carries the per-device
 * reasons so the caller can say which device failed which check — a plain
 * `Error` would leave the operator with "no device can be deleted" and no way
 * to tell why.
 */
export class BulkPurgeRejectedError extends Error {
  readonly rejected: BulkLifecycleFailure[];
  constructor(message: string, rejected: BulkLifecycleFailure[]) {
    super(message);
    this.name = 'BulkPurgeRejectedError';
    this.rejected = rejected;
  }
}

/**
 * Start an async bulk permanent delete. Returns as soon as the job is queued —
 * poll `fetchPurgeRun(jobId)` for the outcome.
 *
 * A partial rejection is NOT an error: the API returns 202 with `rejected`
 * alongside `accepted`, and the caller surfaces both.
 */
export async function startBulkPurge(deviceIds: string[]): Promise<BulkPurgeStart> {
  const response = await fetchWithAuth('/devices/bulk/permanent-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceIds }),
  });

  if (!response.ok) {
    // Parsed ONCE, by hand: `getErrorMessage` consumes the body, and the 409
    // carries `rejected` alongside `error` — reading it through that helper
    // would leave the stream used up and the reasons unrecoverable.
    const body = (await response.json().catch(() => null)) as
      | { error?: unknown; rejected?: BulkLifecycleFailure[] }
      | null;
    const fallback = i18n.t('devices:deviceActions.errors.purgeStart');
    const message = body ? apiErrorMessage(body, fallback) : fallback;
    if (response.status === 409) {
      throw new BulkPurgeRejectedError(message, body?.rejected ?? []);
    }
    throw new Error(message);
  }

  return await response.json();
}

export interface PurgeRun {
  state: string;
  progress: { done: number; total: number };
  result: { purged: string[]; skipped: Array<{ deviceId: string; code: string }> } | null;
  failedReason: string | null;
}

/** Poll interval for `fetchPurgeRun`. */
export const PURGE_POLL_INTERVAL_MS = 2000;

export async function fetchPurgeRun(jobId: string): Promise<PurgeRun> {
  const response = await fetchWithAuth(`/devices/bulk/purge-runs/${encodeURIComponent(jobId)}`);

  if (!response.ok) {
    throw new Error(await getErrorMessage(response, i18n.t('devices:deviceActions.errors.purgeRead')));
  }

  return await response.json();
}

export interface MaintenanceEntryBody {
  reason: string;
  durationHours: number;
  stepUpGrant?: string;
}

export interface BulkMaintenanceSucceeded {
  deviceId: string;
  action: 'enable' | 'extend';
  maintenanceUntil: string;
}

export type BulkMaintenanceFailureCode =
  | 'TARGET_NOT_FOUND'
  | 'SITE_ACCESS_DENIED'
  | 'DECOMMISSIONED'
  | 'STATE_CONFLICT';

export interface BulkMaintenanceFailed {
  deviceId: string;
  code: BulkMaintenanceFailureCode;
  message: string;
}

export interface BulkMaintenanceResponse {
  succeeded: BulkMaintenanceSucceeded[];
  failed: BulkMaintenanceFailed[];
}

/**
 * Enter or EXTEND maintenance. `stepUpGrant` is deliberately optional and
 * omitted on the first submit: the SERVER decides whether a factor is required
 * (403 STEP_UP_REQUIRED), so a 2FA-off deployment never prompts and the client
 * can never decide for itself that it does not need one.
 */
export async function enterMaintenanceMode(
  deviceId: string,
  body: MaintenanceEntryBody
): Promise<any> {
  return maintenanceRequest(`/devices/${deviceId}/maintenance`, { enable: true, ...body });
}

/**
 * "Force reboot now" (#8729): POST /devices/:id/force-reboot. The body is
 * `.strict()` on the server — only the step-up grant, when the server asked for
 * one, plus `bitLockerChoice: 'none'` (#13204) when the operator ticked the
 * box. Errors arrive as DeviceActionError with the route's `code`
 * (STEP_UP_REQUIRED, MFA_REQUIRED, DEVICE_OFFLINE, AGENT_UPGRADE_REQUIRED).
 */
export async function forceRebootDevice(
  deviceId: string,
  body: { stepUpGrant?: string } & RestartBitLockerOptions
): Promise<any> {
  return gatedRequest(`/devices/${deviceId}/force-reboot`, body, i18n.t('devices:deviceActions.errors.forceReboot'));
}

/**
 * Exit. The route's exit branch is `.strict()` — send exactly this. Exit is
 * un-gated but liveness-truthful: the server returns the device to its REAL
 * status (online/offline by last-seen), never a blind 'online', so callers must
 * refetch rather than assume.
 */
export async function exitMaintenanceMode(deviceId: string): Promise<any> {
  return maintenanceRequest(`/devices/${deviceId}/maintenance`, { enable: false });
}

/**
 * One server-side operation under ONE grant — replaces the N-call client loop.
 * NOTE the response is 200 even when every device failed preflight: callers
 * must read `succeeded`/`failed`, never treat the resolved promise as success.
 */
export async function bulkEnterMaintenanceMode(body: {
  deviceIds: string[];
  reason: string;
  durationHours: number;
  stepUpGrant?: string;
}): Promise<BulkMaintenanceResponse> {
  return maintenanceRequest('/devices/bulk/maintenance', body);
}

// ---------------------------------------------------------------------------
// Move a device to another organization (spec 2026-09-18 device-move-org D5)
// ---------------------------------------------------------------------------

export interface MoveDeviceOrgBody {
  orgId: string;
  siteId: string;
  acceptCurrencyMismatch?: boolean;
  /**
   * Deliberately optional and omitted on the first submit: the SERVER decides
   * whether a factor is required (403 STEP_UP_REQUIRED), so a 2FA-off
   * deployment never prompts and the client can never decide for itself that
   * it does not need one.
   */
  stepUpGrant?: string;
}

export interface MoveDeviceOrgResult {
  success: true;
  device: Record<string, unknown> | null;
  /** What the move dropped; absent in the answer of an older server. */
  lost?: MoveDeviceOrgLosses;
}

export interface MoveDeviceOrgLosses {
  customFieldValues: number;
  staticGroupMemberships: number;
}

/**
 * Relocates a device (and its tickets) to another organization of the same
 * partner. The route disconnects the agent after commit, so callers refetch
 * the device rather than trusting the echoed row.
 */
export async function moveDeviceOrg(deviceId: string, body: MoveDeviceOrgBody): Promise<MoveDeviceOrgResult> {
  return gatedRequest(`/devices/${deviceId}/move-org`, body, i18n.t('devices:deviceGroupsPage.failedToMoveDevice'), {
    timeoutMs: MOVE_DEVICE_ORG_TIMEOUT_MS
  });
}

/**
 * The move re-stamps org_id on every device-scoped table in one transaction,
 * which for a device with a lot of telemetry can outlast the 30s default
 * (#7988). The server finishes the move whether or not the browser is still
 * waiting, so a client abort only loses the answer, not the move.
 */
export const MOVE_DEVICE_ORG_TIMEOUT_MS = 5 * 60_000;
