import { useCallback, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import ReportPreview from './ReportPreview';
import { getBrowserTimezone } from './reportExport';

type PreviewData = NonNullable<React.ComponentProps<typeof ReportPreview>['data']>;

type Props = {
  /** The report's own org; omitted for a partner-owned report. */
  orgId: string | null;
  /** The stored config merged with the options form, exactly what a save would persist. */
  config: Record<string, unknown>;
};

/** True when the run found no computers and no other equipment at all. */
function hasNoEquipment(data: PreviewData): boolean {
  const summary = data.data?.summary as
    | { computers?: { total?: number }; otherEquipmentCount?: number }
    | undefined;
  const rows = Array.isArray(data.data?.rows) ? (data.data?.rows.length ?? 0) : 0;
  return rows === 0 && (summary?.computers?.total ?? 0) === 0 && (summary?.otherEquipmentCount ?? 0) === 0;
}

/**
 * On-demand preview for the Hardware Lifecycle report (disk space over time
 * W15, #13179), including its Storage block. Runs the same ad-hoc generate the
 * Backup Status panel uses, under the caller's own org and site authority;
 * nothing is stored. It runs only when the user asks.
 */
export default function HardwareLifecyclePreviewPanel({ orgId, config }: Props) {
  const { t } = useTranslation('reports');
  const [data, setData] = useState<PreviewData>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();

  const run = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      // runaction-exempt: read-only generation, not a mutation; failures render inline below.
      const response = await fetchWithAuth('/reports/generate', {
        method: 'POST',
        body: JSON.stringify({
          type: 'hardware_lifecycle',
          config,
          format: 'pdf',
          ...(orgId ? { orgId } : {}),
        }),
      });
      if (!response.ok) throw new Error('generate failed with status ' + response.status);
      const body = (await response.json()) as PreviewData | null;
      // A 200 that is not a report result must not read as "no equipment".
      if (!body || typeof body !== 'object' || !body.data || !Array.isArray(body.data.rows)) {
        throw new Error('generate returned an unexpected body');
      }
      setData(body);
    } catch (err) {
      console.error('[hardware-lifecycle-preview] generate failed', err);
      setData(undefined);
      // Never show a raw parser or network message; the original is logged above.
      setError(t('reports.reportEditPage.lifecyclePreview.error'));
    } finally {
      setLoading(false);
    }
  }, [config, orgId, t]);

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('reports.reportEditPage.lifecyclePreview.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('reports.reportEditPage.lifecyclePreview.description')}</p>
        </div>
        <button
          type="button"
          data-testid="hardware-lifecycle-preview-run"
          onClick={run}
          disabled={loading}
          className="inline-flex h-10 shrink-0 items-center gap-2 rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-60"
        >
          {loading && <Loader2 className="h-4 w-4 animate-spin" />}
          {t('reports.reportEditPage.lifecyclePreview.run')}
        </button>
      </div>
      {error && (
        <p data-testid="hardware-lifecycle-preview-error" role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {data && !loading && (hasNoEquipment(data) ? (
        <p data-testid="hardware-lifecycle-preview-empty" className="text-sm text-muted-foreground">
          {t('reports.reportEditPage.lifecyclePreview.empty')}
        </p>
      ) : (
        <ReportPreview data={data} timezone={getBrowserTimezone()} />
      ))}
    </div>
  );
}
