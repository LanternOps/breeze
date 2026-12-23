import { fetchWithAuth } from '../../stores/auth';

/** One row of `GET /devices/:id/broken-installs` (an app a winget update left missing). */
export interface BrokenInstall {
  id: string;
  provider: string;
  packageId: string;
  /** The app's name when the record opened (#14618); null when nothing named it. */
  displayName: string | null;
  status: 'open' | 'restored' | 'recovered' | 'dismissed';
  fromVersion: string | null;
  failedVersion: string | null;
  restoreResult: 'restored' | 'failed' | 'not_attempted' | null;
  openedAt: string;
  closedAt: string | null;
  lastVerifiedAt: string | null;
  nextVerifyAt: string | null;
  alertId: string | null;
}

export type RepairTarget = 'previous' | 'latest';

const base = (deviceId: string, recordId?: string) =>
  `/devices/${encodeURIComponent(deviceId)}/broken-installs${recordId ? `/${encodeURIComponent(recordId)}` : ''}`;

/** The device's records (open, and closed in the last 7 days). Throws on a failed read. */
export async function listBrokenInstalls(deviceId: string): Promise<BrokenInstall[]> {
  const res = await fetchWithAuth(base(deviceId));
  if (!res.ok) throw new Error(`broken installs: ${res.status}`);
  const body = (await res.json()) as { data?: BrokenInstall[] };
  return Array.isArray(body.data) ? body.data : [];
}

/** The three mutations return the raw response, for `runAction` to read. */
export const repairBrokenInstall = (deviceId: string, recordId: string, target: RepairTarget) =>
  fetchWithAuth(`${base(deviceId, recordId)}/repair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target }) });

export const recheckBrokenInstall = (deviceId: string, recordId: string) =>
  fetchWithAuth(`${base(deviceId, recordId)}/recheck`, { method: 'POST' });

export const dismissBrokenInstall = (deviceId: string, recordId: string) =>
  fetchWithAuth(`${base(deviceId, recordId)}/dismiss`, { method: 'POST' });
