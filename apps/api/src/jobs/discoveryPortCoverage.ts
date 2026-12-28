import { sql, type SQL } from 'drizzle-orm';
import { discoveredAssets } from '../db/schema';
import type { DiscoveredHostResult } from './discoveryWorker';

type HostPorts = Pick<DiscoveredHostResult, 'openPorts' | 'openPortsPartial' | 'methods'>;

/**
 * Which hosts of a scan answer had their ports not scanned (#15481), so the
 * ports an earlier scan stored still stand. Hosts that carry ports, also an
 * empty list, were scanned. For a host without them:
 * - an explicit null says so, and so does a partial list that names no port;
 * - an agent that understands `webCheck` sends [] for a scanned host without
 *   open ports, so in its answer a missing list says so too. It shows itself
 *   by a [], a partial list or a `web` key anywhere in the answer;
 * - every agent version scans only the hosts that answered the ping, once any
 *   did, so a host found by ARP or SNMP alone was not scanned;
 * - the scan's methods leave the port scan out. An empty list does not: the
 *   agent then uses its defaults, which include it. An answer that carries
 *   ports overrules the methods (the profile was edited while the scan ran).
 * Otherwise an older agent scanned the host and found nothing open.
 */
export function portsNotScanned(
  methods: readonly string[] | null | undefined,
  hosts: readonly HostPorts[],
): (host: HostPorts) => boolean {
  const anyPorts = hosts.some((h) => h.openPorts != null);
  const sendsEmptyLists = hosts.some((h) => h.openPortsPartial || (h.openPorts && (h.openPorts.length === 0 || h.openPorts.some((p) => p.web !== undefined))));
  const anyPinged = hosts.some((h) => h.methods?.includes('ping'));
  const leftOut = !!methods?.length && !methods.includes('port_scan') && !anyPorts;
  return (host) => (host.openPortsPartial && !host.openPorts?.length) || (host.openPorts == null && (
    host.openPorts === null || sendsEmptyLists || leftOut || (anyPinged && !host.methods?.includes('ping'))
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
