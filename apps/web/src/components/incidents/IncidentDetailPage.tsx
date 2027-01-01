import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { IncidentFindingLink } from '@breeze/shared';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { ClipboardList, FileSearch, History, LayoutDashboard } from 'lucide-react';
import { changeIncidentStatus, type IncidentStep } from '@/lib/incidents';
import { handleActionError } from '@/lib/runAction';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { useOrgStore } from '@/stores/orgStore';
import { fetchWithAuth } from '../../stores/auth';
import IncidentIsolation from '../devices/networkIsolation/IncidentIsolation';
import { findingSourceLabel, isKnownFindingSource } from '../security/threats/findingLabels';
import { openFindingHref } from '../security/threats/findingLinks';
import { RecordPage, useRecordSource, type RecordTab } from '../shared/record';
import { readBody } from '../shared/states';
import { IncidentAffectedDevices } from './IncidentAffectedDevices';
import { IncidentReportDialog } from './IncidentReportDialog';
import { IncidentSourceFinding } from './IncidentSourceFinding';
import { IncidentActionsTable, IncidentEvidenceTable } from './IncidentTables';
import { AddIncidentNoteDialog, CloseIncidentDialog } from './IncidentTextDialogs';
import { IncidentTimeline } from './IncidentTimeline';
import { lessonsLearned, statusLabel, type Incident, type IncidentRecord } from './incidentRecord';
import { INCIDENTS_HREF, incidentBreadcrumbs, incidentHeader } from './incidentRecordHeader';

async function loadIncident(id: string, signal: AbortSignal): Promise<IncidentRecord> {
  const { incident, timeline, actions, evidence, finding } = await readBody<Partial<IncidentRecord>>(
    await fetchWithAuth(`/incidents/${encodeURIComponent(id)}`, { signal }),
  );
  if (!incident) throw new Error('The answer has no incident');
  return { incident, timeline: timeline ?? [], actions: actions ?? [], evidence: evidence ?? [], finding };
}

/** The security incident on the shared record layout. */
export default function IncidentDetailPage({ incidentId }: { incidentId: string }) {
  // Keyed: a dialog of one incident never passes to the next.
  return <IncidentRecordPage key={incidentId} incidentId={incidentId} />;
}

/**
 * Gates (UX only: the API checks every one again): the steps, Close and Add note
 * need `alerts:write`, the report `alerts:read`.
 */
function IncidentRecordPage({ incidentId }: { incidentId: string }) {
  const { t } = useTranslation('common');
  const [dialog, setDialog] = useState<'close' | 'note' | 'report' | null>(null);
  const [stepping, setStepping] = useState(false);
  const source = useRecordSource(incidentId, loadIncident);
  const { record, reload: read } = source;
  const reload = useCallback(() => read({ silent: true }), [read]);
  const dismiss = () => setDialog(null);

  const step = async (status: IncidentStep) => {
    const failed = t('longTail.incidents.IncidentDetailPage.steps.failed');
    setStepping(true);
    try {
      await changeIncidentStatus(incidentId, status, {
        success: t('longTail.incidents.IncidentDetailPage.steps.done', { status: statusLabel(t, status) }),
        failed,
      });
    } catch (err) {
      handleActionError(err, failed);
    }
    // After a refusal too: somebody else may have moved the incident.
    await reload();
    setStepping(false);
  };

  const textDialog = {
    incidentId,
    onClose: dismiss,
    onDone: () => {
      dismiss();
      void reload();
    },
    onFailed: () => void reload(),
  };

  return (
    <>
      <RecordPage<IncidentRecord>
        {...source}
        kind="incident"
        id={incidentId}
        object={t('recordPage.incidentObject')}
        home={{ href: INCIDENTS_HREF, label: t('longTail.incidents.IncidentDetailPage.backToIncidents') }}
        className="mx-auto max-w-6xl"
        testId="incident"
        breadcrumbs={(r) => incidentBreadcrumbs(t, r)}
        header={(r) =>
          incidentHeader(t, r, {
            stepping,
            onStep: step,
            onClose: () => setDialog('close'),
            onAddNote: () => setDialog('note'),
            onReport: () => setDialog('report'),
          })
        }
        tabs={(r): RecordTab<IncidentRecord>[] => [
          {
            id: 'overview',
            label: t('longTail.incidents.IncidentDetailPage.tabs.overview'),
            icon: <LayoutDashboard className="h-4 w-4" />,
            render: (shown) => <IncidentOverview record={shown} />,
          },
          {
            id: 'timeline',
            label: t('longTail.incidents.IncidentDetailPage.tabs.timeline'),
            icon: <History className="h-4 w-4" />,
            render: ({ timeline }) => <IncidentTimeline entries={timeline} />,
          },
          {
            id: 'actions',
            label: t('common:labels.actions'),
            icon: <ClipboardList className="h-4 w-4" />,
            count: r.actions.length,
            render: ({ actions, timeline }) => <IncidentActionsTable entries={actions} timeline={timeline} />,
          },
          {
            id: 'evidence',
            label: t('longTail.incidents.IncidentDetailPage.tabs.evidence'),
            icon: <FileSearch className="h-4 w-4" />,
            count: r.evidence.length,
            render: ({ evidence }) => <IncidentEvidenceTable entries={evidence} />,
          },
        ]}
      />
      <CloseIncidentDialog {...textDialog} open={dialog === 'close'} />
      <AddIncidentNoteDialog {...textDialog} open={dialog === 'note'} />
      {dialog === 'report' && <IncidentReportDialog incidentId={incidentId} orgId={record?.incident.orgId ?? null} onClose={dismiss} />}
    </>
  );
}

