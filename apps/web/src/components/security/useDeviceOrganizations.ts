import { loadDevicePage } from '../../lib/deviceList/deviceListClient';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useRead } from '../shared/states';

/**
 * Whose each device is, for an answer that names devices without their
 * organization. Asked only while all organizations are in view, by hostname,
 * and matched by id. The answer: the organization's name; `null` when it cannot be told,
 * `undefined` while it is read or when one organization is in view.
 */
export function useDeviceOrganizations(devices: ReadonlyArray<{ id: string; hostname: string }>): (id: string) => string | null | undefined {
  const all = useOrgScope().scope === 'all';
  const hostnames = [...new Set(devices.map((device) => device.hostname))].sort();
  const { data, error } = useRead(all && hostnames.length > 0 ? JSON.stringify(hostnames) : null, async (_key, signal) => {
    const page = await loadDevicePage({
      scope: {},
      class: 'agent',
      filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'in', value: hostnames }] },
      page: 1,
      pageSize: 100,
    }, signal);
    return new Map(page.rows.map((row) => [row.id, row.orgName]));
  });
  return (id) => {
    if (!all || (!data && !error)) return undefined;
    return data?.get(id) ?? null;
  };
}
