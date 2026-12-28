import { fetchWithAuth } from '../stores/auth';
import { fetchForOrg } from './orgFetch';
import { runAction } from './runAction';
import { FINDING_INCIDENT_SOURCE_TYPE, type EdrDetectionDto, type FindingDetail, type FindingKind, type FindingRow } from '@breeze/shared';
import { findingSourceLabel } from '../components/security/threats/findingLabels';
import { deviceDisplayLabel } from './deviceDisplayLabel';
import type { S1Threat, HuntressIncident } from './edr';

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

export function s1ThreatToIncident(t: S1Threat): CreateIncidentInput {
  const device = t.deviceName ?? t.deviceId ?? 'an unknown device';
  return {
    orgId: t.orgId,
    title: clampTitle(`SentinelOne: ${t.threatName ?? 'Unknown threat'}`),
    classification: 'sentinelone-threat',
    severity: mapEdrSeverity(t.severity),
    summary: `Promoted from SentinelOne threat "${t.threatName ?? 'Unknown threat'}" on ${device}.`,
    affectedDevices: t.deviceId ? [t.deviceId] : [],
    detectedAt: t.detectedAt ?? undefined,
    sourceType: 's1_threat',
    sourceRef: t.s1ThreatId,
  };
}

export function huntressIncidentToIncident(i: HuntressIncident): CreateIncidentInput {
  const device = i.deviceHostname ?? i.deviceId ?? 'an unknown device';
  const body = i.recommendation || i.description || '';
  return {
    orgId: i.orgId,
    title: clampTitle(`Huntress: ${i.title}`),
    classification: 'huntress-incident',
    severity: mapEdrSeverity(i.severity),
    summary: `Promoted from Huntress incident "${i.title}" on ${device}.${body ? ` ${body}` : ''}`.slice(0, 10000),
    affectedDevices: i.deviceId ? [i.deviceId] : [],
    detectedAt: i.reportedAt ?? undefined,
    sourceType: 'huntress_incident',
    sourceRef: i.huntressIncidentId,
  };
}

/** EDR-framework detection -> incident (#8166). `sourceRef` is the detection id; the API verifies it. */
export function edrDetectionToIncident(d: EdrDetectionDto): CreateIncidentInput {
  const label = d.providerLabel || d.provider;
  const name = d.threatName ?? d.title ?? 'Detection';
  const device = d.deviceName ?? d.breezeDeviceId ?? 'an unknown device';
  return {
    orgId: d.orgId,
    title: clampTitle(`${label}: ${name}`),
    classification: 'edr-detection',
    severity: mapEdrSeverity(d.severity),
    summary: `Promoted from ${label} detection "${name}" on ${device}.`.slice(0, 10000),
    affectedDevices: d.breezeDeviceId ? [d.breezeDeviceId] : [],
    detectedAt: d.detectedAt ?? undefined,
    sourceType: 'edr_detection',
    sourceRef: d.id,
  };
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
