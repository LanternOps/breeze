import type { ReactNode } from 'react';
import type { IncidentStatus, IncidentStep } from '@/lib/incidents';
import { STATUS_PILL, type StatusPillRole } from '../billing/shared/statusPillRoles';
import type { BreadcrumbItem } from '../layout/Breadcrumbs';
import MaturityBadge from '../shared/MaturityBadge';
import type { RecordAction, RecordHeaderSpec } from '../shared/record';
import { STATUS_ROLE, classificationLabel, incidentDates, statusLabel, type IncidentRecord, type T } from './incidentRecord';

export const INCIDENTS_HREF = '/incidents';

/** As the server allows them (`ALLOWED_STATUS_TRANSITIONS`), the usual one first. Closing is an action of its own. */
const NEXT_STEPS: Record<IncidentStatus, readonly IncidentStep[]> = {
  detected: ['analyzing', 'contained'],
  analyzing: ['contained', 'recovering'],
  contained: ['recovering'],
  recovering: ['contained'],
  closed: [],
};

const SEVERITY_ROLE: Record<IncidentRecord['incident']['severity'], StatusPillRole> = { p1: 'danger', p2: 'warning', p3: 'info', p4: 'neutral' };

export function incidentBreadcrumbs(t: T, { incident }: IncidentRecord): BreadcrumbItem[] {
  return [
    {
      label: t('longTail.incidents.IncidentsPage.title'),
      href: INCIDENTS_HREF,
      linkLabel: t('longTail.incidents.IncidentDetailPage.backToIncidents'),
    },
    { label: incident.title },
  ];
}

export interface IncidentHeaderOptions {
  /** A step is being sent. */
  stepping: boolean;
  onStep(step: IncidentStep): Promise<void>;
  onClose(): void;
  onAddNote(): void;
  onReport(): void;
}

/** What the incident's header says and offers. */
export function incidentHeader(t: T, record: IncidentRecord, options: IncidentHeaderOptions): RecordHeaderSpec<IncidentRecord> {
  const { incident } = record;
  return {
    title: incident.title,
    heading: { edit: <MaturityBadge feature="security_incidents" /> },
    status: { label: statusLabel(t, incident.status), role: STATUS_ROLE[incident.status] },
    scope: { orgId: incident.orgId ?? null },
    facts: incidentFacts(t, record),
    actions: incidentActions(t, incident.status, options),
  };
}

function incidentFacts(t: T, { incident }: IncidentRecord): ReactNode[] {
  const fact = (text: string) => <span className="text-sm text-muted-foreground">{text}</span>;
  return [
    <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${STATUS_PILL[SEVERITY_ROLE[incident.severity]]}`}>
      <span className="sr-only">{t('longTail.incidents.IncidentDetailPage.severity')} </span>
      {incident.severity.toUpperCase()}
    </span>,
    ...(incident.classification ? [fact(classificationLabel(t, incident.classification))] : []),
    ...(incident.assigneeName ? [fact(`${t('longTail.incidents.IncidentDetailPage.assignedTo')}: ${incident.assigneeName}`)] : []),
    ...incidentDates(t, incident).map(fact),
  ];
}

function incidentActions(t: T, status: IncidentStatus, options: IncidentHeaderOptions): RecordAction<IncidentRecord>[] {
  const surfaces: Array<'record'> = ['record'];
  const stepLabel: Record<IncidentStep, string> = {
    analyzing: t('longTail.incidents.IncidentDetailPage.steps.analyzing'),
    contained: t('longTail.incidents.IncidentDetailPage.steps.contained'),
    recovering: t('longTail.incidents.IncidentDetailPage.steps.recovering'),
  };
  const steps = NEXT_STEPS[status].map((step, i): RecordAction<IncidentRecord> => {
    const action = {
      id: step,
      label: stepLabel[step],
      permission: 'alerts:write' as const,
      appliesTo: () => true as const,
      surfaces,
      // After recovery comes the close; going back to contained stays under More.
      primary: i === 0 && status !== 'recovering',
      busy: options.stepping,
      run: () => options.onStep(step),
    };
    // Containment starts the way out: there is no step back to the analysis.
    return step === 'contained'
      ? { ...action, confirm: 'warning', confirmation: { message: t('longTail.incidents.IncidentDetailPage.steps.containedConfirm') } }
      : action;
  });
  return [
    ...steps,
    {
      id: 'close',
      label: t('longTail.incidents.IncidentDetailPage.close.action'),
      permission: 'alerts:write',
      appliesTo: () => {
        if (status === 'closed') return { reason: t('longTail.incidents.IncidentDetailPage.close.already') };
        return status === 'contained' || status === 'recovering' ? true : { reason: t('longTail.incidents.IncidentDetailPage.close.notYet') };
      },
      surfaces,
      primary: status === 'recovering',
      confirm: 'warning',
      confirmation: 'own',
      run: async () => options.onClose(),
    },
    {
      id: 'note',
      label: t('longTail.incidents.IncidentDetailPage.note.action'),
      permission: 'alerts:write',
      appliesTo: () => true,
      surfaces,
      run: async () => options.onAddNote(),
    },
    {
      id: 'report',
      label: t('longTail.incidents.IncidentDetailPage.report.action'),
      permission: 'alerts:read',
      appliesTo: () => true,
      surfaces,
      primary: status === 'closed',
      run: async () => options.onReport(),
    },
  ];
}
