import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/utils';
import {
  classificationLabel, entryAuthor, entrySummary, evidenceTypeLabel, hasContent, incidentDates, statusLabel,
  type Incident, type T, type TimelineEntry,
} from './incidentRecord';

/** The answer of `GET /incidents/:id/report`. */
export interface IncidentReport {
  incident: Pick<Incident, 'id' | 'title' | 'classification' | 'severity' | 'status' | 'summary' | 'detectedAt' | 'containedAt' | 'resolvedAt' | 'closedAt'>;
  report: {
    generatedAt: string;
    timeline: TimelineEntry[];
    evidenceSummary: { total: number; byType: Record<string, number> };
    actionSummary: { total: number; completed: number; failed: number; reversible: number };
    lessonsLearned: string | null;
  };
}

export interface ReportSection {
  heading: string;
  lines: string[];
}

export interface ReportText {
  title: string;
  /** Whose it is, its state and its dates. */
  facts: string[];
  sections: ReportSection[];
}

/** The report in words: the dialog draws these, and the file and the copy hold the same. */
export function reportText(t: T, { incident, report }: IncidentReport, orgName: string | undefined): ReportText {
  const { evidenceSummary: evidence, actionSummary: actions, lessonsLearned } = report;
  const timeline = report.timeline.filter(hasContent);
  return {
    title: incident.title,
    facts: [
      ...(orgName ? [`${t('common:labels.organization')}: ${orgName}`] : []),
      `${t('longTail.incidents.IncidentDetailPage.severity')}: ${incident.severity.toUpperCase()}`,
      `${t('common:labels.status')}: ${statusLabel(t, incident.status)}`,
      ...(incident.classification
        ? [`${t('longTail.incidents.IncidentDetailPage.report.classification')}: ${classificationLabel(t, incident.classification)}`]
        : []),
      ...incidentDates(t, incident),
      t('longTail.incidents.IncidentDetailPage.report.generated', { date: formatDateTime(report.generatedAt) }),
    ],
    sections: [
      ...(incident.summary ? [{ heading: t('longTail.incidents.IncidentDetailPage.summary'), lines: [incident.summary] }] : []),
      ...(lessonsLearned ? [{ heading: t('longTail.incidents.IncidentDetailPage.lessonsLearned'), lines: [lessonsLearned] }] : []),
      {
        heading: t('common:labels.actions'),
        lines: [
          actions.total === 0
            ? t('longTail.incidents.IncidentDetailPage.actions.empty')
            : t('longTail.incidents.IncidentDetailPage.report.actions', {
                total: formatNumber(actions.total),
                completed: formatNumber(actions.completed),
                failed: formatNumber(actions.failed),
                reversible: formatNumber(actions.reversible),
              }),
        ],
      },
      {
        heading: t('longTail.incidents.IncidentDetailPage.tabs.evidence'),
        lines:
          evidence.total === 0
            ? [t('longTail.incidents.IncidentDetailPage.evidence.empty')]
            : Object.entries(evidence.byType).map(([type, count]) => `${evidenceTypeLabel(t, type)}: ${formatNumber(count)}`),
      },
      {
        heading: t('longTail.incidents.IncidentDetailPage.tabs.timeline'),
        lines:
          timeline.length === 0
            ? [t('longTail.incidents.IncidentDetailPage.timeline.empty')]
            : timeline.map((entry) =>
                [
                  [formatDateTime(entry.at), entryAuthor(t, entry)].filter(Boolean).join(', '),
                  entry.type === 'note'
                    ? `${t('longTail.incidents.IncidentDetailPage.note.kind')}: ${entrySummary(t, entry)}`
                    : entrySummary(t, entry),
                ].join('\n'),
              ),
      },
    ],
  };
}

/** The report as a text file, readable without Breeze. */
export function reportAsPlainText({ title, facts, sections }: ReportText): string {
  return [
    [title, ...facts].join('\n'),
    ...sections.map(({ heading, lines }) => [heading, '-'.repeat(heading.length), ...lines].join('\n')),
  ].join('\n\n') + '\n';
}

export const reportFileName = (incidentId: string): string => `security-incident-${incidentId.slice(0, 8)}.txt`;
