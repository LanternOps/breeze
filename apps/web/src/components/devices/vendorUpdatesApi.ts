import type { OemCategory, OemLane, OemNotRunReason, OemOutcome, OemUpdateRunResult } from '@breeze/shared';
import { readJsonBody } from '@/lib/readJsonBody';
import { fetchWithAuth } from '../../stores/auth';

/** GET /devices/:id/oem-updates/status (apps/api/src/routes/devices/oemUpdates.ts). */
export type OemDisplayState =
  | 'up_to_date'
  | 'overdue'
  | 'failing'
  | 'not_supported'
  | 'not_managed'
  | 'waiting_for_reboot'
  | 'reboot_overdue';

export type OemLastRun = {
  lane: OemLane | null;
  toolVersion: string | null;
  lastOutcome: OemOutcome | null;
  lastErrorCode: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  installedCount: number;
  failedCount: number;
  rebootRequired: boolean;
  rebootPendingSince: string | null;
  biosVersionBefore: string | null;
  biosVersionAfter: string | null;
};

export type OemStatusView = {
  displayState: OemDisplayState;
  /** Null when no run could reach this device, including with the feature off. */
  lane: OemLane | null;
  /**
   * Run Now sends the read-only observation instead of a run (vendor canary,
   * #11065 observe-first). Absent from an older API: false.
   */
  observe?: boolean;
  status: OemLastRun | null;
  gates: Record<OemCategory, 'open' | 'closed'>;
  /** Why an assigned policy still runs nothing here. Null for no such reason; absent from an older API. */
  notRunReason?: OemNotRunReason | null;
  /** The policy that reason is about. Null without a reason; absent from an older API. */
  policyName?: string | null;
};

export type OemRunItem = OemUpdateRunResult['items'][number];

/** A finished read-only observation, summarised by the API (lane, verdict, names only). */
export type OemObservationView = {
  lane: string;
  verdict: 'observed' | 'observed_with_errors' | 'platform_unsupported' | 'invalid';
  tools: string[];
  conflicts: string[];
};

/** GET /devices/:id/oem-updates/history. */
export type OemRunView = {
  commandId: string;
  /** `observe` for a read-only observation. Absent from an older API: a run. */
  kind?: 'run' | 'observe';
  observation?: OemObservationView | null;
  trigger: 'scheduled' | 'on_demand' | null;
  status: string;
  outcome: OemOutcome | null;
  errorCode: string | null;
  toolVersion: string | null;
  items: OemRunItem[];
  createdAt: string;
  completedAt: string | null;
  actor: { id: string; name: string | null; email: string | null } | null;
};

export type OemStatusRead =
  | { kind: 'ok'; view: OemStatusView }
  /** Refused, or not this feature's shape: nothing to show and nothing to report. */
  | { kind: 'hidden' }
  | { kind: 'error' };

function isStatusView(value: unknown): value is OemStatusView {
  if (!value || typeof value !== 'object') return false;
  const { displayState, lane, gates } = value as Record<string, unknown>;
  return typeof displayState === 'string'
    && (lane === null || typeof lane === 'string')
    && Boolean(gates) && typeof gates === 'object';
}

export async function readOemStatus(deviceId: string): Promise<OemStatusRead> {
  let response: Response;
  try {
    response = await fetchWithAuth(`/devices/${deviceId}/oem-updates/status`);
  } catch {
    return { kind: 'error' };
  }
  if (!response) return { kind: 'error' };
  // 401: the app goes to the sign-in page by itself.
  if ([401, 403, 404].includes(response.status)) return { kind: 'hidden' };
  if (!response.ok) return { kind: 'error' };
  try {
    const body = await readJsonBody(response);
    return isStatusView(body) ? { kind: 'ok', view: body } : { kind: 'hidden' };
  } catch {
    return { kind: 'error' };
  }
}

/** The action lives in the page header and the section on a tab: this is how the section hears. */
export const OEM_RUN_QUEUED_EVENT = 'breeze:oem-update-run-queued';

export function announceOemRunQueued(deviceId: string): void {
  window.dispatchEvent(new CustomEvent(OEM_RUN_QUEUED_EVENT, { detail: { deviceId } }));
}

/** Vendor tool product names an observation can report, not translated (locales/TERMINOLOGY.md). */
export const OEM_OBSERVE_TOOL_NAMES: Record<string, string> = {
  hpia: 'HP Image Assistant',
  hp_cmsl: 'HP Client Management Script Library',
  lenovo_system_update: 'Lenovo System Update',
  lenovo_thin_installer: 'Lenovo Thin Installer',
  lenovo_lsuclient: 'LSUClient',
  lenovo_client_update: 'Lenovo.Client.Update',
};

/** Product names, not translated (locales/TERMINOLOGY.md). */
export const OEM_VENDOR_NAMES: Record<OemLane, string> = {
  dell: 'Dell',
  surface: 'Microsoft Surface',
  hp: 'HP',
  lenovo: 'Lenovo',
};
