/**
 * "Where the spend went" on `/ai-agents/impact` (#16113): the page's LLM spend
 * by kind of work, and what Wisp's assessments led to. The counters above it
 * cover only part of what agents do, so without this most of the amount can
 * belong to work the page never names.
 *
 * The page owns the read (`useImpactSpend`), because the PDF export carries the
 * same rows (`impactSpendPdfRows`).
 */
import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { AiAgentImpactSpendDto, AiAgentSpendRow, AiAgentSpendWork } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { formatCurrency, formatNumber, formatPercent } from '@/lib/i18n/format';
import { fetchWithAuth } from '../../stores/auth';
import { ListCards } from '../shared/list/ListCards';
import { ListTable } from '../shared/list/ListTable';
import type { ListColumn } from '../shared/list/types';
import { ReadRegion, readBody, useRead, type Read } from '../shared/states';

type T = (key: string, opts?: Record<string, unknown>) => string;

const LINK = 'font-medium text-foreground underline underline-offset-4';
const NOTE = 'rounded-md border border-dashed px-4 py-3 text-sm text-muted-foreground';
const noSort = () => {};

/**
 * `version` names the figures the page shows (null while they are not known):
 * a rebuild moves the last day they cover, and this has to add up to them.
 */
export function useImpactSpend(windowDays: number, orgId: string | null, version: string | null): Read<AiAgentImpactSpendDto> {
  // The organization is in the key only: fetchWithAuth adds it to the request.
  return useRead(version === null ? null : `${windowDays}|${orgId ?? ''}|${version}`, async (_key, signal) =>
    (await readBody<{ data: AiAgentImpactSpendDto }>(await fetchWithAuth(`/api/ai/agents/impact/spend?window=${windowDays}`, { signal }))).data);
}

// Literal keys, so the key-usage scanner sees them.
function workLabel(t: T, work: AiAgentSpendWork): string {
  switch (work) {
    case 'assessment': return t('aiAgentsPage.impact.spend.work.assessment');
    case 'alert_investigation': return t('aiAgentsPage.impact.spend.work.alertInvestigation');
    case 'full': return t('aiAgentsPage.impact.spend.work.full');
    case 'verdict': return t('aiAgentsPage.impact.spend.work.verdict');
    case 'sweep': return t('aiAgentsPage.runs.profile.sweep');
    case 'narrative': return t('aiAgentsPage.runs.profile.narrative');
    case 'triage': return t('aiAgentsPage.runs.profile.triage');
    case 'design': return t('aiAgentsPage.runs.profile.design');
    case 'patch': return t('aiAgentsPage.impact.spend.work.patch');
    case 'analysis': return t('aiAgentsPage.impact.spend.work.analysis');
    case 'remediation_research': return t('aiAgentsPage.impact.spend.work.fixResearch');
    case 'device_troubleshooting': return t('aiAgentsPage.impact.spend.work.deviceTroubleshooting');
    case 'ticket_work': return t('aiAgentsPage.impact.helpdesk.profiles.ticketWork');
    default: return work; // a newer API names work this build does not know
  }
}

const money = (cents: number): string => formatCurrency(cents / 100);

/** "3,432 of 5,846 (59%), $176.68"; null when the row does not record it. */
function noResultText(t: T, row: AiAgentSpendRow): string | null {
  if (row.noResultRuns === null || row.noResultCostCents === null || row.runs === 0) return null;
  return t('aiAgentsPage.impact.spend.noResultValue', {
    none: formatNumber(row.noResultRuns),
    runs: formatNumber(row.runs),
    share: formatPercent(row.noResultRuns / row.runs, { maximumFractionDigits: 0 }),
    cost: money(row.noResultCostCents),
  });
}

/** The breakdown as rows of the PDF report; nothing when it was not read or is withheld. */
export function impactSpendPdfRows(dto: AiAgentImpactSpendDto | null, t: T): Array<{ metric: string; value: string }> {
  if (!dto || dto.omitted !== null) return [];
  const rows = dto.rows.map((row) => ({
    metric: t('aiAgentsPage.impact.spend.pdfRow', { work: workLabel(t, row.work), runs: formatNumber(row.runs) }),
    value: money(row.costCents),
  }));
  const assessments = dto.rows.find((row) => row.work === 'assessment');
  if (!assessments) return rows;
  rows.push(
    { metric: t('aiAgentsPage.impact.spend.concernsRaised'), value: formatNumber(dto.wisp.concernsRaised) },
    { metric: t('aiAgentsPage.impact.spend.nudgesSent'), value: formatNumber(dto.wisp.nudgesSent) },
  );
  const none = noResultText(t, assessments);
  if (none !== null) rows.push({ metric: t('aiAgentsPage.impact.spend.noResult'), value: none });
  return rows;
}

