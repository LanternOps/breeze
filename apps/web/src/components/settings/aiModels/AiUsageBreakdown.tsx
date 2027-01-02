import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AI_QUALITY_GROUP_BYS, AI_USAGE_GROUP_BYS, type AiSurface, type AiUsageBreakdownDto, type AiUsageRowDto } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { formatCurrency, formatNumber, formatPercent } from '@/lib/i18n/format';
import { useHashState } from '@/lib/useHashState';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { UserLink } from '../../remote/UserLink';
import { EntityLink } from '../../shared/EntityLink';
import { ListPager } from '../../shared/list/ListPager';
import { SortableTh } from '../../shared/SortableTh';
import { SearchBox } from '../../shared/filter/SearchBox';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../../shared/states';
import { useSortedPages } from '../useSortedPages';
import { SURFACE_LABEL_KEYS } from './surfaceLabels';
import AiQualityTable from './AiQualityTable';

type SpendGroupBy = (typeof AI_USAGE_GROUP_BYS)[number];
type QualityGroupBy = (typeof AI_QUALITY_GROUP_BYS)[number];
/** The most rows that are shown. The server sends its most expensive groups and one more than this, when there are more. */
const SHOWN_MAX = 200;
const NO_ROWS: AiUsageRowDto[] = [];

type View = 'spend' | 'quality';
type Tab = { view: 'spend'; groupBy: SpendGroupBy } | { view: 'quality'; groupBy: QualityGroupBy };

const SPEND_PREFIX = 'usage-by-';
const QUALITY_PREFIX = 'quality-by-';
const DEFAULT_TAB: Tab = { view: 'spend', groupBy: 'model' };

// Literal key maps: the i18n keyUsage test cannot check template keys.
const GROUP_LABEL_KEYS: Record<SpendGroupBy, string> = {
  model: 'aiModels.usage.groupBy.model',
  surface: 'aiModels.usage.groupBy.surface',
  user: 'aiModels.usage.groupBy.user',
  org: 'aiModels.usage.groupBy.org',
};
const TITLE_KEYS: Record<SpendGroupBy, string> = {
  model: 'aiModels.usage.titleBy.model',
  surface: 'aiModels.usage.titleBy.feature',
  user: 'aiModels.usage.titleBy.technician',
  org: 'aiModels.usage.titleBy.organization',
};
const QUALITY_GROUP_LABEL_KEYS: Record<QualityGroupBy, string> = {
  model: 'aiModels.quality.groupBy.model',
  surface: 'aiModels.quality.groupBy.surface',
  prompt_profile: 'aiModels.quality.groupBy.prompt_profile',
  tool_profile: 'aiModels.quality.groupBy.tool_profile',
};

/**
 * useHashState parser (the raw hash arrives without '#'): `usage-by-<g>` is
 * the Spend view (W04), `quality-by-<g>` the Quality view (W11). Anything
 * else falls back to the default. The sessions list of the page keeps its own
 * `sessions.…` keys behind it.
 */
