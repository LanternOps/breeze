import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

import { useChatStore } from '../stores/chatStore';

/*
 * The device as the server knows it (`/helper/device-info`), shared by Home's
 * computer card and This computer. W02 (Task 12) replaces it with values read
 * on the computer, so both work offline.
 */

export interface DeviceInfo {
  hostname: string;
  osType: string;
  osVersion: string;
  status: string;
  lastSeenAt?: string;
  agentVersion?: string;
}

export interface DeviceInfoState {
  device: DeviceInfo | null;
  loading: boolean;
  failed: boolean;
}

export function useDeviceInfo(): DeviceInfoState {
  const agentConfig = useChatStore((s) => s.agentConfig);
  const [state, setState] = useState<DeviceInfoState>({ device: null, loading: !!agentConfig, failed: false });

  useEffect(() => {
    if (!agentConfig) return;
    let live = true;
    setState((s) => ({ ...s, loading: true, failed: false }));
    invoke<{ status: number; body: string }>('helper_fetch', {
      request: { url: `${agentConfig.api_url}/api/v1/helper/device-info`, method: 'GET' },
    })
      .then((res) => {
        if (!live) return;
        if (res.status < 200 || res.status >= 300) throw new Error(`device-info ${res.status}`);
        const data = JSON.parse(res.body);
        const text = (v: unknown) => (typeof v === 'string' ? v : '');
        setState({
          device: {
            hostname: text(data.hostname) || text(data.displayName),
            osType: text(data.osType),
            osVersion: text(data.osVersion),
            status: text(data.status) || 'unknown',
            lastSeenAt: text(data.lastSeenAt) || undefined,
            agentVersion: text(data.agentVersion) || undefined,
          },
          loading: false,
          failed: false,
        });
      })
      .catch((err) => {
        if (!live) return;
        console.warn('[assist] could not load device info', err);
        setState({ device: null, loading: false, failed: true });
      });
    return () => {
      live = false;
    };
  }, [agentConfig]);

  return state;
}

/** "Windows 11 23H2": the OS name and version as one line. */
export function systemLine(device: DeviceInfo): string {
  return `${device.osType} ${device.osVersion}`.trim();
}
