// apps/web/src/lib/api/onedrive.ts
import { fetchWithAuth } from '../../stores/auth';
import { failedRead, listIn } from './failedRead';

export type OneDriveLibrary = {
  siteId: string;
  siteName: string;
  siteUrl: string;
  driveId: string;
  listId: string;
  libraryName: string;
  tenantId: string;
  webId: string;
  spSiteId: string;
  autoMountValue: string;
};

export type OneDriveDeviceState = {
  deviceId: string;
  signedIn: boolean;
  oneDriveVersion: string | null;
  filesOnDemandOn: boolean;
  // null: unknown. The device reported more than the server stores for that
  // field (for example over 20,000 mounted libraries), so it was not stored.
  kfmFolderStates: Record<string, string> | null;
  mountedLibraries: string[] | null;
  entitledLibraries: string[] | null;
  driftEntries: Array<{ libraryId: string; displayName: string; reason: string }> | null;
  lastReportedAt: string;
};

function orgQuery(orgId?: string): string {
  return orgId ? `?orgId=${encodeURIComponent(orgId)}` : '';
}

export async function fetchM365ConnectionStatus(orgId?: string): Promise<boolean> {
  const res = await fetchWithAuth(`/m365/connection${orgQuery(orgId)}`);
  // The server answers 404 for the whole m365Routes group when the M365
  // integration feature-flag is off: there is no connection to browse with, and
  // the UI falls back to manual library-ID paste. Any other failure says
  // nothing about the connection, so it is thrown; the picker offers the paste
  // beside the error as well.
  if (res.status === 404) return false;
  if (!res.ok) throw await failedRead(res, 'Microsoft 365 connection');
  const data = (await res.json()) as { connected?: unknown };
  return data.connected === true;
}

export async function fetchOneDriveLibraries(
  orgId?: string,
): Promise<{ libraries: OneDriveLibrary[]; skippedSites: Array<{ siteId: string; code: string }> }> {
  const res = await fetchWithAuth(`/onedrive/libraries${orgQuery(orgId)}`);
  if (!res.ok) throw await failedRead(res, 'SharePoint libraries');
  const data = (await res.json()) as {
    libraries?: OneDriveLibrary[];
    skippedSites?: Array<{ siteId: string; code: string }>;
  };
  return { libraries: listIn(data.libraries, 'SharePoint libraries'), skippedSites: data.skippedSites ?? [] };
}

export async function fetchDeviceOneDriveState(deviceId: string): Promise<OneDriveDeviceState | null> {
  const res = await fetchWithAuth(`/onedrive/devices/${encodeURIComponent(deviceId)}/state`);
  if (!res.ok) throw await failedRead(res, 'OneDrive state');
  const data = (await res.json()) as { state?: OneDriveDeviceState | null } | null;
  // Null is "not reported yet"; an answer without the key is not an answer.
  if (data?.state === undefined) throw new Error('OneDrive state: malformed response');
  return data.state;
}
