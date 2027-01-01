import { fetchWithAuth } from '../stores/auth';
import { fetchForOrg } from './orgFetch';
import { runAction } from './runAction';
import { FINDING_INCIDENT_SOURCE_TYPE, type FindingDetail, type FindingKind, type FindingRow } from '@breeze/shared';
import { findingSourceLabel } from '../components/security/threats/findingLabels';
import { deviceDisplayLabel } from './deviceDisplayLabel';

export type IncidentSeverity = 'p1' | 'p2' | 'p3' | 'p4';
export type IncidentStatus = 'detected' | 'analyzing' | 'contained' | 'recovering' | 'closed';
/** What the status route takes. Closing has a route of its own, with a summary. */
export type IncidentStep = Exclude<IncidentStatus, 'detected' | 'closed'>;

export interface CreateIncidentInput {
  orgId: string;
  title: string;
  classification: string;
  severity: IncidentSeverity;
  summary?: string;
  affectedDevices?: string[];
  detectedAt?: string;
  sourceType?: (typeof FINDING_INCIDENT_SOURCE_TYPE)[FindingKind];
  sourceRef?: string;
}

const SEVERITY_MAP: Record<string, IncidentSeverity> = {
  critical: 'p1',
  high: 'p2',
  medium: 'p3',
  low: 'p4',
};

export function mapEdrSeverity(sev: string | null | undefined): IncidentSeverity {
  return SEVERITY_MAP[(sev ?? '').toLowerCase()] ?? 'p3';
}

function clampTitle(value: string): string {
  return value.length > 500 ? value.slice(0, 500) : value;
}

const FINDING_WORDS: Record<FindingKind, { classification: string; noun: string }> = {
  breeze: { classification: 'breeze-threat', noun: 'threat' },
  s1: { classification: 'sentinelone-threat', noun: 'threat' },
  huntress: { classification: 'huntress-incident', noun: 'incident' },
  edr: { classification: 'edr-detection', noun: 'detection' },
};

/**
 * A finding of the combined threat list -> incident. `sourceRef` is what the
 * server finds the finding by, which is not its `id` for every kind. `texts` is
 * what its source wrote about it: a row of the list does not have it.
 */
export function findingToIncident(
  row: FindingRow,
  texts?: Pick<FindingDetail, 'description' | 'recommendation'> | null,
): CreateIncidentInput {
  const { classification, noun } = FINDING_WORDS[row.kind];
  const source = findingSourceLabel(row.source);
  const device = row.device ? deviceDisplayLabel(row.device.displayName, row.device.hostname) : 'an unknown device';
  const body = texts?.recommendation || texts?.description || '';
  return {
    orgId: row.orgId,
    title: clampTitle(`${source}: ${row.title}`),
    classification,
    // Below 'low'; only a severity that is not known is taken for a medium one.
    severity: row.severity === 'info' ? 'p4' : mapEdrSeverity(row.severity),
    summary: `Promoted from ${source} ${noun} "${row.title}" on ${device}.${body ? ` ${body}` : ''}`.slice(0, 10000),
    affectedDevices: row.device ? [row.device.id] : [],
    detectedAt: row.foundAt,
    sourceType: FINDING_INCIDENT_SOURCE_TYPE[row.kind],
    sourceRef: row.incidentRef,
  };
}

export async function promoteToIncident(
  input: CreateIncidentInput,
  opts: {
    errorFallback?: string;
    suppressErrorToast?: (status: number, code: string | undefined) => boolean;
  } = {},
): Promise<{ id: string }> {
  return runAction<{ id: string }>({
    suppressErrorToast: opts.suppressErrorToast,
    request: () =>
      fetchForOrg(input.orgId, '/incidents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }),
    errorFallback: opts.errorFallback ?? 'Failed to create incident',
    // No successMessage: the caller tells. One that navigates to
    // /incidents/{id} cannot toast, for that view transition unmounts the
    // ToastContainer before the toast would render; the navigation is its
    // confirmation. One that stays links to the incident.
    parseSuccess: (data) => data as { id: string },
  });
}

/** What the toast says of an action on an incident. */
interface OutcomeCopy {
  success: string;
  failed: string;
}

const postToIncident = (id: string, path: 'status' | 'notes' | 'close', body: unknown, copy: OutcomeCopy): Promise<unknown> =>
  runAction({
    request: () =>
      fetchWithAuth(`/incidents/${encodeURIComponent(id)}/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    errorFallback: copy.failed,
    successMessage: copy.success,
  });

export const changeIncidentStatus = (id: string, status: IncidentStep, copy: OutcomeCopy) => postToIncident(id, 'status', { status }, copy);

export const addIncidentNote = (id: string, text: string, copy: OutcomeCopy) => postToIncident(id, 'notes', { text }, copy);

export const closeIncident = (id: string, texts: { summary: string; lessonsLearned?: string }, copy: OutcomeCopy) =>
  postToIncident(id, 'close', texts, copy);
