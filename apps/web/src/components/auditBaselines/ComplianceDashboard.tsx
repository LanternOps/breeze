import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { Monitor, CheckCircle2, AlertTriangle, BarChart3 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { EmptyState, readBody, ReadRegion, useRead } from '../shared/states';
import HashLink from '../shared/HashLink';
import type { ListColumn } from '../shared/list';
import { useOrgStore } from '../../stores/orgStore';
import { CHIP_TONE } from '../shared/chipTones';
import { BaselineTable } from './baselineListView';

type BaselineSummary = {
  baselineId: string;
  baselineName: string;
  osType: string;
  total: number;
  compliant: number;
  nonCompliant: number;
  averageScore: number;
};

type ComplianceData = {
  totalDevices: number;
  compliant: number;
  nonCompliant: number;
  averageScore: number;
  baselines: BaselineSummary[];
};

const osLabelKey: Record<string, string> = { windows: 'windows', macos: 'macos', linux: 'linux' };
const osBadge: Record<string, string> = {
  windows: CHIP_TONE.neutral,
  macos: CHIP_TONE.neutral,
  linux: CHIP_TONE.neutral,
};

function scoreColor(score: number): string {
  if (score >= 90) return 'text-success-ink';
  if (score >= 70) return 'text-warning-ink';
  return 'text-destructive-ink';
}

function scoreBarColor(score: number): string {
  if (score >= 90) return 'bg-green-500';
  if (score >= 70) return 'bg-yellow-500';
  return 'bg-red-500';
}

async function loadCompliance(url: string): Promise<ComplianceData> {
  const body = await readBody<ComplianceData | null>(await fetchWithAuth(url));
  if (typeof body?.totalDevices !== 'number') throw new Error('The compliance summary came without its numbers');
  return body;
}

export default function ComplianceDashboard() {
  const { t } = useTranslation('security');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const read = useRead(`/audit-baselines/compliance?${new URLSearchParams(currentOrgId ? { orgId: currentOrgId } : {})}`, loadCompliance);
  return (
    <ReadRegion
      read={read}
      label={t('auditBaselinesAuditBaselinesPage.tabs.dashboard')}
      errorTitle={t('auditBaselinesComplianceDashboard.messages.fetchFailed')}
      layout="cards"
      testId="audit-baselines-compliance"
    >
      {(data) => <Compliance data={data} />}
    </ReadRegion>
  );
}

function Compliance({ data }: { data: ComplianceData }) {
  const { t } = useTranslation('security');
  if (data.totalDevices === 0) {
    return (
      <EmptyState
        icon={<BarChart3 className="h-7 w-7" />}
        title={t('auditBaselinesComplianceDashboard.empty.title')}
        description={t('auditBaselinesComplianceDashboard.empty.description')}
        action={
          <HashLink
            hash="baselines"
            data-testid="audit-baselines-open-list"
            className="inline-flex items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            {t('auditBaselinesComplianceDashboard.empty.action')}
          </HashLink>
        }
        testId="audit-baselines-dashboard-empty"
      />
    );
  }

  const compliantPct = data.totalDevices > 0
    ? Math.round((data.compliant / data.totalDevices) * 100)
    : 0;

  const columns: ListColumn<BaselineSummary>[] = [
    {
      id: 'baseline',
      label: t('auditBaselinesComplianceDashboard.table.baseline'),
      card: 'title',
      cell: (bl) => (
        <a href={`/audit-baselines/${bl.baselineId}`} className="font-medium text-primary hover:underline">
          {bl.baselineName}
        </a>
      ),
    },
    {
      id: 'os',
      label: t('auditBaselinesComplianceDashboard.table.os'),
      cell: (bl) => (
        <span className={cn('inline-flex rounded-full border px-2.5 py-0.5 text-xs font-medium', osBadge[bl.osType] ?? '')}>
          {osLabelKey[bl.osType] ? t(/* i18n-dynamic */ `auditBaselinesComplianceDashboard.os.${osLabelKey[bl.osType]}`) : bl.osType}
        </span>
      ),
    },
    { id: 'devices', label: t('auditBaselinesComplianceDashboard.table.devices'), align: 'right', cell: (bl) => bl.total },
    {
      id: 'score',
      label: t('auditBaselinesComplianceDashboard.table.avgScore'),
      align: 'right',
      cell: (bl) => <span className={cn('font-semibold', scoreColor(bl.averageScore))}>{bl.averageScore}</span>,
    },
    {
      id: 'status',
      label: t('auditBaselinesComplianceDashboard.table.status'),
      cell: (bl) => (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <div className="h-2 w-24 rounded-full bg-muted">
            <div className={cn('h-2 rounded-full', scoreBarColor(bl.averageScore))} style={{ width: `${bl.averageScore}%` }} />
          </div>
          <span className="text-xs text-muted-foreground">
            {t('auditBaselinesComplianceDashboard.compliantRatio', { compliant: bl.compliant, total: bl.total })}
          </span>
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="rounded-full border bg-muted/30 p-2">
              <Monitor className="h-4 w-4 text-muted-foreground" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('auditBaselinesComplianceDashboard.cards.results')}</p>
              <p className="text-xl font-semibold">{data.totalDevices}</p>
              <p className="text-xs text-muted-foreground">{t('auditBaselinesComplianceDashboard.cards.resultsHint')}</p>
            </div>
          </div>
        </div>

        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="rounded-full border bg-muted/30 p-2">
              <CheckCircle2 className="h-4 w-4 text-green-500" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('auditBaselinesComplianceDashboard.cards.compliant')}</p>
              <p className="text-xl font-semibold">
                {compliantPct}%
                <span className="ml-1 text-sm font-normal text-muted-foreground">
                  ({data.compliant}/{data.totalDevices})
                </span>
              </p>
            </div>
          </div>
        </div>

        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="rounded-full border bg-muted/30 p-2">
              <AlertTriangle className="h-4 w-4 text-red-500" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('auditBaselinesComplianceDashboard.cards.nonCompliant')}</p>
              <p className="text-xl font-semibold">{data.nonCompliant}</p>
            </div>
          </div>
        </div>

        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="rounded-full border bg-muted/30 p-2">
              <BarChart3 className="h-4 w-4 text-muted-foreground" />
            </div>
            <div>
              <p className="text-xs text-muted-foreground">{t('auditBaselinesComplianceDashboard.cards.averageScore')}</p>
              <p className={cn('text-xl font-semibold', scoreColor(data.averageScore))}>
                {data.averageScore}
              </p>
            </div>
          </div>
        </div>
      </div>

      {data.baselines.length > 0 && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h3 className="mb-4 text-sm font-semibold">{t('auditBaselinesComplianceDashboard.byBaseline')}</h3>
          <BaselineTable
            view={null}
            label={t('auditBaselinesComplianceDashboard.byBaseline')}
            columns={columns}
            rows={data.baselines}
            getRowId={(bl) => bl.baselineId}
            variant="flat"
            testId="audit-baselines-results"
          />
        </div>
      )}
    </div>
  );
}
