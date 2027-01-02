// Which finding an incident was made from. The incident holds the id that the
// provider gave the finding, and a provider's id can occur twice in Breeze: two
// connections, one after the other, can each bring a finding with it.
import { fetchHuntressIncidents, fetchS1Threats } from '../../../lib/edr';

export type NamedSource = 's1_threat' | 'huntress_incident';

export interface SourceFinding {
  id: string;
  orgId: string;
  deviceId: string | null;
  /** The id that the provider gave it. */
  ref: string;
  name: string | null;
}

/** How far the findings are read: the pages of this size, one after the other. */
const LIMIT = 200;
const PAGES = 5;

const READ: Record<NamedSource, (query: { orgId?: string; limit: number; offset: number }) => Promise<{ rows: SourceFinding[]; total: number }>> = {
  s1_threat: async (query) => {
    const { rows, total } = await fetchS1Threats(query);
    return { rows: rows.map((r) => ({ id: r.id, orgId: r.orgId, deviceId: r.deviceId, ref: r.s1ThreatId, name: r.threatName })), total };
  },
  huntress_incident: async (query) => {
    const { rows, total } = await fetchHuntressIncidents(query);
    return { rows: rows.map((r) => ({ id: r.id, orgId: r.orgId, deviceId: r.deviceId, ref: r.huntressIncidentId, name: r.title })), total };
  },
};

/** The findings of an organization, or of all; `complete` is false when there are more than are read. */
export async function readFindings(type: NamedSource, orgId: string | undefined, signal: AbortSignal): Promise<{ rows: SourceFinding[]; complete: boolean }> {
  const rows: SourceFinding[] = [];
  for (let page = 0; page < PAGES && !signal.aborted; page += 1) {
    const found = await READ[type]({ orgId, limit: LIMIT, offset: page * LIMIT });
    rows.push(...found.rows);
    if ((page + 1) * LIMIT >= found.total) return { rows, complete: true };
  }
  return { rows, complete: false };
}

/**
 * The one finding that this incident can be about, or null when that is not
 * certain. `known`: the findings that were read; the same one may be in it twice.
 * With findings left unread, only the device that the incident names can settle it.
 */
export function certainFinding(
  incident: { orgId?: string | null; sourceRef?: string | null; affectedDevices?: readonly string[] | null },
  known: readonly SourceFinding[],
  complete: boolean,
): SourceFinding | null {
  const same = new Map(known.filter((f) => f.ref === incident.sourceRef && f.orgId === incident.orgId).map((f) => [f.id, f]));
  if (same.size !== 1) return null;
  const finding = [...same.values()][0]!;
  const devices = incident.affectedDevices ?? [];
  if (devices.length > 0) return finding.deviceId !== null && devices.includes(finding.deviceId) ? finding : null;
  return complete ? finding : null;
}