/** What happened, what started it and what was learned, and the devices it is about. */
function IncidentOverview({ record: { incident, timeline, finding } }: { record: IncidentRecord }) {
  const { t } = useTranslation('common');
  const lessons = lessonsLearned(timeline);
  const { affectedDevices } = incident;
  return (
    <div className="space-y-6">
      {incident.summary && <TextCard heading={t('longTail.incidents.IncidentDetailPage.summary')}>{incident.summary}</TextCard>}
      {finding === undefined && incident.sourceType !== 'security_threat' ? (
        <IncidentSourceFinding incident={incident} />
      ) : (
        <IncidentFoundBy incident={incident} finding={finding ?? null} />
      )}
      {lessons && <TextCard heading={t('longTail.incidents.IncidentDetailPage.lessonsLearned')}>{lessons}</TextCard>}
      {affectedDevices && <IncidentAffectedDevices deviceIds={affectedDevices} orgId={incident.orgId ?? null} read={incident} />}
      {Boolean(affectedDevices?.length) && <IncidentIsolation incidentId={incident.id} deviceIds={affectedDevices!} />}
    </div>
  );
}

/** What the type alone says, for a server that does not name the source. A framework detection can be of several products. */
const FOUND_BY: Record<string, string | null> = { security_threat: 'Breeze', s1_threat: 'SentinelOne', huntress_incident: 'Huntress', edr_detection: null };

/** Which product found it, as the server says, with a link to the finding in the threat list. */
function IncidentFoundBy({ incident: { sourceType, orgId }, finding }: { incident: Incident; finding: IncidentFindingLink | null }) {
  const { t } = useTranslation(['common', 'threatIncident']);
  const chosenOrgId = useOrgStore((s) => s.currentOrgId);
  if (!sourceType || !Object.hasOwn(FOUND_BY, sourceType)) return null;
  const source = isKnownFindingSource(finding?.source) ? findingSourceLabel(finding.source) : FOUND_BY[sourceType] ?? t('threatIncident:edrProduct');
  // The threat list shows the chosen organization only, and would not find it.
  const elsewhere = Boolean(finding && chosenOrgId && orgId && chosenOrgId !== orgId);
  const text = finding ? t('threatIncident:foundByTitle', { source, title: finding.title }) : t('threatIncident:foundBy', { source });
  return (
    <section className="rounded-lg border bg-card p-4" data-testid="incident-found-by">
      <h2 className="mb-1 text-sm font-medium text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.sourceFinding.heading')}</h2>
      {finding && !elsewhere ? (
        <a href={openFindingHref(finding.key)} onClick={(event) => claimSamePageHashClick(event)} className="wrap-anywhere text-sm font-medium text-primary hover:underline" data-testid="incident-found-by-link">{text}</a>
      ) : (
        <p className="wrap-anywhere text-sm">{text}</p>
      )}
      {elsewhere && <p className="mt-1 text-sm text-muted-foreground">{t('longTail.incidents.IncidentDetailPage.sourceFinding.elsewhere')}</p>}
    </section>
  );
}

function TextCard({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border bg-card p-4">
      <h2 className="mb-1 text-sm font-medium text-muted-foreground">{heading}</h2>
      <p className="whitespace-pre-wrap break-words text-sm text-foreground">{children}</p>
    </section>
  );
}
