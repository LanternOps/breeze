import { sql, type SQL } from 'drizzle-orm';
import { discoveredAssets } from '../db/schema';
import type { DiscoveredHostResult } from './discoveryWorker';

type HostPorts = Pick<DiscoveredHostResult, 'openPorts' | 'openPortsPartial' | 'methods'>;

/**
 * Which hosts of a scan answer had their ports not scanned (#15481), so the
 * ports an earlier scan stored still stand. Hosts that carry ports, also an
 * empty list, were scanned. For a host without them:
 * - an explicit null says so, and so does a partial list that names no port;
 * - an agent that understands `webCheck` sends [] when it tried every port and
 *   found none open, so in its answer a missing list says that not every port
 *   was tried. It shows itself by a [], a partial list or a `web` key anywhere
 *   in the answer, the only parts an older agent never sends;
 * - the scan's methods leave the port scan out. An empty list does not: the
 *   agent then uses its defaults, which include it. An answer that carries
 *   ports overrules the methods (the profile was edited while the scan ran).
 * Any other missing list is read as an older agent's "nothing open", as before.
 */
export function portsNotScanned(
  methods: readonly string[] | null | undefined,
  hosts: readonly HostPorts[],
): (host: HostPorts) => boolean {
  const anyPorts = hosts.some((h) => h.openPorts != null);
  const sendsEmptyLists = hosts.some((h) => h.openPortsPartial || (h.openPorts && (h.openPorts.length === 0 || h.openPorts.some((p) => p.web !== undefined))));
  const leftOut = !!methods?.length && !methods.includes('port_scan') && !anyPorts;
  return (host) => (host.openPortsPartial && !host.openPorts?.length) || (host.openPorts == null && (
    host.openPorts === null || sendsEmptyLists || leftOut
  ));
}

/**
 * The stored ports after a partial list: its ports added or updated, every
 * other stored port left as it is. Evaluated by Postgres against the stored
 * row, so a list another scan writes meanwhile is not lost. One entry per port
 * number keeps the value bounded, however many partial lists arrive.
 */
export function mergePartialPorts(ports: NonNullable<DiscoveredHostResult['openPorts']>): SQL {
  const incoming = sql`${JSON.stringify(ports)}::jsonb`;
  return sql`(select jsonb_agg(merged.entry order by (merged.entry->>'port')::numeric) from (
    select entry from jsonb_array_elements(${incoming}) as incoming(entry)
    union all
    select entry from jsonb_array_elements(
      case when jsonb_typeof(${discoveredAssets.openPorts}) = 'array' then ${discoveredAssets.openPorts} else '[]'::jsonb end
    ) as stored(entry)
    where (entry->>'port')::numeric between 0 and 65535
      and not exists (select 1 from jsonb_array_elements(${incoming}) as named(port_entry) where port_entry->'port' = entry->'port')
  ) as merged)`;
}
