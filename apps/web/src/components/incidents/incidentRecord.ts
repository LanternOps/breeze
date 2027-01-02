import type { TFunction } from 'i18next';
import type { IncidentFindingLink } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import type { CreateIncidentInput, IncidentSeverity, IncidentStatus } from '@/lib/incidents';

export interface Incident {
  id: string;
  orgId?: string;
  title: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  classification: string | null;
  summary: string | null;
  /** Null when nobody has it, or when the viewer may not see who does. */
  assigneeName?: string | null;
  detectedAt: string;
  containedAt: string | null;
  resolvedAt: string | null;
  closedAt: string | null;
  /** Device ids only; the answer does not carry their names. */
  affectedDevices?: string[];
  /** The finding it was promoted from: which provider's, and the id by which that one is known. */
  sourceType?: CreateIncidentInput['sourceType'] | null;
  sourceRef?: string | null;
}

export interface TimelineEntry {
  at: string;
  type: string;
  actor: string | null;
  summary: string;
  metadata?: Record<string, unknown> | null;
}

export interface ActionEntry {
  id: string;
  actionType: string;
  description: string | null;
  executedBy: string | null;
  status: string;
  reversible: boolean;
  reversed: boolean;
  executedAt: string;
}

export interface EvidenceEntry {
  id: string;
  evidenceType: string;
  description: string | null;
  collectedAt: string;
  collectedBy: string | null;
  hash: string | null;
  storagePath: string | null;
}

/** One read of `GET /incidents/:id`. */
export interface IncidentRecord {
  incident: Incident;
  timeline: TimelineEntry[];
  actions: ActionEntry[];
  evidence: EvidenceEntry[];
  /**
   * The finding it was promoted from. Null when there is none, when it is gone or
   * when the viewer may not see it; absent from a server that does not say.
   */
  finding?: IncidentFindingLink | null;
}

export type T = TFunction<'common'>;

const KEY = 'longTail.incidents.IncidentDetailPage';

export const STATUS_ROLE: Record<IncidentStatus, StatusPillRole> = {
  detected: 'danger',
  analyzing: 'warning',
  contained: 'info',
  recovering: 'info',
  closed: 'neutral',
};

const STATUSES: ReadonlySet<unknown> = new Set(Object.keys(STATUS_ROLE));
const ACTORS: ReadonlySet<string> = new Set(['brain', 'user', 'system']);
const CLASSIFICATIONS: ReadonlySet<string> = new Set([
  'malware', 'ransomware', 'phishing', 'data_breach', 'unauthorized_access', 'denial_of_service', 'insider_threat', 'other',
]);
const ACTION_TYPES: ReadonlySet<string> = new Set(['process_kill', 'network_isolation', 'account_disable', 'usb_block']);
const ACTION_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed', 'failed', 'cancelled']);
const EVIDENCE_TYPES: ReadonlySet<string> = new Set(['file', 'log', 'screenshot', 'memory', 'network']);

/** A code that Breeze has no words for: free text of whoever recorded it. */
const plain = (code: string): string => {
  const words = code.replace(/[_-]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const known = (t: T, codes: ReadonlySet<string>, group: string, code: string): string =>
  codes.has(code) ? t(/* i18n-dynamic */ `${KEY}.${group}.${code}`) : plain(code);

export const statusLabel = (t: T, status: IncidentStatus): string => t(/* i18n-dynamic */ `${KEY}.status.${status}`);
export const classificationLabel = (t: T, code: string): string => known(t, CLASSIFICATIONS, 'classification', code);
export const actionTypeLabel = (t: T, code: string): string => known(t, ACTION_TYPES, 'actionType', code);
export const actionStatusLabel = (t: T, code: string): string => known(t, ACTION_STATUSES, 'actionStatus', code);
export const evidenceTypeLabel = (t: T, code: string): string => known(t, EVIDENCE_TYPES, 'evidenceType', code);

/** Technician, Breeze AI or System; an actor Breeze does not know passes through. */
export const actorLabel = (t: T, actor: string): string =>
  ACTORS.has(actor) ? t(/* i18n-dynamic */ `${KEY}.actors.${actor}`) : actor;

/** Who did a step: the person, when the entry names one. */
export function entryAuthor(t: T, entry: TimelineEntry): string | null {
  const name = entry.metadata?.userName;
  if (typeof name === 'string' && name.trim()) return name;
  return entry.actor ? actorLabel(t, entry.actor) : null;
}

/** What happened. A status step is told from its two statuses, and not in the server's English. */
export function entrySummary(t: T, entry: TimelineEntry): string {
  const { previousStatus: from, status: to } = entry.metadata ?? {};
  if (entry.type === 'status_changed' && STATUSES.has(from) && STATUSES.has(to)) {
    return t('longTail.incidents.IncidentDetailPage.timeline.statusChanged', {
      from: statusLabel(t, from as IncidentStatus),
      to: statusLabel(t, to as IncidentStatus),
    });
  }
  return entry.summary;
}

// Legacy rows written by the (removed) timeline enricher carry no content.
const EMPTY_ENRICHER_SUMMARY = 'Added baseline timeline context for open incident';
export const hasContent = (entry: TimelineEntry): boolean =>
  !(entry.type === 'timeline_enriched' && entry.summary === EMPTY_ENRICHER_SUMMARY);

/** What was learned, as written when the incident was closed. */
export function lessonsLearned(timeline: readonly TimelineEntry[]): string | null {
  const text = timeline.find((e) => e.type === 'incident_closed')?.metadata?.lessonsLearned;
  return typeof text === 'string' && text.trim() ? text : null;
}

/** When an action was reversed. Only the timeline keeps it, so it can be unknown. */
export function reversedAt(timeline: readonly TimelineEntry[], actionId: string): string | null {
  return timeline.findLast((e) => e.type === 'containment_released' && e.metadata?.actionId === actionId)?.at ?? null;
}

export type IncidentDates = Pick<Incident, 'detectedAt' | 'containedAt' | 'resolvedAt' | 'closedAt'>;

/** The dates that are known, as "Detected: <date>". */
export function incidentDates(t: T, incident: IncidentDates, format: (at: string) => string = formatDateTime): string[] {
  const dates: Array<[string, string | null]> = [
    [t('longTail.incidents.IncidentDetailPage.dates.detected'), incident.detectedAt],
    [t('longTail.incidents.IncidentDetailPage.dates.contained'), incident.containedAt],
    [t('longTail.incidents.IncidentDetailPage.dates.resolved'), incident.resolvedAt],
    [t('longTail.incidents.IncidentDetailPage.dates.closed'), incident.closedAt],
  ];
  return dates.flatMap(([label, at]) => (at ? [`${label}: ${format(at)}`] : []));
}
