import { useCallback, useMemo } from 'react';
import { usePermissions } from '../../../lib/permissions';
import { fetchWithAuth } from '../../../stores/auth';
import { readBody, useRead } from '../../shared/states';
import { certainFinding, readFindings, type NamedSource, type SourceFinding } from './sourceMatch';

interface IncidentRow {
  id: string;
  orgId?: string;
  sourceType?: string | null;
  sourceRef?: string | null;
  affectedDevices?: string[] | null;
}

/** A finding of the list, with the date that promoting it gives the incident. */
export type ListedFinding = SourceFinding & { at: string | null };

/** `unsure`: an incident names the provider's id of this finding, but another finding can be meant. */
export type PromotedIncident = { id: string } | 'unsure' | null;

/** What the route gives at once, and how many of those are read for one page of findings. */
const LIMIT = 250;
const PAGES = 4;
/** What promoting a finding of this kind gives the incident (`lib/incidents.ts`). */
const CLASSIFICATION: Record<NamedSource, string> = { s1_threat: 'sentinelone-threat', huntress_incident: 'huntress-incident' };

/**
 * The incidents that exist already for these findings. An incident carries the
 * finding's date as its own, so the ones between the first and the last date on
 * screen are read; one of a finding without a date has the day it was promoted,
 * so then all are. `findings` must be stable.
 *
 * What cannot be read, or was not reached, stays unknown: the finding then keeps
 * its button, and the server refuses a second incident.
 */
export function usePromotedIncidents(type: NamedSource, findings: readonly ListedFinding[]): {
  incidentOf(findingId: string): PromotedIncident;
  reload(): void;
} {
  const { can } = usePermissions();
  const canRead = can('alerts', 'read');
  const key = useMemo(() => {
    if (!canRead || findings.length === 0) return null;
    const params = new URLSearchParams({ classification: CLASSIFICATION[type], limit: String(LIMIT) });
    const times = findings.map((f) => Date.parse(f.at ?? ''));
    if (!times.some(Number.isNaN)) {
      params.set('startDate', new Date(Math.min(...times)).toISOString());
      params.set('endDate', new Date(Math.max(...times)).toISOString());
    }
    const orgs = new Set(findings.map((f) => f.orgId));
    const orgId = orgs.size === 1 ? findings[0]!.orgId : null;
    if (orgId) params.set('orgId', orgId);
    return JSON.stringify([params.toString(), orgId, findings.map((f) => [f.id, f.deviceId])]);
  }, [type, findings, canRead]);

  const { data, reload } = useRead<ReadonlyMap<string, PromotedIncident>>(key, async (asked, signal) => {
    const [params, orgId] = JSON.parse(asked) as [string, string | null];
    const incidents: IncidentRow[] = [];
    for (let page = 1; page <= PAGES && !signal.aborted; page += 1) {
      const body = await readBody<{ data?: IncidentRow[]; pagination?: { total?: number } }>(
        await fetchWithAuth(`/incidents?${params}&page=${page}`, { signal }),
      );
      const rows = Array.isArray(body.data) ? body.data : [];
      incidents.push(...rows.filter((row) => row.sourceType === type && row.sourceRef));
      if (rows.length < LIMIT || page * LIMIT >= (body.pagination?.total ?? 0)) break;
    }
    const named = findings.flatMap((finding) => {
      const same = incidents.filter((row) => row.sourceRef === finding.ref && row.orgId === finding.orgId);
      return same.length > 0 ? [{ finding, same }] : [];
    });
    if (named.length === 0) return new Map();
    // The other finding with the same id need not be on this page. Unread, it leaves the match to the device.
    const others = await readFindings(type, orgId ?? undefined, signal).catch(() => ({ rows: [], complete: false }));
    const known = [...others.rows, ...findings];
    return new Map(named.map(({ finding, same }) => [
      finding.id,
      same.length === 1 && certainFinding(same[0]!, known, others.complete)?.id === finding.id ? { id: same[0]!.id } : 'unsure' as const,
    ]));
  }, { keepOnFailure: () => true, timeoutMs: 60_000 }); // Up to nine pages one after the other.
  const incidentOf = useCallback((findingId: string) => data?.get(findingId) ?? null, [data]);
  return { incidentOf, reload };
}
