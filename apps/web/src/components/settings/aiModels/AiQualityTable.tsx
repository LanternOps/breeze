import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AiQualityBreakdownDto, AiQualityGroupBy, AiQualityMetricsDto, AiQualityRowDto, AiSurface, AiToolProfile, PromptProfile } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatCurrency, formatNumber, formatPercent } from '@/lib/i18n/format';
import { MissingValue } from '../../shared/states/MissingValue';
import { SURFACE_LABEL_KEYS } from './surfaceLabels';
import { useSortedPages } from '../useSortedPages';
import { ListPager } from '../../shared/list/ListPager';
import { ListSortSelect } from '../../shared/list/ListSortSelect';

/** The most rows that are shown. The server answers with those of the highest cost, and one more than this when there are more. */
const SHOWN_MAX = 200;
const NO_ROWS: AiQualityRowDto[] = [];

/** Below this many conversations a row is marked as too small to read much into. */
export const QUALITY_FEW_CONVERSATIONS = 20;

// Literal key maps: the i18n keyUsage test cannot check template keys.
const PROFILE_LABEL_KEYS: Record<PromptProfile, string> = {
  'claude-frontier': 'aiModels.quality.profiles.claude-frontier',
  'claude-standard': 'aiModels.quality.profiles.claude-standard',
  'claude-small': 'aiModels.quality.profiles.claude-small',
  generic: 'aiModels.quality.profiles.generic',
};

// The ledger records the RESOLVED profile, never 'auto'.
const TOOL_PROFILE_LABEL_KEYS: Record<Exclude<AiToolProfile, 'auto'>, string> = {
  full: 'aiModels.quality.toolProfiles.full',
  standard: 'aiModels.quality.toolProfiles.standard',
  minimal: 'aiModels.quality.toolProfiles.minimal',
  custom: 'aiModels.quality.toolProfiles.custom',
};

const GROUP_HEADER_KEYS: Record<AiQualityGroupBy, string> = {
  model: 'aiModels.quality.groupBy.model',
  surface: 'aiModels.quality.groupBy.surface',
  prompt_profile: 'aiModels.quality.groupBy.prompt_profile',
  tool_profile: 'aiModels.quality.groupBy.tool_profile',
};

const COLUMNS = [
  ['conversations', 'aiModels.quality.columns.conversations', 'aiModels.quality.help.conversations'],
  ['costPerConversation', 'aiModels.quality.columns.costPerConversation', 'aiModels.quality.help.costPerConversation'],
  ['refusal', 'aiModels.quality.columns.refusalRate', 'aiModels.quality.help.refusalRate'],
  ['refusedToolBatch', 'aiModels.quality.columns.refusedToolBatches', 'aiModels.quality.help.refusedToolBatches'],
  ['failover', 'aiModels.quality.columns.failoverRate', 'aiModels.quality.help.failoverRate'],
  ['flag', 'aiModels.quality.columns.flagRate', 'aiModels.quality.help.flagRate'],
  ['left', 'aiModels.quality.columns.leftRate', 'aiModels.quality.help.leftRate'],
  ['turns', 'aiModels.quality.columns.turnsToResolution', 'aiModels.quality.help.turnsToResolution'],
  ['agents', 'aiModels.quality.columns.agentCompletion', 'aiModels.quality.help.agentCompletion'],
] as const;

const pct = (v: number) => formatPercent(v, { maximumFractionDigits: 1 });

/**
 * The Quality view of the AI usage card (W11): per model, feature or model
 * family, how conversations went. Read-only. The parent owns the date range
 * and the grouping (in the URL hash); this component fetches and renders.
 */
