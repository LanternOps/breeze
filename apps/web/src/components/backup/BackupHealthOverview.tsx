// apps/web/src/components/backup/BackupHealthOverview.tsx
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BackupHealth, BackupHealthRow, BackupHealthSummary } from '@breeze/shared';

import { formatNumber } from '@/lib/i18n/format';
import { cn, widthPercentClass } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { ErrorState } from '../shared/states/ErrorState';
import BackupHealthDeviceTable from './BackupHealthDeviceTable';
import { recencyBuckets, statusBuckets } from './backupHealthBuckets';
import '../../lib/i18n';

type Filters = {
  health: BackupHealth | 'all';
  source: 'all' | 'breeze' | 'provider';
  search: string;
  withBackup: boolean;
};

/** The most rows that the server gives at once. */
const PAGE_ROWS = 200;
const NO_ROWS: BackupHealthRow[] = [];
const EMPTY_FILTERS: Filters = { health: 'all', source: 'all', search: '', withBackup: true };

function BarGroup({
  title,
  testIdPrefix,
  buckets,
  label,
}: {
  title: string;
  testIdPrefix: string;
  buckets: Array<{ id: string; count: number; percent: number; className: string }>;
  label: (id: string) => string;
}) {
  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      <h3 className="text-base font-semibold text-foreground">{title}</h3>
      <div className="mt-4 space-y-3">
        {buckets.map((bucket) => (
          <div key={bucket.id} data-testid={`${testIdPrefix}-${bucket.id}`} className="space-y-1">
            <div className="flex items-center justify-between text-sm">
              <span className="text-foreground">{label(bucket.id)}</span>
              <span className="text-xs text-muted-foreground">
                <span>{bucket.count}</span>
                <span> · </span>
                <span>{bucket.percent}</span>
                <span>%</span>
              </span>
            </div>
            {/* Same bar shape as the storage-provider bars (BackupOverviewContent.tsx:344). */}
            <div className="h-2 w-full rounded-full bg-muted">
              <div className={cn('h-2 rounded-full', bucket.className, widthPercentClass(bucket.percent))} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function BackupHealthOverview({ orgId, readAgain }: {
  orgId: string | null;
  /** Another number reads the list again. */
  readAgain?: number;
}) {
  const { t } = useTranslation('backup');
  const [rows, setRows] = useState<BackupHealthRow[]>([]);
  const [summary, setSummary] = useState<BackupHealthSummary | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [unmappedDevices, setUnmappedDevices] = useState(0);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [loading, setLoading] = useState(true);
  // The page whose read failed (null: the first), for Retry to ask for again.
  const [failed, setFailed] = useState<{ cursor: string | null } | null>(null);
  // The organization the answer on screen is of. Another one's is never shown.
  const [answerOf, setAnswerOf] = useState<string | null | undefined>(undefined);

  // Which list the rows on screen are of, and how many pages of it were asked
  // for; only the newest read is shown.
  const shown = useRef<{ of: string; pages: number }>({ of: '', pages: 0 });
  const latest = useRef(0);
  const load = useCallback(
    async (cursor: string | null) => {
      const mine = ++latest.current;
      const list = JSON.stringify([orgId, filters]);
      const same = shown.current.of === list;
      if (cursor) shown.current.pages += 1;
      // Read again behind the rows: as many pages as there are on screen.
      let pages = cursor || !same ? 1 : shown.current.pages;
      setLoading(true);
      const params = new URLSearchParams();
      if (orgId) params.set('orgId', orgId);
      if (filters.health !== 'all') params.set('health', filters.health);
      if (filters.source !== 'all') params.set('source', filters.source);
      if (filters.search.trim()) params.set('search', filters.search.trim());
      params.set('withBackup', String(filters.withBackup));
      params.set('limit', String(PAGE_ROWS));
      if (cursor) params.set('cursor', cursor);
      try {
        const read: BackupHealthRow[] = [];
        let data;
        do {
          const response = await fetchWithAuth(`/backup/health/devices?${params.toString()}`);
          if (!response.ok) throw new Error(`${response.status}`);
          const payload = await response.json();
          if (mine !== latest.current) return;
          data = payload?.data ?? {};
          read.push(...(data.rows ?? []));
          if (data.nextCursor) params.set('cursor', data.nextCursor);
          pages -= 1;
        } while (pages > 0 && data.nextCursor);
        if (!same) shown.current = { of: list, pages: 1 };
        setFailed(null);
        setAnswerOf(orgId);
        setRows((current) => (cursor ? [...current, ...read] : read));
        setSummary(data.summary ?? null);
        setNextCursor(data.nextCursor ?? null);
        setStale(Boolean(data.stale));
        setUnmappedDevices(Number(data.unmappedDevices ?? 0));
      } catch (err) {
        console.error('[BackupHealthOverview] load:', err);
        if (mine !== latest.current) return;
        if (cursor) shown.current.pages -= 1;
        // What is on screen is of another organization or of other filters.
        if (!same) {
          shown.current = { of: '', pages: 0 };
          setRows([]);
          setSummary(null);
          setNextCursor(null);
          setStale(false);
          setUnmappedDevices(0);
        }
        // An empty table under a failed fetch reads as "nothing needs
        // attention". Say what actually happened instead.
        setAnswerOf(orgId);
        setFailed({ cursor });
      } finally {
        if (mine === latest.current) setLoading(false);
      }
    },
    [filters, orgId],
  );

  useEffect(() => {
    void load(null);
  }, [load, readAgain]);

  const current = answerOf === orgId;
  const shownRows = current ? rows : NO_ROWS;
  const shownSummary = current ? summary : null;
  const shownFailed = current ? failed : null;
  const retry = () => void load(shownFailed?.cursor ?? null);

  const providerLabels = [...new Set(shownRows.flatMap((row) => row.providerKey ? [row.providerKey] : []))]
    .map((provider) => t(/* i18n-dynamic */ `integrations:backupProviders.${provider}`, { defaultValue: provider }));

  const patchFilters = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('backupHealth.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('backupHealth.subtitle')}</p>
      </div>

      {current && stale && (
        <div data-testid="backup-health-stale" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/15 p-3 text-sm text-warning-ink">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('backupHealth.staleBanner')}</span>
        </div>
      )}

      {current && unmappedDevices > 0 && (
        <div data-testid="backup-health-unmapped" className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
          {t('backupHealth.unmappedNotice', { value: unmappedDevices })}
        </div>
      )}

      {/* Without a row the list says it in the place of the rows. */}
      {shownFailed && shownRows.length > 0 && (
        <ErrorState title={t('backupHealth.error')} onRetry={retry} busy={loading} testId="backup-health-error" />
      )}

      {shownSummary && (
        <>
          <div className="flex flex-wrap gap-4 text-sm text-muted-foreground">
            <span data-testid="backup-health-coverage">
              {t('backupHealth.coverage', { covered: shownSummary.endpoints.covered, total: shownSummary.endpoints.total })}
            </span>
            <span data-testid="backup-health-provider-only">
              {t('backupHealth.providerOnly', { value: shownSummary.providerOnly })}
            </span>
            <span data-testid="backup-health-m365">
              {t('backupHealth.saasAccounts', { value: shownSummary.m365Accounts })}
              <span data-testid="backup-health-saas-subtitle" className="block text-xs">
                {t('backupHealth.saasAccountsSubtitle')}
              </span>
            </span>
          </div>
          <p data-testid="backup-health-definition" className="text-xs text-muted-foreground">
            {t('backupHealth.definition')}
          </p>

          <div className="grid gap-6 lg:grid-cols-2">
            <BarGroup
              title={t('backupHealth.statusTitle')}
              testIdPrefix="backup-health-status"
              buckets={statusBuckets(shownSummary.byStatus, shownSummary.byStatusBucket)}
              label={(id) => t(/* i18n-dynamic */ `backupHealth.status.${id}`)}
            />
            <BarGroup
              title={t('backupHealth.recencyTitle')}
              testIdPrefix="backup-health-recency"
              buckets={recencyBuckets(shownSummary.byRecency)}
              label={(id) => t(/* i18n-dynamic */ `backupHealth.recency.${id}`)}
            />
          </div>
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <select
          data-testid="backup-health-filter-health"
          aria-label={t('backupHealth.title')}
          value={filters.health}
          onChange={(e) => patchFilters({ health: e.target.value as Filters['health'] })}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="all">{t('backupHealth.healthAll')}</option>
          {(['critical', 'warning', 'healthy', 'unknown'] as const).map((value) => (
            <option key={value} value={value}>
              {t(/* i18n-dynamic */ `backupHealth.health.${value}`)}
            </option>
          ))}
        </select>
        <select
          data-testid="backup-health-filter-source"
          aria-label={t('backupHealth.table.source')}
          value={filters.source}
          onChange={(e) => patchFilters({ source: e.target.value as Filters['source'] })}
          className="h-9 rounded-md border bg-background px-2 text-sm"
        >
          <option value="all">{t('backupHealth.sourceAll')}</option>
          <option value="breeze">{t('backupHealth.sourceBreeze')}</option>
          <option value="provider">{providerLabels.join(', ') || t('backupHealth.sourceProvider')}</option>
        </select>
        <input
          data-testid="backup-health-filter-search"
          value={filters.search}
          placeholder={t('backupHealth.searchPlaceholder')}
          aria-label={t('backupHealth.searchPlaceholder')}
          onChange={(e) => patchFilters({ search: e.target.value })}
          className="h-9 min-w-[220px] rounded-md border bg-background px-2 text-sm"
        />
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <input
            data-testid="backup-health-filter-without-backup"
            type="checkbox"
            checked={!filters.withBackup}
            onChange={(e) => patchFilters({ withBackup: !e.target.checked })}
          />
          <span>{t('backupHealth.includeWithoutBackup')}</span>
        </label>
        {loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
      </div>

      {current && nextCursor && (
        <div data-testid="backup-health-cut" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <p>{t('backupHealth.notAllLoaded', { shown: formatNumber(shownRows.length) })}</p>
          <button
            type="button"
            data-testid="backup-health-load-more"
            disabled={loading}
            onClick={() => void load(nextCursor)}
            className="rounded-md border bg-card px-3 py-1.5 font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            {t('backupHealth.loadMore')}
          </button>
        </div>
      )}

      <BackupHealthDeviceTable
        rows={shownRows}
        complete={!(current && nextCursor)}
        loading={loading || !current}
        failed={shownFailed !== null && shownRows.length === 0}
        onRetry={retry}
        narrowKey={JSON.stringify([orgId, filters])}
      />
    </div>
  );
}
