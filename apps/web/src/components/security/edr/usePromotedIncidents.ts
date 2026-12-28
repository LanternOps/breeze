import { useCallback, useMemo } from 'react';
import type { CreateIncidentInput } from '../../../lib/incidents';
import { usePermissions } from '../../../lib/permissions';
import { fetchWithAuth } from '../../../stores/auth';
import { readBody, useRead } from '../../shared/states';

interface IncidentRow {
  id: string;
  orgId?: string;
  sourceType?: string | null;
  sourceRef?: string | null;
}

/** What the route gives at once, and how many of those are read for one page of findings. */
const LIMIT = 250;
const PAGES = 4;
const keyOf = (orgId: string | undefined, type: string | null | undefined, ref: string | null | undefined): string => JSON.stringify([orgId, type, ref]);

/**
 * The incidents that exist already for these findings. An incident carries the
 * finding's date as its own, so the ones between the first and the last date on
 * screen are read. `findings` is what promoting each one would send.
 *
 * What cannot be read, or was not reached, stays unknown: the finding then keeps
 * its button, and the server refuses a second incident.
 */
export function usePromotedIncidents(findings: readonly CreateIncidentInput[]): {
  incidentOf(finding: CreateIncidentInput): string | null;
  reload(): void;
} {
  const { can } = usePermissions();
  const canRead = can('alerts', 'read');
  const query = useMemo(() => {
    const dated = findings.filter((f) => f.detectedAt && !Number.isNaN(Date.parse(f.detectedAt)));
    if (!canRead || dated.length === 0) return null;
    const times = dated.map((f) => Date.parse(f.detectedAt!));
    const params = new URLSearchParams({
      classification: dated[0]!.classification,
      startDate: new Date(Math.min(...times)).toISOString(),
      endDate: new Date(Math.max(...times)).toISOString(),
      limit: String(LIMIT),
    });
    const orgs = new Set(dated.map((f) => f.orgId));
    if (orgs.size === 1 && dated[0]!.orgId) params.set('orgId', dated[0]!.orgId);
    return params.toString();
  }, [findings, canRead]);
  const { data, reload } = useRead<ReadonlyMap<string, string>>(query, async (params, signal) => {
    const found = new Map<string, string>();
    for (let page = 1; page <= PAGES && !signal.aborted; page += 1) {
      const body = await readBody<{ data?: IncidentRow[]; pagination?: { total?: number } }>(
        await fetchWithAuth(`/incidents?${params}&page=${page}`, { signal }),
      );
      const rows = Array.isArray(body.data) ? body.data : [];
      for (const row of rows) if (row.sourceRef) found.set(keyOf(row.orgId, row.sourceType, row.sourceRef), row.id);
      if (rows.length < LIMIT || page * LIMIT >= (body.pagination?.total ?? 0)) break;
    }
    return found;
  }, { keepOnFailure: () => true });
  const incidentOf = useCallback(
    (f: CreateIncidentInput) => (f.sourceRef ? data?.get(keyOf(f.orgId, f.sourceType, f.sourceRef)) ?? null : null),
    [data],
  );
  return { incidentOf, reload };
}
