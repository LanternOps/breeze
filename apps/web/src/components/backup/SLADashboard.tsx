import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import {
  AlertTriangle,
  Clock,
  Plus,
  ShieldCheck,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { seedRouterHistoryState } from '@/lib/replaceUrl';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import HashLink from '../shared/HashLink';
import { activeBreachesHash } from './slaEventFilter';
import { LinkNotFound } from './LinkNotFound';
import { useFormInAddress } from './useFormInAddress';
import SLAConfigDialog from './SLAConfigDialog';
import SlaConfigList from './SlaConfigList';
import SlaEventList from './SlaEventList';
import type { SLAConfig } from './slaTypes';
import AccessDenied from '../shared/AccessDenied';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { loadErrorFromStatus, type LoadError } from '../shared/states/loadError';
import { usePermissions } from '@/lib/permissions';
import { handleActionError, runAction } from '../../lib/runAction';
import MaturityBadge from '../shared/MaturityBadge';
import { formatPercent } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type SLADashboardData = {
  // null when the caller's site ceiling is empty — no visible device means no
  // compliance or RPO/RTO figure to report. Rendered as "Not measured" below.
  compliancePercent?: number | null;
  // Active configs that target at least one device/group, and those that
  // target nothing (never measured, never compliant). #12335
  activeConfigs?: number;
  measuredConfigs?: number;
  unscopedConfigs?: number;
  activeBreaches?: number;
  avgRpoMinutes?: number | null;
  avgRtoMinutes?: number | null;
};

/** The parts of the tab, each read on its own. A part that failed is unknown, not empty. The list of events reads its own pages. */
type Part = 'figures' | 'configs';
const NONE_FAILED: Record<Part, LoadError | null> = { figures: null, configs: null };
const FAILED: LoadError = { kind: 'error', retryable: true };

// ── Component ─────────────────────────────────────────────────────

export default function SLADashboard() {
  const { t } = useTranslation('backup');
  const [dashboard, setDashboard] = useState<SLADashboardData>({});
  const [configs, setConfigs] = useState<SLAConfig[]>([]);
  const eventsRef = useRef<HTMLDivElement>(null);
  const eventsHeadingRef = useRef<HTMLHeadingElement>(null);
  const openActiveBreaches = (event: MouseEvent) => {
    // Another tab gets the address of the link.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.location.hash = activeBreachesHash(window.location.hash);
    seedRouterHistoryState();
    // The list is below the configurations, often out of sight.
    eventsHeadingRef.current?.focus({ preventScroll: true });
    if (eventsRef.current) scrollWithinNearest(eventsRef.current, { block: 'start' });
  };
  // A change reads the page of events on screen again.
  const [eventsToken, setEventsToken] = useState(0);
  const reloadEvents = useCallback(() => setEventsToken((token) => token + 1), []);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(NONE_FAILED);
  // False when the server refuses this user's changes whatever the role allows
  // (a user limited to sites). Absent on an older API: the role alone decides.
  const [writable, setWritable] = useState(true);
  const canWrite = usePermissions().can('organizations', 'write') && writable;
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const { form, openForm, closeForm, notFound, dismissNotFound } = useFormInAddress('sla', {
    records: configs, listed: !loading && !failed.configs, mayEdit: canWrite,
  });

  const fetchData = useCallback(async () => {
    const read = async (url: string, apply: (payload: unknown) => void): Promise<LoadError | null> => {
      try {
        const response = await fetchWithAuth(url);
        if (!response.ok) {
          return loadErrorFromStatus(response.status, await response.json().catch(() => null)) ?? FAILED;
        }
        apply(await response.json());
        return null;
      } catch (err) {
        console.error('[SLADashboard] read failed:', url, err);
        return FAILED;
      }
    };
    const [figures, configList] = await Promise.all([
      read('/backup/sla/dashboard', (payload) => {
        const body = payload as { data?: SLADashboardData } | null;
        setDashboard(body?.data ?? (body as SLADashboardData | null) ?? {});
      }),
      read('/backup/sla/configs', (payload) => {
        const data = asList<SLAConfig>(payload);
        setConfigs(Array.isArray(data) ? data : []);
        setWritable((payload as { canWrite?: boolean } | null)?.canWrite !== false);
      }),
    ]);
    setFailed({ figures, configs: configList });
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleToggleActive = useCallback(async (config: SLAConfig) => {
    try {
      setTogglingId(config.id);
      await runAction({
        request: () => fetchWithAuth(`/backup/sla/configs/${config.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ isActive: !config.isActive }),
        }),
        errorFallback: t('sLADashboard.updateFailed'),
        successMessage: config.isActive
          ? t('sLADashboard.switchedOff', { name: config.name })
          : t('sLADashboard.switchedOn', { name: config.name }),
      });
      reloadEvents();
      await fetchData();
    } catch (err) {
      handleActionError(err, t('sLADashboard.updateFailed'));
    } finally {
      setTogglingId(null);
    }
  }, [fetchData, reloadEvents, t]);

  const handleDialogClose = useCallback((saved?: boolean) => {
    closeForm();
    if (!saved) return;
    reloadEvents();
    fetchData();
  }, [closeForm, fetchData, reloadEvents]);

  const configsHeadingRef = useRef<HTMLHeadingElement>(null);
  const [removals, setRemovals] = useState(0);
  // After the question gave the focus back to the row, which is about to go.
  useEffect(() => { if (removals > 0) configsHeadingRef.current?.focus(); }, [removals]);
  const handleRemoved = useCallback((removed: boolean) => {
    if (removed) setRemovals((count) => count + 1);
    reloadEvents();
    fetchData();
  }, [fetchData, reloadEvents]);

  // null means "nothing measured": render that, never a 100% / 0 min figure (#12095).
  const compliance = !failed.figures && typeof dashboard.compliancePercent === 'number' ? dashboard.compliancePercent : null;
  const activeBreaches = dashboard.activeBreaches ?? 0;
  const noFigure = failed.figures ? '--' : t('sLADashboard.notMeasured');
  const avgRpo = !failed.figures && typeof dashboard.avgRpoMinutes === 'number' ? dashboard.avgRpoMinutes : null;
  const avgRto = !failed.figures && typeof dashboard.avgRtoMinutes === 'number' ? dashboard.avgRtoMinutes : null;
  const unscopedConfigs = failed.figures ? 0 : dashboard.unscopedConfigs ?? 0;
  // Explain WHY nothing is measured, only when that is certain. A site-restricted
  // caller gets activeConfigs 0 from the API while configs exist, so the "no SLA
  // configured" prompt also requires an empty config list.
  const notMeasuredPrompt = failed.figures || failed.configs || compliance !== null
    ? null
    : (dashboard.activeConfigs ?? 0) === 0 && configs.length === 0
      ? t('sLADashboard.noSlaConfiguredPrompt')
      : unscopedConfigs > 0 && (dashboard.measuredConfigs ?? 0) === 0
        ? t('sLADashboard.noTargetedConfigsPrompt')
        : null;

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('sLADashboard.loadingSlaData')}</p>
        </div>
      </div>
    );
  }

  // The events ask for the same grant.
  if (failed.figures?.kind === 'forbidden' && failed.configs?.kind === 'forbidden') {
    return <AccessDenied testId="sla-access-denied" />;
  }

  return (
    <div className="space-y-6">
      <MaturityBadge feature="backup_sla" variant="banner" disclaimer={t('sLADashboard.earlyAccess')} />
      {failed.figures && (
        <LoadErrorState error={failed.figures} testId="sla-figures-error" title={t('sLADashboard.figuresFailed')} onRetry={fetchData} />
      )}

      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-success" />
            <p className="text-xs font-medium text-muted-foreground">{t('sLADashboard.compliance')}</p>
          </div>
          {compliance === null ? (
            <p data-testid="sla-compliance-value" className="mt-1 text-2xl font-bold text-muted-foreground">
              {noFigure}
            </p>
          ) : (
            <p data-testid="sla-compliance-value" className={cn(
              'mt-1 text-2xl font-bold',
              compliance >= 95 ? 'text-success-ink' : compliance >= 80 ? 'text-warning-ink' : 'text-destructive'
            )}>
              {formatPercent(compliance / 100, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}
            </p>
          )}
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-destructive" />
            <p className="text-xs font-medium text-muted-foreground">{t('sLADashboard.activeBreaches')}</p>
          </div>
          <p
            data-testid="sla-active-breaches-value"
            className={cn('mt-1 text-2xl font-bold', failed.figures ? 'text-muted-foreground' : activeBreaches > 0 ? 'text-destructive' : 'text-foreground')}
          >
            {failed.figures ? '--' : activeBreaches > 0 ? (
              <HashLink
                hash={activeBreachesHash('#sla')}
                aria-label={t('sLADashboard.openActiveBreaches', { count: activeBreaches })}
                onClick={openActiveBreaches}
                className="underline decoration-border underline-offset-4 hover:decoration-current"
              >
                {activeBreaches}
              </HashLink>
            ) : activeBreaches}
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-primary" />
            <p className="text-xs font-medium text-muted-foreground">{t('sLADashboard.avgRpo')}</p>
          </div>
          <p data-testid="sla-avg-rpo-value" className={cn('mt-1 text-2xl font-bold', avgRpo === null ? 'text-muted-foreground' : 'text-foreground')}>
            {avgRpo === null ? noFigure : `${avgRpo} ${t('sLADashboard.min')}`}
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-primary" />
            <p className="text-xs font-medium text-muted-foreground">{t('sLADashboard.avgRto')}</p>
          </div>
          <p data-testid="sla-avg-rto-value" className={cn('mt-1 text-2xl font-bold', avgRto === null ? 'text-muted-foreground' : 'text-foreground')}>
            {avgRto === null ? noFigure : `${avgRto} ${t('sLADashboard.min')}`}
          </p>
        </div>
      </div>

      {notMeasuredPrompt && (
        <p data-testid="sla-not-measured-prompt" className="text-sm text-muted-foreground">{notMeasuredPrompt}</p>
      )}
      {unscopedConfigs > 0 && (
        <div
          role="alert"
          data-testid="sla-unscoped-warning"
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('sLADashboard.unscopedConfigsWarning', { count: unscopedConfigs })}</span>
        </div>
      )}

      {/* SLA Configs */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex items-center justify-between">
          <h3 ref={configsHeadingRef} tabIndex={-1} className="font-semibold focus:outline-hidden">{t('sLADashboard.slaConfigurations')}</h3>
          {canWrite && !failed.configs && <button
            type="button"
            onClick={() => openForm(null)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" /> {t('sLADashboard.addSlaConfig')} </button>}
        </div>

        {notFound && (
          <div className="mt-4">
            <LinkNotFound text={t('sLADashboard.linkedConfigNotFound')} onClose={dismissNotFound} testId="sla-linked-config-not-found" />
          </div>
        )}
        {failed.configs ? (
          <div className="mt-4">
            <LoadErrorState error={failed.configs} testId="sla-configs-error" title={t('sLADashboard.configsFailed')} onRetry={fetchData} />
          </div>
        ) : configs.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">{t('sLADashboard.noSlaConfigurationsDefined')}</p>
        ) : (
          <div className="mt-4">
            <SlaConfigList configs={configs} canWrite={canWrite} togglingId={togglingId} onToggle={handleToggleActive} onEdit={openForm} onRemoved={handleRemoved} />
          </div>
        )}
      </div>

      {/* Breach Events */}
      <div ref={eventsRef} className="rounded-lg border bg-card p-5 shadow-xs">
        <h3 ref={eventsHeadingRef} tabIndex={-1} className="font-semibold focus:outline-hidden">{t('sLADashboard.breachEvents')}</h3>
        <div className="mt-4">
          <SlaEventList refreshToken={eventsToken} />
        </div>
      </div>

      {/* SLA Config Dialog */}
      {form && (
        <SLAConfigDialog
          config={form.record}
          onClose={handleDialogClose}
        />
      )}
    </div>
  );
}
