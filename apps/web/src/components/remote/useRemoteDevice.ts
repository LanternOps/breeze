import type { DesktopAccessState, RemoteAccessPolicy } from '@breeze/shared';
import { fetchWithAuth } from '@/stores/auth';
import { readBody, useRead, type Read } from '../shared/states';
import type { RemoteToolOption } from './ConnectDesktopButton';

/** What the remote pages read of GET /devices/:id: which device it is, whose it is, and what Connect needs. */
export interface RemoteDevice {
  id: string;
  hostname?: string | null;
  displayName?: string | null;
  orgId?: string | null;
  orgName?: string | null;
  status?: string | null;
  isHeadless?: boolean;
  desktopAccess?: DesktopAccessState | null;
  remoteAccessPolicy?: RemoteAccessPolicy | null;
  helperLifecycleMode?: 'always-on' | 'on-demand' | null;
  remoteAccessProviders?: RemoteToolOption[];
  remoteAccessDefaultProviderId?: string | null;
  hasRemoteAccessLauncher?: boolean;
  remoteAccessLaunchSkipReason?: string | null;
}

/** The device a remote page or dialog is about. A null id reads nothing. */
export function useRemoteDevice(deviceId: string | null): Read<RemoteDevice> {
  return useRead(deviceId && `/devices/${deviceId}`, async (path, signal) =>
    readBody<RemoteDevice>(await fetchWithAuth(path, { signal })),
  );
}
