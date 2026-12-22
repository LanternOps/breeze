import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';
import { fetchAllSites } from '../../../lib/fetchAllSites';

export interface OptionList<T> {
  items: T[];
  /** Only `ready` means that `items` is an answer. */
  status: 'loading' | 'ready' | 'error';
  retry: () => void;
}

export interface DeviceGroupOption { id: string; name: string; type: string }
export interface SiteOption { id: string; name: string }

async function readGroups(orgId: string): Promise<DeviceGroupOption[]> {
  const res = await fetchWithAuth(`/device-groups?orgId=${orgId}&limit=200`);
  if (!res?.ok) throw new Error('device-group read failed');
  const body = (await res.json()) as { data?: DeviceGroupOption[] } | null;
  if (!Array.isArray(body?.data)) throw new Error('malformed device-group response');
  return body.data;
}

const readSites = (orgId: string) =>
  fetchAllSites<SiteOption>(`/orgs/sites?organizationId=${orgId}`, undefined, { strictShape: true });

function useOptionList<T>(orgId: string, enabled: boolean, read: (orgId: string) => Promise<T[]>): OptionList<T> {
  const [state, setState] = useState<{ orgId: string; items: T[]; status: OptionList<T>['status'] }>({ orgId, items: [], status: 'loading' });
  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setState({ orgId, items: [], status: 'loading' });
    try {
      const items = await read(orgId);
      if (mine === seq.current) setState({ orgId, items, status: 'ready' });
    } catch {
      if (mine === seq.current) setState({ orgId, items: [], status: 'error' });
    }
  }, [orgId, read]);
  useEffect(() => {
    if (enabled) void load();
    return () => { seq.current += 1; };
  }, [enabled, load]);
  const retry = useCallback(() => { void load(); }, [load]);
  // After a customer change, the list of the previous one is no answer.
  return state.orgId === orgId
    ? { items: state.items, status: state.status, retry }
    : { items: [], status: 'loading', retry };
}

/**
 * The sites and device groups a device-set line can be limited to. Each list
 * says whether it was read, because a missing one must block the choice: with
 * an unread site list "All sites" is the only option left, and the line would
 * be priced for every device.
 */
export function useDeviceSetOptions(orgId: string, enabled = true) {
  return {
    groups: useOptionList(orgId, enabled, readGroups),
    sites: useOptionList(orgId, enabled, readSites),
  };
}