export default function AiQualityTable({ groupBy, orgId, from, to, onRange }: {
  groupBy: AiQualityGroupBy;
  orgId: string | null;
  from: string;
  to: string;
  /** Reports the range the API resolved (month-to-date when none was sent). */
  onRange: (range: { from: string; to: string }) => void;
}) {
  const { t } = useTranslation('settings');
  const [data, setData] = useState<AiQualityBreakdownDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<'failed' | 'timeout' | null>(null);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ groupBy });
    if (orgId) params.set('orgId', orgId);
    if (from && to) { params.set('from', from); params.set('to', to); }
    setLoading(true);
    setError(null);
    (async () => {
      try {
        const res = await fetchWithAuth(`/ai/models/usage/quality?${params.toString()}`);
        if (res.status === 401) { void navigateTo('/login', { replace: true }); return; }
        if (res.status === 503) {
          const body = (await res.json().catch(() => null)) as { code?: string } | null;
          if (body?.code === 'quality_timeout') {
            if (!cancelled) { setError('timeout'); setData(null); }
            return;
          }
        }
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as AiQualityBreakdownDto;
        if (!Array.isArray(body.rows) || !body.totals || !body.sources) throw new Error('malformed');
        if (!cancelled) { setData(body); onRange({ from: body.from, to: body.to }); }
      } catch (err) {
        console.error('[AiQualityTable] failed to load /ai/models/usage/quality', err);
        if (!cancelled) { setError('failed'); setData(null); }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // onRange is the parent's state setter (stable).
  }, [groupBy, orgId, from, to]);

  const labelOf = (row: AiQualityRowDto): string => {
    if (groupBy === 'surface') {
      const key = SURFACE_LABEL_KEYS[row.key as AiSurface];
      return key ? t(/* i18n-dynamic */ key) : row.key;
    }
    if (groupBy === 'prompt_profile') {
      if (row.key === 'unrecorded') return t('aiModels.quality.unrecorded');
      const key = PROFILE_LABEL_KEYS[row.key as PromptProfile];
      return key ? t(/* i18n-dynamic */ key) : row.key;
    }
    if (groupBy === 'tool_profile') {
      // 'unrecorded': settled before tool profiles, or on a path with no tool exposure.
      if (row.key === 'unrecorded') return t('aiModels.quality.unrecorded');
      const key = TOOL_PROFILE_LABEL_KEYS[row.key as Exclude<AiToolProfile, 'auto'>];
      return key ? t(/* i18n-dynamic */ key) : row.key;
    }
    if (row.key === 'unattributed') return t('aiModels.quality.unattributed');
    return `${row.label ?? t('aiModels.quality.removedModel')} · ${row.connectionName ?? t('aiModels.quality.platformConnection')}`;
  };

  const answered = data?.rows ?? NO_ROWS;
  const complete = answered.length <= SHOWN_MAX;
  const rows = useMemo(() => (complete ? answered : answered.slice(0, SHOWN_MAX)), [answered, complete]);
  const list = useSortedPages({
    rows,
    complete,
    testId: 'ai-quality',
    // The address names the view and the grouping, and nothing beside them.
    inAddress: false,
    valueOf: {
      name: labelOf,
      conversations: (row) => row.conversations,
      costPerConversation: (row) => row.costPerConversationCents,
      refusal: (row) => row.refusalRate,
      refusedToolBatch: (row) => row.refusedToolBatchRate,
      failover: (row) => row.failoverRate,
      flag: (row) => row.flagRate,
      left: (row) => row.leftRate,
      turns: (row) => row.medianTurnsToResolution,
      agents: (row) => row.agentCompletionRate,
    },
  });
  const { resetPage } = list;
  useEffect(() => resetPage(), [groupBy, orgId, from, to]);

  const notRecorded = t('aiModels.quality.notRecorded');
  // A rate, cost or median of nothing (no conversation, no run) is null: it does not apply.
  const notApplicable = <MissingValue reason="notApplicable" />;
  const sub = (text: string) => <span className="block text-xs text-muted-foreground">{text}</span>;

  const cells = (m: AiQualityMetricsDto, key: string) => (
    <>
      <td className="px-3 py-2 text-right tabular-nums">
        {formatNumber(m.conversations)}
        {m.conversations > 0 && m.conversations < QUALITY_FEW_CONVERSATIONS && (
          <span className="block text-xs text-muted-foreground" data-testid={`ai-quality-few-${key}`}>{t('aiModels.quality.few')}</span>
        )}
      </td>
      <td className="px-3 py-2 text-right tabular-nums">{m.costPerConversationCents === null ? notApplicable : formatCurrency(m.costPerConversationCents / 100)}</td>
      <td className="px-3 py-2 text-right tabular-nums" data-testid={`ai-quality-refusal-${key}`}>{pct(m.refusalRate)}</td>
      <td className="px-3 py-2 text-right tabular-nums" data-testid={`ai-quality-refused-batch-${key}`}>
        {pct(m.refusedToolBatchRate)}
        {m.refusedToolBatches > 0 && sub(t('aiModels.quality.refusedToolBatchCount', { count: m.refusedToolBatches }))}
      </td>
      <td className="px-3 py-2 text-right tabular-nums" data-testid={`ai-quality-failover-${key}`}>
        {m.failoverRate === null ? (m.failovers === null ? <MissingValue reason="notReported" hint={notRecorded} /> : notApplicable) : pct(m.failoverRate)}
      </td>
      <td className="px-3 py-2 text-right tabular-nums" data-testid={`ai-quality-flag-${key}`}>
        {m.flagRate === null ? notApplicable : pct(m.flagRate)}
        {m.autoFlagged > 0 && sub(t('aiModels.quality.autoFlagged', { count: m.autoFlagged }))}
      </td>
      <td
        className="px-3 py-2 text-right tabular-nums"
        data-testid={`ai-quality-left-${key}`}
        title={t('aiModels.quality.leftBreakdown', { switched: m.switchedAway, continued: m.continued ?? 0 })}
      >
        {m.leftRate === null ? notApplicable : pct(m.leftRate)}
        {m.continued === null && sub(t('aiModels.quality.switchesOnly'))}
      </td>
      <td className="px-3 py-2 text-right tabular-nums" data-testid={`ai-quality-turns-${key}`}>
        {m.medianTurnsToResolution === null ? notApplicable : formatNumber(m.medianTurnsToResolution)}
        {m.resolvedSessions > 0 && sub(t('aiModels.quality.resolvedCount', { count: m.resolvedSessions }))}
      </td>
      <td className="px-6 py-2 text-right tabular-nums" data-testid={`ai-quality-agents-${key}`}>
        {m.agentCompletionRate === null ? notApplicable : pct(m.agentCompletionRate)}
      </td>
    </>
  );

  return (
    <div data-testid="ai-quality-breakdown">
      {error === 'timeout' ? (
        <p className="px-6 py-6 text-sm text-destructive" data-testid="ai-quality-timeout">{t('aiModels.quality.timeout')}</p>
      ) : error ? (
        <p className="px-6 py-6 text-sm text-destructive" data-testid="ai-quality-error">{t('aiModels.quality.error')}</p>
      ) : loading && !data ? (
        <p className="px-6 py-6 text-sm text-muted-foreground">{t('aiModels.quality.loading')}</p>
      ) : data && data.rows.length === 0 ? (
        <p className="px-6 py-6 text-sm text-muted-foreground" data-testid="ai-quality-empty">{t('aiModels.quality.empty')}</p>
      ) : data ? (
        <>
        {!complete && <p className="px-6 py-3 text-sm text-muted-foreground" data-testid="ai-quality-truncated">{t('aiModels.usage.truncated', { count: SHOWN_MAX })}</p>}
        {/* Not in the headers: each of them says on hover what its number means. */}
        {complete && rows.length > 1 && (
          <ListSortSelect
            {...list.sortSelect}
            options={[
              { key: 'name', label: t(/* i18n-dynamic */ GROUP_HEADER_KEYS[groupBy]) },
              ...COLUMNS.map(([key, label]) => ({ key, label: t(/* i18n-dynamic */ label) })),
            ]}
            className="mt-3 max-w-sm px-6"
          />
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="ai-quality-table">
            <thead>
              <tr className="border-b text-left text-xs uppercase text-muted-foreground">
                <th className="px-6 py-2 font-medium">{t(/* i18n-dynamic */ GROUP_HEADER_KEYS[groupBy])}</th>
                {COLUMNS.map(([id, label, help]) => (
                  <th key={id} className="px-3 py-2 text-right font-medium" title={t(/* i18n-dynamic */ help)}>{t(/* i18n-dynamic */ label)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((r) => (
                <tr key={r.key} className="border-b last:border-0" data-testid={`ai-quality-row-${r.key}`}>
                  <td className="px-6 py-2">{labelOf(r)}</td>
                  {cells(r, r.key)}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t font-medium" data-testid="ai-quality-totals">
                <td className="px-6 py-2">{t('aiModels.usage.total')}</td>
                {cells(data.totals, 'total')}
              </tr>
            </tfoot>
          </table>
        </div>
        {list.pager && <ListPager {...list.pager} />}
        </>
      ) : null}
    </div>
  );
}
