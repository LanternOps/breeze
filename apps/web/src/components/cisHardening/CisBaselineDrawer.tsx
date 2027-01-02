import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { ArrowLeft } from 'lucide-react';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { useOrgStore } from '../../stores/orgStore';
import { SEVERITY_CHIP } from '../shared/chipTones';
import { Drawer } from '../shared/Drawer';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { parsePagedAnswer, usePagedRead, type PagedAnswer } from '../shared/list/usePagedRead';
import { ScopeBadge } from '../shared/ScopeBadge';
import { EmptyState, LoadErrorState, LoadingState, NotFoundState } from '../shared/states';
import { ReadRegion } from '../shared/states/ReadRegion';
import CisCheckDevices, { type CisRequest } from './CisCheckDevices';
import CisRemediationRequest from './CisRemediationRequest';
import { failedChecks } from './cisFailedChecks';
import { storedSchedule } from './cisSchedule';
import type { Baseline, ComplianceEntry } from './types';
import { useCisBaselines } from './useCisList';

/** How many results the failed checks are read from, the lowest scores first. */
const RESULTS_READ = 100;

interface CisBaselineDrawerProps {
  baselineId: string;
  /** The failed check whose devices are shown, or null for all failed checks. */
  checkId: string | null;
  refreshKey: number;
  onCheck: (checkId: string | null) => void;
  onClose: () => void;
  onMutate: () => void;
}

/** One baseline: what it sets, and the checks that fail under it. Its address is `#baselines&baseline=<id>`. */
export default function CisBaselineDrawer({ baselineId, checkId, refreshKey, onCheck, onClose, onMutate }: CisBaselineDrawerProps) {
  const { t } = useTranslation(['security', 'common']);
  const baselines = useCisBaselines(refreshKey);
  const baseline = baselines.data?.find((one) => one.id === baselineId);
  // Held here, so that reading the checks again does not close the question or lose its text.
  // It belongs to the organization it was opened for: a switch closes it.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [request, setRequest] = useState<(CisRequest & { orgId: string | null }) | null>(null);
  if (request && request.orgId !== currentOrgId) setRequest(null);

  return (
    <>
      <Drawer
        open
        onClose={onClose}
        width="max-w-5xl"
        dataTestId="cis-baseline-drawer"
        title={baseline?.name ?? t('cisHardeningCisComplianceTab.table.baseline')}
      >
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <ReadRegion
            read={baselines}
            label={t('cisHardeningCisComplianceTab.table.baseline')}
            errorTitle={t('cisHardeningCisHardeningPage.messages.loadFailed')}
            layout="rows"
            testId="cis-baseline-drawer"
          >
            {() => (baseline ? (
              <div className="space-y-6">
                <BaselineFacts baseline={baseline} />
                <FailedChecks baseline={baseline} checkId={checkId} refreshKey={refreshKey} onCheck={onCheck} onRequest={(asked) => setRequest({ ...asked, orgId: currentOrgId })} />
              </div>
            ) : (
              <NotFoundState object={t('cisHardeningCisComplianceTab.table.baseline')} homeHref="#baselines" testId="cis-baseline-drawer-missing" />
            ))}
          </ReadRegion>
        </div>
      </Drawer>
      {request && request.orgId === currentOrgId && (
        <CisRemediationRequest
          baselineId={request.baselineId}
          check={request.check}
          devices={request.devices}
          leftOut={request.leftOut}
          refreshKey={refreshKey}
          onRequested={onMutate}
          onClose={() => setRequest(null)}
        />
      )}
    </>
  );
}

function BaselineFacts({ baseline }: { baseline: Baseline }) {
  const { t } = useTranslation('security');
  const orgName = useOrgStore((s) => s.organizations.find((org) => org.id === baseline.orgId)?.name);
  const { customExclusions } = baseline;
  const schedule = storedSchedule(baseline);
  const facts: [label: string, value: ReactNode][] = [
    [t('cisHardeningCisBaselineForm.ownership.scope'), <ScopeBadge key="scope" orgId={baseline.orgId} partnerId={baseline.partnerId} isSystem={false} orgName={orgName} />],
    [t('cisHardeningCisBaselinesTab.table.os'), t(/* i18n-dynamic */ `cisHardeningCisBaselineForm.os.${baseline.osType}`, { defaultValue: baseline.osType })],
    [t('cisHardeningCisBaselinesTab.table.level'), t(/* i18n-dynamic */ `cisHardeningCisBaselineForm.levels.${baseline.level}`, { defaultValue: baseline.level })],
    [t('cisHardeningCisBaselinesTab.table.version'), baseline.benchmarkVersion],
    [t('cisHardeningCisBaselinesTab.table.status'), baseline.isActive ? t('cisHardeningCisBaselinesTab.status.active') : t('cisHardeningCisBaselinesTab.status.inactive')],
    [t('cisHardeningCisBaselinesTab.table.schedule'), schedule.enabled
      ? t('cisHardeningCisBaselinesTab.schedule.everyHours', { hours: schedule.intervalHours })
      : t('cisHardeningCisBaselinesTab.schedule.manual')],
  ];
  // An inactive baseline is not scanned, and one that waits for an approval is not either.
  if (schedule.enabled && schedule.nextScanAt && baseline.isActive && baseline.scheduleApproval?.status !== 'reapproval_required') {
    facts.push([t('cisHardeningCisBaselineDrawer.nextScan'), formatDateTime(schedule.nextScanAt)]);
  }
  if (customExclusions && customExclusions.length > 0) {
    facts.push([
      t('cisHardeningCisBaselineForm.exclusions.title', { count: customExclusions.length }),
      <span key="exclusions" className="wrap-break-word font-mono text-xs">{customExclusions.join(', ')}</span>,
    ]);
  }
  return (
    <div>
      <dl className="grid gap-3 text-sm sm:grid-cols-3" data-testid="cis-baseline-facts">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <HashLink
        hash={`compliance&baselineId=${encodeURIComponent(baseline.id)}`}
        className={cn(ENTITY_LINK_CLASS, 'mt-3 text-sm')}
        data-testid="cis-baseline-results"
      >
        {t('cisHardeningCisBaselineDrawer.results')}
      </HashLink>
    </div>
  );
}

