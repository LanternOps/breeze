import type { DiscoveredHostResult } from './discoveryWorker';

/**
 * Which hosts of a scan answer had their ports not scanned (#15481), so the
 * ports an earlier scan stored still stand. Hosts that carry ports, also an
 * empty list, were scanned. For a host without them:
 * - an explicit null says so;
 * - an agent that understands `webCheck` sends [] for a scanned host without
 *   open ports, so in its answer a missing list says so too. It shows itself
 *   by a [] or a `web` key anywhere in the answer;
 * - every agent version scans only the hosts that answered the ping, once any
 *   did, so a host found by ARP or SNMP alone was not scanned;
 * - the scan's methods leave the port scan out. An empty list does not: the
 *   agent then uses its defaults, which include it. An answer that carries
 *   ports overrules the methods (the profile was edited while the scan ran).
 * Otherwise an older agent scanned the host and found nothing open.
 */
export function portsNotScanned(
  methods: readonly string[] | null | undefined,
  hosts: ReadonlyArray<Pick<DiscoveredHostResult, 'openPorts' | 'methods'>>,
): (host: Pick<DiscoveredHostResult, 'openPorts' | 'methods'>) => boolean {
  const anyPorts = hosts.some((h) => h.openPorts != null);
  const sendsEmptyLists = hosts.some((h) => h.openPorts && (h.openPorts.length === 0 || h.openPorts.some((p) => p.web !== undefined)));
  const anyPinged = hosts.some((h) => h.methods?.includes('ping'));
  const leftOut = !!methods?.length && !methods.includes('port_scan') && !anyPorts;
  return (host) => host.openPorts == null && (
    host.openPorts === null || sendsEmptyLists || leftOut || (anyPinged && !host.methods?.includes('ping'))
  );
}
