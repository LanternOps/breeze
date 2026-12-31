import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { ClipboardList, FileSearch, History, LayoutDashboard } from 'lucide-react';
import { changeIncidentStatus, type IncidentStep } from '@/lib/incidents';
import { handleActionError } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import IncidentIsolation from '../devices/networkIsolation/IncidentIsolation';
import { RecordPage, useRecordSource, type RecordTab } from '../shared/record';
import { readBody } from '../shared/states';
import { IncidentAffectedDevices } from './IncidentAffectedDevices';
import { IncidentReportDialog } from './IncidentReportDialog';
import { IncidentSourceFinding } from './IncidentSourceFinding';
import { IncidentActionsTable, IncidentEvidenceTable } from './IncidentTables';
import { AddIncidentNoteDialog, CloseIncidentDialog } from './IncidentTextDialogs';
import { IncidentTimeline } from './IncidentTimeline';
import { lessonsLearned, statusLabel, type IncidentRecord } from './incidentRecord';
import { INCIDENTS_HREF, incidentBreadcrumbs, incidentHeader } from './incidentRecordHeader';

async function loadIncident(id: string, signal: AbortSignal): Promise<IncidentRecord> {
  const { incident, timeline, actions, evidence } = await readBody<Partial<IncidentRecord>>(
    await fetchWithAuth(`/incidents/${encodeURIComponent(id)}`, { signal }),
  );
  if (!incident) throw new Error('The answer has no incident');
  return { incident, timeline: timeline ?? [], actions: actions ?? [], evidence: evidence ?? [] };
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
function IncidentOverview({ record: { incident, timeline } }: { record: IncidentRecord }) {
  const { t } = useTranslation('common');
  const lessons = lessonsLearned(timeline);
  const { affectedDevices } = incident;
  return (
    <div className="space-y-6">
      {incident.summary && <TextCard heading={t('longTail.incidents.IncidentDetailPage.summary')}>{incident.summary}</TextCard>}
      <IncidentSourceFinding incident={incident} />
      {lessons && <TextCard heading={t('longTail.incidents.IncidentDetailPage.lessonsLearned')}>{lessons}</TextCard>}
      {affectedDevices && <IncidentAffectedDevices deviceIds={affectedDevices} orgId={incident.orgId ?? null} read={incident} />}
      {Boolean(affectedDevices?.length) && <IncidentIsolation incidentId={incident.id} deviceIds={affectedDevices!} />}
    </div>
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
