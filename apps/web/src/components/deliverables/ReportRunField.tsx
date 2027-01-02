import { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { isDeliverableEvidenceReportType } from '@breeze/shared';
import type { Fetcher } from '../../lib/api/serviceDeliverables';
import { formatDateTime } from '../../lib/dateTimeFormat';
import { readBody, useRead } from '../shared/states/useRead';

const RUNS_PER_READ = 100;

interface ReportRun {
  id: string;
  reportName: string | null;
  reportType: string;
  completedAt: string | null;
  createdAt: string;
}

/** The finished report runs of one organization that the server takes as evidence, the newest first. */
export function ReportRunField({ fetcher, orgId, value, onChange, disabled, className, labelClassName }: {
  fetcher: Fetcher;
  orgId: string;
  /** '' = none. */
  value: string;
  onChange: (runId: string) => void;
  disabled: boolean;
  className: string;
  labelClassName: string;
}) {
  const { t } = useTranslation('deliverables');
  const id = useId();
  const pages = useRef(1);
  const read = useRead(`${orgId}:/reports/runs`, async (_key, signal) => {
    const runs = new Map<string, ReportRun>();
    let more = false;
    for (let page = 1; page <= pages.current; page += 1) {
      const res = await fetcher(
        `/reports/runs?orgId=${encodeURIComponent(orgId)}&status=completed&limit=${RUNS_PER_READ}&page=${page}`,
        { orgIdOverride: orgId, signal },
      );
      const body = await readBody<{ data?: unknown; pagination?: { total?: number } }>(res);
      // Anything else would read as "there is no run".
      if (!Array.isArray(body.data)) throw new Error('report runs: the answer holds no list');
      for (const run of body.data as ReportRun[]) runs.set(run.id, run);
      more = (body.pagination?.total ?? 0) > page * RUNS_PER_READ;
      if (!more) break;
    }
    return {
      runs: [...runs.values()].filter((run) => typeof run.reportType === 'string' && isDeliverableEvidenceReportType(run.reportType)),
      more,
    };
  }, { keepOnFailure: ({ runs }) => runs.length > 0 });
  const older = () => {
    pages.current += 1;
    read.reload();
  };
  const runs = read.data?.runs ?? [];
  return (
    <div>
      <label htmlFor={id} className={labelClassName}>{t('evidence.reportRun')}</label>
      <select
        id={id}
        className={className}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled || runs.length === 0}
        aria-describedby={`${id}-state`}
        data-testid="occurrence-report-run"
      >
        <option value="">{read.loading && !read.data ? t('drawer.reportRunsLoading') : t('drawer.reportRunNone')}</option>
        {runs.map((run) => (
          <option key={run.id} value={run.id}>
            {run.reportName || t('evidence.reportRun')} — {formatDateTime(run.completedAt ?? run.createdAt)}
          </option>
        ))}
      </select>
      <div id={`${id}-state`} role="status" className="mt-1 text-xs text-muted-foreground">
        {read.error && (
          <p className="text-destructive">
            <span>{read.error.kind === 'forbidden' ? t('errors.reportRunsForbidden') : t('errors.reportRunsLoadFailed')}</span>
            {read.error.kind !== 'forbidden' && (
              <>
                {' '}
                <button type="button" onClick={read.reload} className="underline" data-testid="occurrence-report-runs-retry">
                  {t('actions.retry')}
                </button>
              </>
            )}
          </p>
        )}
        {read.data && runs.length === 0 && !read.data.more && <p>{t('drawer.reportRunsEmpty')}</p>}
        {read.data?.more && !read.error && (
          <p>
            {t('drawer.reportRunsCut')}{' '}
            <button
              type="button"
              // Not `disabled` meanwhile: the focus would be lost.
              aria-disabled={read.loading}
              onClick={read.loading ? undefined : older}
              className="underline hover:text-foreground aria-disabled:opacity-50"
              data-testid="occurrence-report-runs-older"
            >
              {t('drawer.reportRunsOlder')}
            </button>
          </p>
        )}
      </div>
    </div>
  );
}
