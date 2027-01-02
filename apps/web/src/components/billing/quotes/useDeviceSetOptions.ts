import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchWithAuth } from '../../../stores/auth';
import { fetchAllSites } from '../../../lib/fetchAllSites';
import { sharedRead } from '../../../lib/api/sharedRead';

export interface OptionList<T> {
  items: T[];
  /** Only `ready` means that `items` is an answer. */
  status: 'loading' | 'ready' | 'error';
  retry: () => Promise<void>;
}

export interface DeviceGroupOption { id: string; name: string; type: string }
export interface SiteOption { id: string; name: string }

// Every block and every line of a quote asks for both as the quote opens: one read for all of them.
function readGroups(orgId: string): Promise<DeviceGroupOption[]> {
  const path = `/device-groups?orgId=${orgId}&limit=200`;
  return sharedRead(path, async () => {
    const res = await fetchWithAuth(path);
    if (!res?.ok) throw new Error('device-group read failed');
    const body = (await res.json()) as { data?: DeviceGroupOption[] } | null;
    if (!Array.isArray(body?.data)) throw new Error('malformed device-group response');
    return body.data;
  });
}

function readSites(orgId: string): Promise<SiteOption[]> {
  const path = `/orgs/sites?organizationId=${orgId}`;
  return sharedRead(path, () => fetchAllSites<SiteOption>(path, undefined, { strictShape: true }));
}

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
  // After a customer change, the list of the previous one is no answer.
  return state.orgId === orgId
    ? { items: state.items, status: state.status, retry: load }
    : { items: [], status: 'loading', retry: load };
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