export const tabFromHash = (address: string): Tab | undefined => {
  const hash = address.split('&')[0]!;
  if (hash.startsWith(SPEND_PREFIX)) {
    const g = hash.slice(SPEND_PREFIX.length);
    return (AI_USAGE_GROUP_BYS as readonly string[]).includes(g) ? { view: 'spend', groupBy: g as SpendGroupBy } : undefined;
  }
  if (hash.startsWith(QUALITY_PREFIX)) {
    const g = hash.slice(QUALITY_PREFIX.length);
    return (AI_QUALITY_GROUP_BYS as readonly string[]).includes(g) ? { view: 'quality', groupBy: g as QualityGroupBy } : undefined;
  }
  return undefined;
};
/** The address of a tab: what stands in `address` beside the tab of before stays. */
const hashOf = (tab: Tab, address: string): string =>
  [`${tab.view === 'spend' ? SPEND_PREFIX : QUALITY_PREFIX}${tab.groupBy}`, ...address.replace(/^#/, '').split('&').filter((part) => part.includes('='))].join('&');

const formatRefusals = (r: Pick<AiUsageRowDto, 'refusals' | 'refusalRate'>) =>
  `${formatNumber(r.refusals)} (${formatPercent(r.refusalRate, { maximumFractionDigits: 1 })})`;

/**
 * AI usage from the invocation ledger, in two views: Spend (W04: spend and
 * refusals by served model / feature / technician / organization) and Quality
 * (W11: how conversations went, by chosen model / feature / model family).
 * Read-only. The view and grouping live in the URL hash; the date range
 * defaults to month-to-date (the API applies it when none is sent).
 */
export default function AiUsageBreakdown({ orgId }: { orgId: string | null }) {
  const { t } = useTranslation('settings');
  // SSR-safe: starts at the default, adopts the hash pre-paint and follows hashchange.
  const [tab, setTab] = useHashState<Tab>(DEFAULT_TAB, tabFromHash);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [answer, setAnswer] = useState<{ url: string; body: AiUsageBreakdownDto } | null>(null);
  const [qualityRange, setQualityRange] = useState<{ from: string; to: string } | null>(null);
  const [failed, setFailed] = useState<LoadError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [search, setSearch] = useState('');
  const opens = useOpensRecords();
  const spendGroup: SpendGroupBy = tab.view === 'spend' ? tab.groupBy : 'model';
  const params = new URLSearchParams({ groupBy: spendGroup });
  if (orgId) params.set('orgId', orgId);
  // The API requires both ends or neither; neither = month-to-date.
  if (from && to) { params.set('from', from); params.set('to', to); }
  const url = `/ai/models/usage?${params.toString()}`;
  // Rows and totals of another grouping, organization or range are no answer to this one.
  const data = answer?.url === url ? answer.body : null;

  useEffect(() => {
    if (tab.view !== 'spend') return;
    // The first commit renders the SSR default before useHashState adopts a
    // deep-linked hash; skip that request rather than fire a wasted one.
    const linked = tabFromHash(window.location.hash.replace(/^#/, '')) ?? DEFAULT_TAB;
    if (linked.view !== tab.view || linked.groupBy !== tab.groupBy) return;
    let cancelled = false;
    setFailed(null);
    (async () => {
      try {
        const res = await fetchWithAuth(url);
        if (res.status === 401) { void navigateTo('/login', { replace: true }); return; }
        if (!res.ok) {
          console.error('[AiUsageBreakdown] failed to load /ai/models/usage', new Error(String(res.status)));
          if (!cancelled) { setFailed(loadErrorFromStatus(res.status)); setAnswer(null); }
          return;
        }
        const body = (await res.json()) as AiUsageBreakdownDto;
        if (!Array.isArray(body.rows) || !body.totals) throw new Error('malformed');
        if (!cancelled) setAnswer({ url, body });
      } catch (err) {
        console.error('[AiUsageBreakdown] failed to load /ai/models/usage', err);
        if (!cancelled) { setFailed(loadErrorFromThrown(err)); setAnswer(null); }
      }
    })();
    return () => { cancelled = true; };
  }, [tab.view, tab.groupBy, url, attempt]);

  const select = (next: Tab) => {
    setTab(next);
    window.location.hash = hashOf(next, window.location.hash);
  };
  const selectView = (view: View) => {
    if (view === tab.view) return;
    select(view === 'spend' ? { view: 'spend', groupBy: 'model' } : { view: 'quality', groupBy: 'model' });
  };

  const shown = tab.view === 'spend' ? (answer ? { from: answer.body.from, to: answer.body.to } : null) : qualityRange;
  // Choosing one end pins the other to what is currently shown, so a range is always complete.
  const setRange = (next: { from?: string; to?: string }) => {
    setFrom(next.from ?? (from || shown?.from || ''));
    setTo(next.to ?? (to || shown?.to || ''));
  };

  const labelOf = (row: AiUsageRowDto): string => {
    if (spendGroup === 'surface') {
      const key = SURFACE_LABEL_KEYS[row.key as AiSurface];
      return key ? t(/* i18n-dynamic */ key) : row.label;
    }
    if (spendGroup === 'user' && row.key === 'system') return t('aiModels.usage.system');
    return row.label || row.key;
  };

  /** The name opens the record it stands for. */
  const nameOf = (row: AiUsageRowDto) => {
    if (spendGroup === 'org') return <EntityLink kind="org" id={opens.org ? row.key : ''} name={labelOf(row)} />;
    // A user that is gone or out of sight comes with the id for a name, and has no row to open.
    if (spendGroup === 'user' && row.key !== 'system' && row.label !== row.key) return <UserLink id={row.key} name={labelOf(row)} />;
    return labelOf(row);
  };

  const answered = data?.rows ?? NO_ROWS;
  const complete = answered.length <= SHOWN_MAX;
  const rows = useMemo(() => (complete ? answered : answered.slice(0, SHOWN_MAX)), [answered, complete]);
  const needle = search.trim().toLowerCase();
  const found = useMemo(
    () => (complete && needle ? rows.filter((row) => labelOf(row).toLowerCase().includes(needle)) : rows),
    // `labelOf` follows the grouping, which comes with other rows, and the translator.
    [rows, complete, needle, t],
  );
  const list = useSortedPages({
    rows: found,
    complete,
    testId: 'ai-usage',
    // The address names the view and the grouping, and nothing beside them.
    inAddress: false,
    valueOf: {
      name: labelOf,
      calls: (row) => row.invocations,
      cost: (row) => row.costCents,
      input: (row) => row.inputTokens,
      output: (row) => row.outputTokens,
      refusals: (row) => row.refusals,
      fallbacks: (row) => row.fallbacks,
      failovers: (row) => row.failovers,
    },
  });
  // Other rows start on the first page, also when Back or a link chose them. The names of another grouping are searched anew.
  const { resetPage } = list;
  useEffect(() => resetPage(), [url, needle]);
  useEffect(() => setSearch(''), [spendGroup]);
  const head = (key: Parameters<typeof list.column>[0], label: string, className: string) => {
    const align = key === 'name' ? 'left' : 'right';
    const testId = key === 'failovers' ? 'ai-usage-col-failovers' : undefined;
    return complete
      ? <SortableTh {...list.column(key, label)} {...(testId && { testId })} align={align} className={className} />
      : <th data-testid={testId} className={`${className} font-medium${align === 'right' ? ' text-right' : ''}`}>{label}</th>;
  };

  const quality = tab.view === 'quality';
  const viewButton = (v: View, label: string) => (
    <button
      key={v}
      type="button"
      aria-pressed={tab.view === v}
      data-testid={`ai-usage-view-${v}`}
      onClick={() => selectView(v)}
      className={`px-3 py-1 text-sm ${tab.view === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}`}
    >
      {label}
    </button>
  );

  return (
    <div className="rounded-lg border bg-card" data-testid="ai-usage-breakdown">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4">
        <div>
          <h2 className="text-lg font-semibold">{quality ? t('aiModels.quality.title') : t(/* i18n-dynamic */ TITLE_KEYS[spendGroup])}</h2>
          <p className="text-sm text-muted-foreground">
            {quality
              ? (orgId ? t('aiModels.quality.subtitleOrg') : t('aiModels.quality.subtitleAll'))
              : (orgId ? t('aiModels.usage.subtitleOrg') : t('aiModels.usage.subtitleAll'))}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <div role="group" aria-label={t('aiModels.usage.view.label')} className="inline-flex overflow-hidden rounded-md border">
            {viewButton('spend', t('aiModels.usage.view.spend'))}
            {viewButton('quality', t('aiModels.usage.view.quality'))}
          </div>
          <label className="flex items-center gap-1 text-muted-foreground">
            {t('aiModels.usage.from')}
            <input
              type="date"
              data-testid="ai-usage-range-from"
              value={from || shown?.from || ''}
              onChange={(e) => setRange({ from: e.target.value })}
              className="rounded-md border bg-background px-2 py-1 text-sm text-foreground"
            />
          </label>
          <label className="flex items-center gap-1 text-muted-foreground">
            {t('aiModels.usage.to')}
            <input
              type="date"
              data-testid="ai-usage-range-to"
              value={to || shown?.to || ''}
              onChange={(e) => setRange({ to: e.target.value })}
              className="rounded-md border bg-background px-2 py-1 text-sm text-foreground"
            />
          </label>
        </div>
      </div>

      <div className="flex flex-wrap gap-1 border-b px-6 py-2" role="tablist" aria-label={t('aiModels.usage.groupByLabel')}>
        {tab.view === 'spend'
          ? AI_USAGE_GROUP_BYS.map((g) => (
            <button
              key={g}
              type="button"
              role="tab"
              aria-selected={tab.groupBy === g}
              data-testid={`ai-usage-groupby-${g}`}
              onClick={() => select({ view: 'spend', groupBy: g })}
              className={`rounded-md px-3 py-1.5 text-sm ${tab.groupBy === g ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}`}
            >
              {t(/* i18n-dynamic */ GROUP_LABEL_KEYS[g])}
            </button>
          ))
          : AI_QUALITY_GROUP_BYS.map((g) => (
            <button
              key={g}
              type="button"
              role="tab"
              aria-selected={tab.groupBy === g}
              data-testid={`ai-quality-groupby-${g}`}
              onClick={() => select({ view: 'quality', groupBy: g })}
              className={`rounded-md px-3 py-1.5 text-sm ${tab.groupBy === g ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted'}`}
            >
              {t(/* i18n-dynamic */ QUALITY_GROUP_LABEL_KEYS[g])}
            </button>
          ))}
      </div>

      {tab.view === 'quality' ? (
        <AiQualityTable groupBy={tab.groupBy} orgId={orgId} from={from} to={to} onRange={setQualityRange} />
      ) : (
      <StateRegion label={t(/* i18n-dynamic */ TITLE_KEYS[spendGroup])}>
      {failed ? (
        <LoadErrorState error={failed} onRetry={() => { setFailed(null); setAttempt((n) => n + 1); }} title={t('aiModels.usage.error')} size="sm" testId="ai-usage-breakdown-error" />
      ) : !data ? (
        <LoadingState layout="rows" columns={8} rows={3} label={t('aiModels.usage.loading')} testId="ai-usage-breakdown-loading" />
      ) : data.rows.length === 0 ? (
        <EmptyState title={t('aiModels.usage.empty')} variant="plain" size="sm" testId="ai-usage-breakdown-empty" />
      ) : (
        <>
        <div className="px-6 py-3">
          {complete
            ? <SearchBox value={search} onChange={setSearch} scope={t('aiModels.usage.searchScope')} wait={false} framed testId="ai-usage-search" />
            : <p className="text-sm text-warning-ink" data-testid="ai-usage-breakdown-cut">{t('aiModels.usage.cut', { count: rows.length })}</p>}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="ai-usage-breakdown-table">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                {head('name', t(/* i18n-dynamic */ GROUP_LABEL_KEYS[spendGroup]), 'px-6 py-2')}
                {head('calls', t('aiModels.usage.calls'), 'px-3 py-2')}
                {head('cost', t('aiModels.usage.cost'), 'px-3 py-2')}
                {head('input', t('aiModels.usage.inputTokens'), 'px-3 py-2')}
                {head('output', t('aiModels.usage.outputTokens'), 'px-3 py-2')}
                {head('refusals', t('aiModels.usage.refusals'), 'px-3 py-2')}
                {head('fallbacks', t('aiModels.usage.fallbacks'), 'px-3 py-2')}
                {head('failovers', t('aiModels.usage.failovers'), 'px-6 py-2')}
              </tr>
            </thead>
            <tbody>
              {list.pageRows.map((r) => (
                <tr key={r.key} className="border-b last:border-0" data-testid={`ai-usage-breakdown-row-${r.key}`}>
                  <td className="px-6 py-2">
                    {nameOf(r)}
                    {spendGroup === 'model' && r.connectionDisconnected && (
                      <span
                        data-testid={`ai-usage-breakdown-disconnected-${r.key}`}
                        title={t('aiModels.usage.disconnectedHint')}
                        className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                      >
                        {t('aiModels.usage.disconnected')}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(r.invocations)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatCurrency(r.costCents / 100)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(r.inputTokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(r.outputTokens)}</td>
                  <td className="px-3 py-2 text-right tabular-nums" data-testid={`ai-usage-breakdown-refusals-${r.key}`}>{formatRefusals(r)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatNumber(r.fallbacks)}</td>
                  <td className="px-6 py-2 text-right tabular-nums" title={t('aiModels.usage.failoversHelp')} data-testid={`ai-usage-breakdown-failovers-${r.key}`}>{formatNumber(r.failovers)}</td>
                </tr>
              ))}
              {found.length === 0 && (
                <tr>
                  <td colSpan={8}>
                    <NoMatchState object={t('aiModels.usage.rows')} onClearFilters={() => setSearch('')} variant="plain" size="sm" testId="ai-usage-breakdown-no-match" />
                  </td>
                </tr>
              )}
            </tbody>
            {/* What the period holds: a page or a search leaves it as it is. */}
            <tfoot>
              <tr className="border-t font-medium" data-testid="ai-usage-breakdown-totals">
                <td className="px-6 py-2">{t('aiModels.usage.total')}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatNumber(data.totals.invocations)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatCurrency(data.totals.costCents / 100)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatNumber(data.totals.inputTokens)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatNumber(data.totals.outputTokens)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatRefusals(data.totals)}</td>
                <td className="px-3 py-2 text-right tabular-nums">{formatNumber(data.totals.fallbacks)}</td>
                <td className="px-6 py-2 text-right tabular-nums" title={t('aiModels.usage.failoversHelp')}>{formatNumber(data.totals.failovers)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
        {list.pager && <div className="border-t px-6 py-2"><ListPager {...list.pager} /></div>}
        </>
      )}
      </StateRegion>
      )}
      <p className="border-t px-6 py-3 text-xs text-muted-foreground">{quality ? t('aiModels.quality.footnote') : t('aiModels.usage.footnote')}</p>
    </div>
  );
}
