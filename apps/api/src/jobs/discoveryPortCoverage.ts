import { sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { discoveredAssets } from '../db/schema';
import type { DiscoveredHostResult } from './discoveryWorker';

type HostPorts = Pick<DiscoveredHostResult, 'openPorts' | 'openPortsPartial'>;
type StoredPorts = NonNullable<DiscoveredHostResult['openPorts']>;

/**
 * Whether a scan says nothing about a host's ports (#15481), so the ports an
 * earlier scan stored still stand.
 *
 * An agent asked with `webCheck` sends `openPorts` on every host: null when it
 * found none open without trying every port, or scanned no ports. A partial
 * list that names no port says the same. A missing key is an older agent, which
 * leaves it out both when it found nothing open and when it scanned no ports;
 * only the methods sent with the scan tell these apart. No methods at all means
 * the agent used its defaults, which include the port scan.
 */
export function storedPortsStand(host: HostPorts, methods: readonly string[] | null | undefined): boolean {
  if (host.openPorts === null || (host.openPortsPartial && !host.openPorts?.length)) return true;
  return host.openPorts === undefined && !!methods?.length && !methods.includes('port_scan');
}

/** The ports this scan reports by itself: what a row without earlier ports of the same device stores. */
export function portsToStore(host: HostPorts): StoredPorts | null {
  return host.openPortsPartial && !host.openPorts?.length ? null : host.openPorts ?? null;
}

/**
 * The stored ports after a partial list: its ports added or updated, every
 * other stored port left as it is. One entry per valid port number (the
 * incoming one first), so at most 65535 however many partial lists arrive. A
 * stored entry whose `port` is not a port number is skipped.
 */
function mergePartialPorts(ports: StoredPorts): SQL {
  return sql`(select jsonb_agg(merged.entry order by merged.port) from (
    select distinct on (listed.port) listed.port, listed.entry from (
      select 0 as source, ord, entry, case when jsonb_typeof(entry->'port') = 'number' then (entry->>'port')::numeric end as port
      from jsonb_array_elements(${JSON.stringify(ports)}::jsonb) with ordinality as incoming(entry, ord)
      union all
      select 1, ord, entry, case when jsonb_typeof(entry->'port') = 'number' then (entry->>'port')::numeric end
      from jsonb_array_elements(
        case when jsonb_typeof(${discoveredAssets.openPorts}) = 'array' then ${discoveredAssets.openPorts} else '[]'::jsonb end
      ) with ordinality as stored(entry, ord)
    ) as listed
    where listed.port between 1 and 65535 and listed.port = trunc(listed.port)
    order by listed.port, listed.source, listed.ord
  ) as merged)`;
}

/**
 * True when the stored and the incoming MAC are both known and differ, so the
 * address belongs to another device now. Same canonical form as the worker's
 * `nicMacMatches`. Null when the incoming MAC is unknown.
 */
function otherDeviceSql(mac: string | undefined): SQL | null {
  const incoming = mac?.trim().toLowerCase().replace(/-/g, ':');
  if (!incoming) return null;
  const stored = sql`lower(replace(trim(${discoveredAssets.macAddress}), '-', ':'))`;
  return sql`coalesce(${stored} <> '' and ${stored} <> ${incoming}, false)`;
}

/**
 * Adjusts a scan's UPDATE set for a host whose ports were not all scanned.
 * Every condition is evaluated by Postgres against the stored row, so what
 * another scan writes meanwhile is not lost.
 *
 * - Ports: kept or merged, unless the address belongs to another device now.
 * - Type: the agent derives it partly from the ports, so after a partial list
 *   or null it may be a guess from fewer ports. A type an earlier scan stored
 *   is held; an unknown one, or another device's, takes the new type. A type
 *   from the vendor name alone is no scan result and can still be improved.
 */
export function applyPortCoverage(
  updateSet: PgUpdateSetSource<typeof discoveredAssets>,
  host: HostPorts & Pick<DiscoveredHostResult, 'mac'>,
  methods: readonly string[] | null | undefined,
): void {
  const otherDevice = otherDeviceSql(host.mac);
  const ports = portsToStore(host);
  if (storedPortsStand(host, methods)) {
    if (otherDevice) updateSet.openPorts = sql`case when ${otherDevice} then null else ${discoveredAssets.openPorts} end`;
    else delete updateSet.openPorts;
  } else if (host.openPortsPartial && ports) {
    const merged = mergePartialPorts(ports);
    updateSet.openPorts = otherDevice
      ? sql`case when ${otherDevice} then ${JSON.stringify(ports)}::jsonb else ${merged} end`
      : merged;
  }

  if (!host.openPortsPartial && host.openPorts !== null) return;
  const held = sql`coalesce(${discoveredAssets.detectedAssetType}::text, 'unknown') <> 'unknown'
    and coalesce(${discoveredAssets.detectedTypeSource}::text, 'agent_scan') <> 'vendor_oui'
    and not ${otherDevice ?? sql`false`}`;
  for (const column of ['assetType', 'detectedAssetType', 'detectedTypeSource'] as const) {
    const proposed = updateSet[column];
    if (proposed !== undefined) updateSet[column] = sql`case when ${held} then ${discoveredAssets[column]} else ${proposed} end`;
  }
}
