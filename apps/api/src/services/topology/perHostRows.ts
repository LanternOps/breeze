import { topologyPositiveKeys } from './collectionFactKeys';
import type { TopologySourceSection } from './collectionTypes';

// Values of the operating systems, as the agent reports them in `osFlags`.
const DARWIN_RTF_HOST = 0x4;
const DARWIN_RTF_DYNAMIC = 0x10;
const DARWIN_RTF_WASCLONED = 0x20000;
const LINUX_RTM_F_CLONED = 0x200;

/**
 * A route that the operating system made by itself for one remote host. macOS
 * keeps one for each host the computer talks to, so the rows would be a record of
 * its traffic. The map uses default routes only. Agents leave these rows out; this
 * covers agents that do not yet. The migration
 * `2027-02-28-233000-topology-per-host-rows.sql` applies the same rule to stored rows.
 */
export function isPerHostRoute(contextKey: string, osFlags: number): boolean {
  if (contextKey.startsWith('darwin:')) {
    return (osFlags & DARWIN_RTF_HOST) !== 0 && (osFlags & (DARWIN_RTF_WASCLONED | DARWIN_RTF_DYNAMIC)) !== 0;
  }
  if (contextKey.startsWith('linux:')) return (osFlags & LINUX_RTM_F_CLONED) !== 0;
  return false;
}

/**
 * A neighbor without a state that says anything. On a link that resolves no
 * addresses (WireGuard, tun, ARP off) Linux keeps one for each host the computer
 * talks to, some with a link address that the kernel filled in.
 */
export function isPerHostNeighbor(contextKey: string, row: { state: string }): boolean {
  return contextKey.startsWith('linux:') && row.state === 'unknown';
}

/**
 * The section as it is stored. `contentDigest` stays the agent's own: it names what
 * the agent sent, and the next "unchanged" report is compared with it.
 */
export function withoutPerHostRows<S extends TopologySourceSection>(section: S): S {
  const all: readonly unknown[] = section.rows;
  let rows = all;
  if (section.kind === 'routes') rows = section.rows.filter((row) => !isPerHostRoute(section.contextKey, row.osFlags));
  else if (section.kind === 'neighbors') rows = section.rows.filter((row) => !isPerHostNeighbor(section.contextKey, row));
  return rows.length === all.length ? section : { ...section, rows, rowCount: rows.length };
}

/**
 * A stored baseline without such rows. An API of an earlier release that still ran
 * after the migration may have stored them. The keys of the rows go too: a key is a
 * hash of its row, so it names the host as well.
 */
export function withoutPerHostBaseline(baseline: Record<string, unknown>): Record<string, unknown> {
  const section = baseline.section as TopologySourceSection | undefined;
  if (!section) return baseline;
  const kept = withoutPerHostRows(section);
  if (kept === section) return baseline;
  if (!Array.isArray(baseline._knownKeys)) return { ...baseline, section: kept };
  const keptKeys = new Set(topologyPositiveKeys(kept));
  const gone = new Set(topologyPositiveKeys(section).filter((key) => !keptKeys.has(key)));
  return { ...baseline, section: kept, _knownKeys: (baseline._knownKeys as string[]).filter((key) => !gone.has(key)) };
}