function FailedChecks({ baseline, checkId, refreshKey, onCheck, onRequest }: Pick<CisBaselineDrawerProps, 'checkId' | 'refreshKey' | 'onCheck'> & {
  baseline: Baseline;
  onRequest: (request: CisRequest) => void;
}) {
  const { t } = useTranslation('security');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // A lowest score to match leaves out the scans that measured nothing.
  const params = new URLSearchParams({ baselineId: baseline.id, minScore: '0', sort: 'score', limit: String(RESULTS_READ) });
  if (currentOrgId) params.set('orgId', currentOrgId);
  const read = usePagedRead<PagedAnswer<ComplianceEntry>>(`/cis/compliance?${params.toString()}`, {
    scope: JSON.stringify([currentOrgId, baseline.id]),
    refresh: refreshKey,
    parse: parsePagedAnswer,
  });
  const entries = read.answer?.data;
  const checks = useMemo(() => failedChecks(entries ?? []), [entries]);

  if (read.error) {
    return <LoadErrorState error={read.error} onRetry={read.reload} title={t('cisHardeningCisHardeningPage.messages.loadFailed')} testId="cis-failed-checks-error" />;
  }
  if (!entries || !read.answer) {
    return <LoadingState layout="rows" label={t('cisHardeningCisBaselineDrawer.loading')} testId="cis-failed-checks-loading" />;
  }
  const { total } = read.answer.pagination;
  const partial = total > entries.length && (
    <p className="text-sm text-muted-foreground" data-testid="cis-failed-checks-partial">
      {t('cisHardeningCisBaselineDrawer.partial', { shown: entries.length, total })}
    </p>
  );

  // Of a part of the results the number says so itself: it is not the number of all devices that fail.
  const devicesOf = (count: number) => (partial
    ? t('cisHardeningCisBaselineDrawer.devicesAmongLowest', { count, shown: entries.length })
    : t('cisHardeningCisBaselineDrawer.devices', { count }));

  if (checkId !== null) {
    const check = checks.find((one) => one.id === checkId);
    return (
      <section className="space-y-3">
        <button
          type="button"
          onClick={() => onCheck(null)}
          data-testid="cis-failed-checks-back"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          {t('cisHardeningCisBaselineDrawer.back')}
        </button>
        <h3 className="text-lg font-semibold">
          {t('cisHardeningCisBaselineDrawer.devicesFailing', { checkId })}
        </h3>
        {check?.title && <p className="text-sm">{check.title}</p>}
        {partial}
        {check
          ? <CisCheckDevices key={check.id} baseline={baseline} check={check} refreshKey={refreshKey} onRequest={onRequest} />
          : <EmptyState size="sm" title={t('cisHardeningCisBaselineDrawer.noneFailing')} testId="cis-check-none" />}
      </section>
    );
  }

  return (
    <section className="space-y-3">
      <h3 className="text-lg font-semibold">{t('cisHardeningCisBaselineDrawer.title')}</h3>
      {partial}
      {checks.length === 0 ? (
        <EmptyState
          size="sm"
          title={total === 0 ? t('cisHardeningCisBaselineDrawer.noScored') : t('cisHardeningCisComplianceRow.noFailedFindings')}
          testId="cis-failed-checks-empty"
        />
      ) : (
        <ul className="divide-y rounded-md border" data-testid="cis-failed-checks">
          {checks.map((check) => (
            <li key={check.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className={cn('inline-flex rounded-full border px-2.5 py-0.5 text-xs font-medium', SEVERITY_CHIP[check.severity])}>
                {t(/* i18n-dynamic */ `cisHardeningCisComplianceRow.severity.${check.severity}`)}
              </span>
              <span className="min-w-0 flex-1 basis-60">
                <code className="mr-2 font-mono text-xs text-muted-foreground">{check.id}</code>
                {check.title}
              </span>
              <button
                type="button"
                onClick={() => onCheck(check.id)}
                aria-label={`${check.id}: ${devicesOf(check.entries.length)}`}
                data-testid={`cis-failed-check-${check.id}`}
                className={cn(ENTITY_LINK_CLASS, 'text-left')}
              >
                {devicesOf(check.entries.length)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
