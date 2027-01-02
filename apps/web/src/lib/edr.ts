import { fetchWithAuth } from '../stores/auth';
import { fetchForOrg, type OrgRequestInit } from './orgFetch';
import { throwIfNotOk } from './httpError';
import { runAction, type RunActionOptions } from './runAction';
import { showToast } from '../components/shared/Toast';

export type S1ThreatActionType = 'kill' | 'quarantine' | 'rollback';

export interface S1Threat {
  id: string;
  s1ThreatId: string;
  orgId: string;
  integrationId: string;
  deviceId: string | null;
  deviceName: string | null;
  deviceDisplayName?: string | null;
  threatName: string | null;
  classification: string | null;
  severity: string | null;
  status: string;
  processName: string | null;
  filePath: string | null;
  mitreTactics: unknown;
  detectedAt: string | null;
  resolvedAt: string | null;
  updatedAt: string;
  details: unknown;
  /** True when the row was synced from an integration that is no longer connected. */
  integrationDisconnected?: boolean;
}

export interface HuntressIncident {
  id: string;
  orgId: string;
  integrationId: string;
  deviceId: string | null;
  deviceHostname: string | null;
  deviceDisplayName?: string | null;
  huntressIncidentId: string;
  severity: string | null;
  category: string | null;
  title: string;
  description: string | null;
  recommendation: string | null;
  status: string;
  reportedAt: string | null;
  resolvedAt: string | null;
  details: unknown;
  createdAt: string;
  updatedAt: string;
  /** True when the row was synced from an integration that is no longer connected. */
  integrationDisconnected?: boolean;
}

export interface S1ThreatFilters {
  orgId?: string;
  deviceId?: string;
  status?: string;
  severity?: string;
  search?: string;
  start?: string;
  end?: string;
  limit?: number;
  offset?: number;
}

export interface HuntressIncidentFilters {
  orgId?: string;
  deviceId?: string;
  status?: string;
  severity?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

function toParams(filters: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

export async function fetchS1Threats(filters: S1ThreatFilters = {}): Promise<{ rows: S1Threat[]; total: number }> {
  const qs = toParams({ limit: 100, ...filters });
  const res = await fetchWithAuth(`/s1/threats?${qs}`);
  // HttpError (not a bare Error) so a 403 survives the throw and callers can tell
  // "you may not see this" from "this broke, try again" (#2472).
  throwIfNotOk(res);
  const body = await res.json();
  if (!Array.isArray(body?.data)) throw new Error('[edr] /s1/threats: the answer holds no list');
  return { rows: body.data as S1Threat[], total: Number(body?.pagination?.total ?? body.data.length) };
}

// Huntress returns a flat { data, total, limit, offset } envelope, not S1's { data, pagination } shape.
export async function fetchHuntressIncidents(
  filters: HuntressIncidentFilters = {},
): Promise<{ rows: HuntressIncident[]; total: number }> {
  const qs = toParams({ limit: 100, ...filters });
  const res = await fetchWithAuth(`/huntress/incidents?${qs}`);
  // HttpError (not a bare Error) so a 403 survives the throw and callers can tell
  // "you may not see this" from "this broke, try again" (#2472).
  throwIfNotOk(res);
  const body = await res.json();
  if (!Array.isArray(body?.data)) throw new Error('[edr] /huntress/incidents: the answer holds no list');
  return { rows: body.data as HuntressIncident[], total: Number(body?.total ?? body.data.length) };
}

/**
 * Whether this device is covered by its org's ACTIVE SentinelOne integration
 * (#12789). The legacy isolate buttons target SentinelOne only, so they render
 * only when this is true; any error reads as false (fail closed).
 */
export async function fetchS1DeviceActive(orgId: string, deviceId: string): Promise<boolean> {
  const res = await fetchWithAuth(`/s1/device-status?${toParams({ orgId, deviceId })}`);
  throwIfNotOk(res);
  const body = await res.json();
  return body?.data?.active === true;
}

export async function isolateDevice(
  orgId: string,
  deviceId: string,
  isolate: boolean,
  messages?: { success: string; error: string },
): Promise<void> {
  await runAction({
    request: () =>
      fetchForOrg(orgId, '/s1/isolate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, deviceIds: [deviceId], isolate }),
      }),
    errorFallback: messages?.error ?? (isolate ? 'Failed to isolate device' : 'Failed to remove isolation'),
    // SentinelOne accepting the request is not the device being isolated
    // (it may be offline): say "requested", never "isolated" (#12789).
    successMessage: messages?.success ?? (isolate ? 'Isolation requested' : 'Isolation removal requested'),
  });
}

/**
 * Asks SentinelOne to act on one threat. The route answers 200 with `warnings`,
 * which this gives back, when the request went out but something about it did not work.
 */
export async function requestS1ThreatAction(
  orgId: string,
  threatId: string,
  action: S1ThreatActionType,
  options: Pick<RunActionOptions<unknown>, 'errorFallback' | 'suppressErrorToast'>,
): Promise<string[]> {
  const answer = await runAction<{ warnings?: unknown } | null>({
    ...options,
    request: () =>
      fetchForOrg(orgId, '/s1/threat-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action, threatIds: [threatId] }),
      }),
  });
  return Array.isArray(answer?.warnings) ? answer.warnings.filter((w): w is string => typeof w === 'string' && w !== '') : [];
}

/** What the route says of a request that went out. */
export interface S1ThreatActionAnswer {
  /** The ids it did not find, so nothing was requested for them; null when the answer does not say. */
  unmatched: string[] | null;
  warnings: string[];
}

/** The most ids that `/s1/threat-action` takes in one request. */
export const S1_THREAT_IDS_MAX = 200;

/** One request for several threats of one organization, at most `S1_THREAT_IDS_MAX`. */
export async function sendS1ThreatActions(
  orgId: string,
  threatIds: string[],
  action: S1ThreatActionType,
  { beforeSend, onAnswer, ...options }: Pick<RunActionOptions<unknown>, 'errorFallback' | 'suppressErrorToast'> & Pick<OrgRequestInit, 'beforeSend' | 'onAnswer'>,
): Promise<S1ThreatActionAnswer> {
  const answer = await runAction<{ data?: { unmatchedThreatIds?: unknown }; warnings?: unknown } | null>({
    ...options,
    request: () =>
      fetchForOrg(orgId, '/s1/threat-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId, action, threatIds }),
        beforeSend,
        onAnswer,
      }),
  });
  const unmatched = answer?.data?.unmatchedThreatIds;
  return {
    unmatched: Array.isArray(unmatched) ? unmatched.map(String) : null,
    warnings: Array.isArray(answer?.warnings) ? answer.warnings.filter((w): w is string => typeof w === 'string' && w !== '') : [],
  };
}

/** One action on one threat, and what the toast says of it. */
export async function runS1ThreatAction(
  orgId: string,
  threatId: string,
  action: S1ThreatActionType,
  messages: { success: string; warning: string; error: string },
): Promise<void> {
  const warnings = await requestS1ThreatAction(orgId, threatId, action, { errorFallback: messages.error });
  showToast(
    warnings.length > 0
      ? { type: 'warning', message: messages.warning, detail: warnings.join(' ') }
      : { type: 'success', message: messages.success },
  );
}
