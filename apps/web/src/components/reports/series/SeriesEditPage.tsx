import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
// Islands hydrate independently; initialise i18n here (as ReportEditPage does).
import '../../../lib/i18n';
import { navigateTo } from '@/lib/navigation';
import Breadcrumbs from '../../layout/Breadcrumbs';
import { usePageItemName } from '../../layout/usePageItemName';
import ReportBuilder from '../ReportBuilder';
import { PostureBackupRequiredField } from '../PostureReportOptionsForm';
import {
  DEFAULT_HARDWARE_LIFECYCLE_OPTIONS,
  HardwareLifecycleOptionsFields,
  hardwareLifecycleOptionsFromConfig,
  type HardwareLifecycleOptions,
} from '../HardwareLifecycleOptionsForm';
import { PageHeader } from '../../shared/PageHeader';
import { showToast } from '../../shared/Toast';
import { getBrowserTimezone } from '../reportExport';
import { SeriesDrilldown } from './SeriesDrilldown';
import { fetchSeriesDetail } from './seriesApi';
import { seriesBuilderDefaults } from './seriesConfig';
import { useSeriesAccess } from './useSeriesAccess';
import type { SeriesDetail } from './types';

type LoadState = 'loading' | 'ready' | 'not_found' | 'error';

/** /reports/series/:id — edit a multi-org report's shared definition. */
export default function SeriesEditPage({ seriesId }: { seriesId: string }) {
  const { t } = useTranslation('reports');
  const [detail, setDetail] = useState<SeriesDetail | null>(null);
  /** The organizations as last read. `detail` stays what the form was opened with, so a run changes nothing typed. */
  const [orgState, setOrgState] = useState<SeriesDetail | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [saving, setSaving] = useState(false);
  const { writeReason } = useSeriesAccess();
  const [backupRequired, setBackupRequired] = useState(true);
  const [lifecycleOptions, setLifecycleOptions] = useState<HardwareLifecycleOptions>(DEFAULT_HARDWARE_LIFECYCLE_OPTIONS);

  useEffect(() => {
    let live = true;
    setState('loading');
    fetchSeriesDetail(seriesId)
      .then((loaded) => {
        if (!live) return;
        if (!loaded) {
          setState('not_found');
          return;
        }
        const config = loaded.series.config ?? {};
        setBackupRequired(config.backupRequired !== false);
        setLifecycleOptions(hardwareLifecycleOptionsFromConfig(config));
        setDetail(loaded);
        setOrgState(loaded);
        setState('ready');
      })
      .catch((err: unknown) => {
        if (!live) return;
        console.error('[SeriesEditPage] load failed', err);
        setState('error');
      });
    return () => {
      live = false;
    };
  }, [seriesId]);

  usePageItemName(detail?.series.name);
  const defaultValues = useMemo(() => (detail ? seriesBuilderDefaults(detail.series) : undefined), [detail]);

  const orgReads = useRef(0);
  const refreshOrgs = async () => {
    const read = ++orgReads.current;
    try {
      const loaded = await fetchSeriesDetail(seriesId);
      if (loaded && read === orgReads.current) setOrgState(loaded);
    } catch (err) {
      console.error('[SeriesEditPage] refresh failed', err);
      if (read === orgReads.current) showToast({ type: 'error', message: t('reports.series.editPage.loadFailed') });
    }
  };

  if (state === 'loading') {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="ml-3 text-sm text-muted-foreground">{t('reports.series.editPage.loading')}</p>
      </div>
    );
  }
  if (state !== 'ready' || !detail) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={t('reports.series.editPage.title')}
          actions={
            <a href="/reports" className="inline-flex h-10 items-center rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted">
              {t('reports.series.editPage.back')}
            </a>
          }
        />
        <p
          data-testid={state === 'not_found' ? 'series-edit-not-found' : 'series-edit-error'}
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive"
        >
          {state === 'not_found' ? t('reports.series.editPage.notFound') : t('reports.series.editPage.loadFailed')}
        </p>
      </div>
    );
  }

  const { series } = detail;
  const config = series.config ?? {};
  // Same fold as ReportEditPage's curatedConfig for the two curated types a
  // series can carry; every other type passes its config through.
  const baseConfig =
    series.type === 'security_compliance_posture'
      ? { ...config, backupRequired }
      : series.type === 'hardware_lifecycle'
        ? { ...config, ...lifecycleOptions }
        : config;

  return (
    <div data-testid="series-edit-page" className="space-y-6">
      <Breadcrumbs items={[{ label: t('reports.series.editPage.breadcrumb'), href: '/reports' }, { label: series.name }]} />
      <PageHeader title={t('reports.series.editPage.title')} description={t('reports.series.editPage.description', { name: series.name })} />
      {orgState && (
        <section aria-labelledby="series-edit-orgs-title" className="rounded-lg border bg-card p-6 shadow-xs">
          <h2 id="series-edit-orgs-title" className="text-sm font-semibold">{t('reports.series.editPage.orgsTitle')}</h2>
          <p className="mb-3 text-xs text-muted-foreground">{t('reports.series.editPage.orgsDescription')}</p>
          <SeriesDrilldown detail={orgState} onChanged={() => void refreshOrgs()} timezone={getBrowserTimezone()} editsTargets={false} />
        </section>
      )}
      <fieldset disabled={saving} className="min-w-0 space-y-6 empty:hidden">
      {series.type === 'security_compliance_posture' && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <PostureBackupRequiredField backupRequired={backupRequired} onBackupRequiredChange={setBackupRequired} />
        </div>
      )}
      {series.type === 'hardware_lifecycle' && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <HardwareLifecycleOptionsFields value={lifecycleOptions} onChange={setLifecycleOptions} />
        </div>
      )}
      </fieldset>
      <ReportBuilder
        mode="edit"
        onSavingChange={setSaving}
        submitBlocked={writeReason ?? false}
        series={detail}
        defaultValues={defaultValues}
        baseConfig={baseConfig}
        onCancel={() => void navigateTo('/reports')}
      />
    </div>
  );
}
