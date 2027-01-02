import '@/lib/i18n';
import { ShieldAlert, AlertTriangle, CheckCircle, Activity } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { ReadRegion, readBody, useRead } from '../shared/states';
import { RISK_CHART_COLORS, DATA_TYPE_CHART_COLORS } from './constants';
import { useSensitiveDataLabels, sortByRisk } from './useSensitiveDataLabels';
import SensitiveDataAccessDenied from './SensitiveDataAccessDenied';
import HashLink from '../shared/HashLink';
import { formatNumber } from '@/lib/i18n/format';
import { findingsHash } from './sensitiveDataView';

type DashboardData = {
  totals: {
    findings: number;
    open: number;
    criticalOpen: number;
    remediated24h: number;
    averageOpenAgeHours: number;
  };
  byDataType: Record<string, number>;
  byRisk: Record<string, number>;
};

/** A number that opens the findings it counts. */
function CountLink({ label, value, hash }: { label: string; value: number; hash: string }) {
  return <HashLink hash={hash} aria-label={`${label}: ${formatNumber(value)}`} className="hover:text-primary hover:underline">{formatNumber(value)}</HashLink>;
}

function StatCard({ label, value, icon, accent, hash }: { label: string; value: number; icon: React.ReactNode; accent?: string; /** The list of what it counts, where there is one. */ hash?: string }) {
  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{label}</p>
        <span className={accent ?? 'text-muted-foreground'}>{icon}</span>
      </div>
      <p className="mt-2 text-3xl font-bold">{hash ? <CountLink label={label} value={value} hash={hash} /> : formatNumber(value)}</p>
    </div>
  );
}

function BarChart({ data, colorMap, title, labelFor, hashFor }: { hashFor: (key: string) => string;  data: Record<string, number>; colorMap: Record<string, string>; title: string; labelFor: (key: string) => string }) {
  const { t } = useTranslation('security');
  const entries = Object.entries(data);
  const max = Math.max(...entries.map(([, v]) => v), 1);

  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      <h3 className="text-sm font-semibold">{title}</h3>
      <div className="mt-4 space-y-3">
        {entries.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {t('sensitiveDataDashboardTab.empty.noDataYet', { defaultValue: 'No data yet' })}
          </p>
        )}
        {entries.map(([key, count]) => (
          <div key={key}>
            <div className="flex items-center justify-between text-sm">
              <span>{labelFor(key)}</span>
              <span className="font-medium"><CountLink label={labelFor(key)} value={count} hash={hashFor(key)} /></span>
            </div>
            <div className="mt-1 h-2 w-full rounded-full bg-muted">
              <div
                className="h-2 rounded-full transition-all"
                style={{
                  width: `${(count / max) * 100}%`,
                  backgroundColor: colorMap[key] ?? '#6b7280',
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function PieChart({ data, colorMap, title, labelFor, hashFor, order }: { hashFor: (key: string) => string;  data: Record<string, number>; colorMap: Record<string, string>; title: string; labelFor: (key: string) => string; order?: (entries: Array<[string, number]>) => Array<[string, number]> }) {
  const { t } = useTranslation('security');
  const entries = order ? order(Object.entries(data)) : Object.entries(data);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);

  let cumulativePercent = 0;
  const segments = entries.map(([key, count]) => {
    const percent = total > 0 ? (count / total) * 100 : 0;
    const startPercent = cumulativePercent;
    cumulativePercent += percent;
    return { key, count, percent, startPercent, color: colorMap[key] ?? '#6b7280' };
  });

  const gradientStops = segments
    .map((s) => `${s.color} ${s.startPercent}% ${s.startPercent + s.percent}%`)
    .join(', ');

  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      <h3 className="text-sm font-semibold">{title}</h3>
      <div className="mt-4 flex items-center gap-6">
        <div
          className="h-32 w-32 shrink-0 rounded-full"
          style={{
            background: total > 0
              ? `conic-gradient(${gradientStops})`
              : 'hsl(var(--muted))',
          }}
        />
        <div className="space-y-2">
          {segments.map((s) => (
            <div key={s.key} className="flex items-center gap-2 text-sm">
              <span className="h-3 w-3 rounded-full" style={{ backgroundColor: s.color }} />
              <span>{labelFor(s.key)}</span>
              <span className="text-muted-foreground">(<CountLink label={labelFor(s.key)} value={s.count} hash={hashFor(s.key)} />)</span>
            </div>
          ))}
          {total === 0 && (
            <p className="text-sm text-muted-foreground">
              {t('sensitiveDataDashboardTab.empty.noDataYet', { defaultValue: 'No data yet' })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

export default function DashboardTab() {
  const { t } = useTranslation('security');
  const { riskLabel, dataTypeLabel } = useSensitiveDataLabels();
  const read = useRead('/sensitive-data/dashboard', async (url, signal) => {
    const json = await readBody<{ data?: DashboardData }>(await fetchWithAuth(url, { signal }));
    if (!json.data) throw new Error('[DashboardTab] the answer holds no data');
    return json.data;
  });

  if (read.error?.kind === 'forbidden') return <SensitiveDataAccessDenied />;

  return (
    <ReadRegion
      read={read}
      label={t('sensitiveDataDashboardTab.stats.totalFindings', { defaultValue: 'Total Findings' })}
      errorTitle={t('sensitiveDataDashboardTab.errors.fetchDashboard', { defaultValue: 'Failed to fetch dashboard' })}
      layout="cards"
      testId="sensitive-dashboard"
    >
      {(data) => (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label={t('sensitiveDataDashboardTab.stats.totalFindings', { defaultValue: 'Total Findings' })} value={data.totals.findings} hash={findingsHash()} icon={<ShieldAlert className="h-5 w-5" />} />
        <StatCard label={t('sensitiveDataDashboardTab.stats.criticalOpen', { defaultValue: 'Critical Open' })} value={data.totals.criticalOpen} hash={findingsHash({ risk: 'critical', status: 'open' })} icon={<AlertTriangle className="h-5 w-5" />} accent="text-destructive-ink" />
        <StatCard label={t('sensitiveDataDashboardTab.stats.remediated24h', { defaultValue: 'Remediated (24h)' })} value={data.totals.remediated24h} icon={<CheckCircle className="h-5 w-5" />} accent="text-success-ink" />
        <StatCard label={t('sensitiveDataDashboardTab.stats.openFindings', { defaultValue: 'Open Findings' })} value={data.totals.open} hash={findingsHash({ status: 'open' })} icon={<Activity className="h-5 w-5" />} accent="text-warning-ink" />
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <BarChart labelFor={dataTypeLabel} hashFor={(type) => findingsHash({ type })} data={data.byDataType} colorMap={DATA_TYPE_CHART_COLORS} title={t('sensitiveDataDashboardTab.charts.findingsByDataType')} />
        <PieChart labelFor={riskLabel} hashFor={(risk) => findingsHash({ risk })} order={sortByRisk} data={data.byRisk} colorMap={RISK_CHART_COLORS} title={t('sensitiveDataDashboardTab.charts.riskDistribution')} />
      </div>
    </div>
      )}
    </ReadRegion>
  );
}
