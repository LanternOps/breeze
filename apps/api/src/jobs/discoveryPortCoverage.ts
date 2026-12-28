import { sql, type SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { discoveredAssets } from '../db/schema';
import type { DiscoveredAssetDetectionSource } from '../services/discoveredAssetClassification';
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
 * A MAC address in the form that is compared: the rule of `macComparisonKey`
 * (services/assetApproval.ts) in SQL, so every usual notation of one address is equal.
 */
function macKeySql(mac: SQL): SQL {
  const plain = sql`lower(trim(${mac}))`;
  const compact = sql`regexp_replace(${plain}, '[:.-]', '', 'g')`;
  return sql`(case when ${compact} ~ '^[0-9a-f]{12}$' then ${compact} else ${plain} end)`;
}

/**
 * True when the stored and the incoming MAC are both known and differ, so the
 * address belongs to another device now. Null when the incoming MAC is unknown.
 */
function otherDeviceSql(mac: string | undefined): SQL | null {
  const incoming = mac?.trim();
  if (!incoming) return null;
  const stored = macKeySql(sql`${discoveredAssets.macAddress}`);
  return sql`coalesce(${stored} <> '' and ${stored} <> ${macKeySql(sql`${incoming}::text`)}, false)`;
}

/**
 * The types the agent gives a host because a port is absent (`classifyType` in
 * agent/internal/discovery/classify.go): a workstation shows no server port, and
 * a gateway address is a router while it shows no SSH or RDP.
 */
const TYPES_FROM_ABSENT_PORTS: readonly string[] = ['workstation', 'router'];

/**
 * Adjusts a scan's UPDATE set for what the scan knows about the host's ports
 * and for an address that belongs to another device now. Every condition is
 * evaluated by Postgres against the stored row, so what another scan writes
 * meanwhile is not lost.
 *
 * - Ports: kept or merged, unless the address belongs to another device.
 * - Type after a partial list: a type an earlier scan stored is held against
 *   one that a port not tried may contradict. SNMP data makes the new type an
 *   observation, so it is taken; so is a type for an unknown one, or for one
 *   that came from the vendor name alone. After null the ports gave no type,
 *   so a new one is an observation too.
 * - Type of another device: this scan's own answer, 'unknown' when it has none.
 *   The stored detection, however strong its source, was about the earlier
 *   device. Only a type a person set stays.
 */
export function applyPortCoverage(
  updateSet: PgUpdateSetSource<typeof discoveredAssets>,
  host: HostPorts & Pick<DiscoveredHostResult, 'mac' | 'assetType' | 'snmpData'>,
  methods: readonly string[] | null | undefined,
  classification: { type: (typeof discoveredAssets.$inferSelect)['assetType']; source: DiscoveredAssetDetectionSource } | null,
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

  const typeColumns = ['assetType', 'detectedAssetType', 'detectedTypeSource'] as const;
  if (host.openPortsPartial && !host.snmpData && TYPES_FROM_ABSENT_PORTS.includes(host.assetType)) {
    const held = sql`coalesce(${discoveredAssets.detectedAssetType}::text, 'unknown') <> 'unknown'
      and coalesce(${discoveredAssets.detectedTypeSource}::text, 'agent_scan') <> 'vendor_oui'`;
    for (const column of typeColumns) {
      updateSet[column] = sql`case when ${held} then ${discoveredAssets[column]} else ${updateSet[column]} end`;
    }
  }
  if (otherDevice) {
    const own = {
      assetType: sql`case when ${discoveredAssets.typeSource} = 'manual' then ${discoveredAssets.assetType} else ${classification?.type ?? 'unknown'} end`,
      detectedAssetType: sql`${classification?.type ?? null}`,
      detectedTypeSource: sql`${classification?.source ?? null}`,
    };
    for (const column of typeColumns) {
      updateSet[column] = sql`case when ${otherDevice} then ${own[column]} else ${updateSet[column] ?? discoveredAssets[column]} end`;
    }
  }
}
