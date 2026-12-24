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

export interface ReportEntry {
  /** When, and who. */
  by?: string;
  text: string;
}

export interface ReportSection {
  heading: string;
  entries: ReportEntry[];
}

export interface ReportText {
  title: string;
  /** Whose it is, its state and its dates. */
  facts: string[];
  sections: ReportSection[];
}

/** With the time zone: the file is read elsewhere, and by others. */
const reportTime = (at: string): string => formatDateTime(at, { timeZoneName: 'short' });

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
      ...incidentDates(t, incident, reportTime),
      t('longTail.incidents.IncidentDetailPage.report.generated', { date: reportTime(report.generatedAt) }),
    ],
    sections: [
      ...(incident.summary ? [{ heading: t('longTail.incidents.IncidentDetailPage.summary'), entries: [{ text: incident.summary }] }] : []),
      ...(lessonsLearned ? [{ heading: t('longTail.incidents.IncidentDetailPage.lessonsLearned'), entries: [{ text: lessonsLearned }] }] : []),
      {
        heading: t('common:labels.actions'),
        entries: [{
          text: actions.total === 0
            ? t('longTail.incidents.IncidentDetailPage.actions.empty')
            : t('longTail.incidents.IncidentDetailPage.report.actions', {
                total: formatNumber(actions.total),
                completed: formatNumber(actions.completed),
                failed: formatNumber(actions.failed),
                reversible: formatNumber(actions.reversible),
              }),
        }],
      },
      {
        heading: t('longTail.incidents.IncidentDetailPage.tabs.evidence'),
        entries:
          evidence.total === 0
            ? [{ text: t('longTail.incidents.IncidentDetailPage.evidence.empty') }]
            : Object.entries(evidence.byType).map(([type, count]) => ({ text: `${evidenceTypeLabel(t, type)}: ${formatNumber(count)}` })),
      },
      {
        heading: t('longTail.incidents.IncidentDetailPage.tabs.timeline'),
        entries:
          timeline.length === 0
            ? [{ text: t('longTail.incidents.IncidentDetailPage.timeline.empty') }]
            : timeline.map((entry) => ({
                by: [reportTime(entry.at), entryAuthor(t, entry)].filter(Boolean).join(', '),
                text: entry.type === 'note'
                  ? `${t('longTail.incidents.IncidentDetailPage.note.kind')}: ${entrySummary(t, entry)}`
                  : entrySummary(t, entry),
              })),
      },
    ],
  };
}

const oneLine = (text: string): string => text.replace(/[\s\u0085]+/g, ' ').trim();
const indented = (text: string, by: string): string =>
  text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/).map((line) => (line.trim() ? by + line : '')).join('\n');

/**
 * The report as a text file, readable without Breeze. Only the title, the facts and the
 * headings start at the edge: a text of several lines cannot pass for a section.
 */
export function reportAsPlainText({ title, facts, sections }: ReportText): string {
  return [
    [title, ...facts].map(oneLine).join('\n'),
    ...sections.map(({ heading, entries }) => [
      heading,
      '-'.repeat(heading.length),
      ...entries.flatMap(({ by, text }) => (by ? [`  ${oneLine(by)}`, indented(text, '    ')] : [indented(text, '  ')])),
    ].join('\n')),
  ].join('\n\n') + '\n';
}

export const reportFileName = (incidentId: string): string => `security-incident-${incidentId.slice(0, 8)}.txt`;