function SpendTable({ rows, t }: { rows: AiAgentSpendRow[]; t: T }): JSX.Element {
  const total = rows.reduce((sum, row) => sum + row.costCents, 0);
  const columns: ListColumn<AiAgentSpendRow>[] = [
    { id: 'work', label: t('aiAgentsPage.impact.spend.columns.work'), card: 'title', cell: (row) => workLabel(t, row.work) },
    { id: 'runs', label: t('aiAgentsPage.impact.spend.columns.runs'), align: 'right', cell: (row) => formatNumber(row.runs) },
    { id: 'cost', label: t('aiAgentsPage.impact.spend.columns.cost'), align: 'right', cell: (row) => money(row.costCents) },
    {
      id: 'share', label: t('aiAgentsPage.impact.spend.columns.share'), align: 'right',
      cell: (row) => formatPercent(total === 0 ? 0 : row.costCents / total, { maximumFractionDigits: 1 }),
    },
  ];
  const getRowId = (row: AiAgentSpendRow) => row.work;
  return (
    <ListTable
      label={t('aiAgentsPage.impact.spend.title')}
      columns={columns}
      rows={rows}
      getRowId={getRowId}
      sort={null}
      onSort={noSort}
      total={rows.length}
      offset={0}
      cards={<ListCards columns={columns} rows={rows} getRowId={getRowId} sort={null} onSortChange={noSort} testId="ai-impact-spend-cards" />}
      testId="ai-impact-spend-table"
    />
  );
}

function WispResults({ row, wisp, t }: { row: AiAgentSpendRow; wisp: AiAgentImpactSpendDto['wisp']; t: T }): JSX.Element {
  const none = noResultText(t, row);
  const facts: Array<{ id: string; label: string; value: string }> = [
    { id: 'concerns', label: t('aiAgentsPage.impact.spend.concernsRaised'), value: formatNumber(wisp.concernsRaised) },
    { id: 'nudges', label: t('aiAgentsPage.impact.spend.nudgesSent'), value: formatNumber(wisp.nudgesSent) },
    ...(none === null ? [] : [{ id: 'no-result', label: t('aiAgentsPage.impact.spend.noResult'), value: none }]),
    { id: 'unchanged', label: t('aiAgentsPage.impact.spend.unchangedSkips'), value: formatNumber(wisp.unchangedSkips) },
  ];
  return (
    <div className="space-y-2" data-testid="ai-impact-spend-wisp">
      <h3 className="text-sm font-semibold">{t('aiAgentsPage.impact.spend.wispHeading')}</h3>
      <dl className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
        {facts.map((fact) => (
          <div key={fact.id} className="flex flex-wrap justify-between gap-x-4" data-testid={`ai-impact-spend-${fact.id}`}>
            <dt className="text-muted-foreground">{fact.label}</dt>
            <dd className="tabular-nums">{fact.value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">
        {t('aiAgentsPage.impact.spend.wispControl')}{' '}
        <a href="/wisp" className={LINK}>{t('aiAgentsPage.impact.spend.wispLink')}</a>
      </p>
    </div>
  );
}

export default function ImpactSpendSection({ read }: { read: Read<AiAgentImpactSpendDto> }): JSX.Element {
  const { t } = useTranslation('settings');
  const jwt = useJwtClaims();
  // AI Usage is a partner page.
  const canOpenUsage = jwt.status === 'resolved' && jwt.claims.scope === 'partner';
  return (
    <section className="space-y-4" data-testid="ai-impact-spend">
      <div>
        <h2 className="text-sm font-semibold">{t('aiAgentsPage.impact.spend.title')}</h2>
        <p className="mt-1 text-xs text-muted-foreground" data-testid="ai-impact-spend-scope">
          {t('aiAgentsPage.impact.spend.scope')}
          {canOpenUsage && <>{' '}<a href="/settings/ai-usage#usage-by-surface" className={LINK}>{t('aiAgentsPage.impact.spend.usageLink')}</a></>}
        </p>
      </div>
      <ReadRegion
        read={read}
        label={t('aiAgentsPage.impact.spend.title')}
        errorTitle={t('aiAgentsPage.impact.spend.error')}
        layout="rows"
        size="sm"
        testId="ai-impact-spend"
      >
        {(dto) => {
          if (dto.omitted !== null) return <p className={NOTE} data-testid="ai-impact-spend-omitted">{t('aiAgentsPage.impact.helpdesk.omittedSiteRestricted')}</p>;
          if (dto.rows.length === 0) return <p className={NOTE} data-testid="ai-impact-spend-empty">{t('aiAgentsPage.impact.spend.empty')}</p>;
          const assessments = dto.rows.find((row) => row.work === 'assessment');
          return (
            <div className="space-y-4">
              <SpendTable rows={dto.rows} t={t} />
              {assessments && <WispResults row={assessments} wisp={dto.wisp} t={t} />}
            </div>
          );
        }}
      </ReadRegion>
    </section>
  );
}
