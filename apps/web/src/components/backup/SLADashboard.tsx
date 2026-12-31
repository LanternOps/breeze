import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  Plus,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '../../stores/auth';
import { formatTime } from './backupDashboardHelpers';
import SLAConfigDialog from './SLAConfigDialog';
import { NAMED_TARGETS, useSlaTargetNames } from './useSlaTargetNames';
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
import type { ListPageSize } from '@breeze/shared';
import { DeviceCell, ListPager } from '../shared/list';
import { parsePagedAnswer, shownPage, usePagedRead, type PagedAnswer } from '../shared/list/usePagedRead';
import { useKnownTotal } from '../shared/list/useKnownTotal';
import { LoadingState } from '../shared/states/LoadingState';

// ── Types ──────────────────────────────────────────────────────────

type SLAConfig = {
  id: string;
  name: string;
  // Field names mirror the API row (backup_sla_configs).
  rpoTargetMinutes: number;
  rtoTargetMinutes: number;
  seedOverdueGraceDays?: number;
  targetDevices?: string[] | null;
  targetGroups?: string[] | null;
  isActive: boolean;
  alertOnBreach?: boolean;
  createdAt?: string;
};

type SLAEvent = {
  id: string;
  deviceId: string;
  deviceName?: string | null;
  deviceHostname?: string | null;
  eventType: 'rpo' | 'rpo_breach' | 'rto' | 'rto_breach' | 'missed' | 'missed_backup';
  notificationHeld?: boolean;
  detectedAt: string;
  resolvedAt?: string | null;
  slaConfigId?: string;
};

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

const eventTypes = {
  rpo_breach: 'rpo',
  rto_breach: 'rto',
  missed_backup: 'missed',
  rpo: 'rpo',
  rto: 'rto',
  missed: 'missed',
} as const;

/** The parts of the tab, each read on its own. A part that failed is unknown, not empty. The events are read page by page. */
type Part = 'figures' | 'configs';
const NONE_FAILED: Record<Part, LoadError | null> = { figures: null, configs: null };
const FAILED: LoadError = { kind: 'error', retryable: true };
const EVENT_PAGE_SIZES: readonly ListPageSize[] = [25, 50, 100];

// ── Component ─────────────────────────────────────────────────────

export default function SLADashboard() {
  const { t } = useTranslation('backup');
  const eventTypeBadge = {
    rpo: { label: t('sLADashboard.rpoBreach'), className: 'bg-destructive/10 text-destructive-ink' },
    rto: { label: t('sLADashboard.rtoBreach'), className: 'bg-warning/10 text-warning-ink' },
    missed: { label: t('sLADashboard.missedBackup'), className: 'bg-muted text-muted-foreground' },
  };
  const [dashboard, setDashboard] = useState<SLADashboardData>({});
  const [configs, setConfigs] = useState<SLAConfig[]>([]);
  const [eventView, setEventView] = useState<{ page: number; size: ListPageSize }>({ page: 1, size: 25 });
  const eventRead = usePagedRead<PagedAnswer<SLAEvent>>(
    `/backup/sla/events?limit=${eventView.size}&offset=${(eventView.page - 1) * eventView.size}`,
    { scope: 'sla-events', parse: parsePagedAnswer },
  );
  const { reload: reloadEvents } = eventRead;
  const events = eventRead.answer?.data ?? [];
  // The pager stays while a page is read and after that failed.
  const eventTotal = useKnownTotal('sla-events', eventRead.answer?.pagination.total ?? null);
  // The page lost its rows since it was counted: that is no empty list, also while the page before it is read.
  const eventsGone = eventRead.answer !== null && events.length === 0
    && eventRead.answer.pagination.total > 0 && (eventView.page > 1 || eventRead.loading);
  const noneLeft = !eventRead.loading && eventRead.answer?.pagination.total === 0;
  useEffect(() => {
    // The pager, which goes to the last page by itself, is not there for an empty list.
    if (noneLeft) setEventView((view) => (view.page === 1 ? view : { ...view, page: 1 }));
  }, [noneLeft]);
  // The tab opens once every part has its first answer; later reads of the events change their part only.
  const eventsSettled = useRef(false);
  if (!eventRead.loading) eventsSettled.current = true;
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(NONE_FAILED);
  // False when the server refuses this user's changes whatever the role allows
  // (a user limited to sites). Absent on an older API: the role alone decides.
  const [writable, setWritable] = useState(true);
  const canWrite = usePermissions().can('organizations', 'write') && writable;
  const names = useSlaTargetNames(configs);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingConfig, setEditingConfig] = useState<SLAConfig | null>(null);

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
      await runAction({
        request: () => fetchWithAuth(`/backup/sla/configs/${config.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ isActive: !config.isActive }),
        }),
        errorFallback: t('sLADashboard.updateFailed'),
      });
      reloadEvents();
      await fetchData();
    } catch (err) {
      handleActionError(err, t('sLADashboard.updateFailed'));
    }
  }, [fetchData, reloadEvents, t]);

  const handleAdd = useCallback(() => {
    setEditingConfig(null);
    setDialogOpen(true);
  }, []);

  const handleEdit = useCallback((config: SLAConfig) => {
    setEditingConfig(config);
    setDialogOpen(true);
  }, []);

  const handleDialogClose = useCallback((saved?: boolean) => {
    setDialogOpen(false);
    setEditingConfig(null);
    if (!saved) return;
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

  /** Both halves of a scope: a config can cover devices and groups at once. */
  const targetTexts = ({ targetDevices, targetGroups }: SLAConfig): string[] => {
    /** The first names, "and N more" for the rest; null when none is known. */
    const named = (ids: string[], known: ReadonlyMap<string, string>): string | null => {
      const shown = ids.slice(0, NAMED_TARGETS).flatMap((id) => known.get(id) ?? []);
      if (shown.length === 0) return null;
      const rest = ids.length - shown.length;
      return rest > 0 ? t('sLADashboard.namesAndMore', { names: shown.join(', '), count: rest }) : shown.join(', ');
    };
    const [devices, groups] = [targetDevices ?? [], targetGroups ?? []];
    const deviceNames = named(devices, names.devices);
    const groupNames = named(groups, names.groups);
    return [
      ...(devices.length > 0 ? [deviceNames ? t('sLADashboard.devicesNamed', { names: deviceNames }) : t('sLADashboard.targetDevices', { count: devices.length })] : []),
      ...(groups.length > 0 ? [groupNames ? t('sLADashboard.groupsNamed', { names: groupNames }) : t('sLADashboard.targetGroups', { count: groups.length })] : []),
    ];
  };

  if (loading || !eventsSettled.current) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('sLADashboard.loadingSlaData')}</p>
        </div>
      </div>
    );
  }

  if ([failed.figures, failed.configs, eventRead.error].every((error) => error?.kind === 'forbidden')) {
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
            {failed.figures ? '--' : activeBreaches}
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
          <h3 className="font-semibold">{t('sLADashboard.slaConfigurations')}</h3>
          {canWrite && !failed.configs && <button
            type="button"
            onClick={handleAdd}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" /> {t('sLADashboard.addSlaConfig')} </button>}
        </div>

        {failed.configs ? (
          <div className="mt-4">
            <LoadErrorState error={failed.configs} testId="sla-configs-error" title={t('sLADashboard.configsFailed')} onRetry={fetchData} />
          </div>
        ) : configs.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">{t('sLADashboard.noSlaConfigurationsDefined')}</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.name')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.rpoTarget')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.rtoTarget')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLAConfigDialog.targetScope')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.active')}</th>
                  {canWrite && <th className="pb-2 font-medium">{t('sLADashboard.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {configs.map((cfg) => (
                  <tr key={cfg.id} className="border-b last:border-0">
                    <td className="py-2.5 pr-4 font-medium text-foreground">{cfg.name}</td>
                    <td className="py-2.5 pr-4 text-muted-foreground">{cfg.rpoTargetMinutes} {t('sLADashboard.min')}</td>
                    <td className="py-2.5 pr-4 text-muted-foreground">{cfg.rtoTargetMinutes} {t('sLADashboard.min')}</td>
                    <td className="py-2.5 pr-4 text-muted-foreground" data-testid="sla-config-targets">
                      {targetTexts(cfg).length > 0
                        ? targetTexts(cfg).map((text) => <p key={text} className="break-words">{text}</p>)
                        : <span className="text-warning-ink">{t('sLADashboard.noTargets')}</span>}
                    </td>
                    <td className="py-2.5 pr-4" data-testid="sla-config-active">
                      {!canWrite ? (
                        <span>{cfg.isActive ? t('common:states.active') : t('common:states.inactive')}</span>
                      ) : <button
                        type="button"
                        role="switch"
                        aria-checked={cfg.isActive}
                        aria-label={`${t('sLADashboard.active')}: ${cfg.name}`}
                        onClick={() => handleToggleActive(cfg)}
                        className={cn(
                          'relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors',
                          cfg.isActive ? 'bg-success' : 'bg-muted'
                        )}
                      >
                        <span
                          className={cn(
                            'pointer-events-none inline-block h-4 w-4 rounded-full bg-white shadow-xs transition-transform',
                            cfg.isActive ? 'translate-x-4' : 'translate-x-0'
                          )}
                        />
                      </button>}
                    </td>
                    {canWrite && <td className="py-2.5">
                      <button
                        type="button"
                        onClick={() => handleEdit(cfg)}
                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                      >
                        {t('sLADashboard.edit')} </button>
                    </td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Breach Events */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <h3 className="font-semibold">{t('sLADashboard.breachEvents')}</h3>
        {eventRead.error ? (
          <div className="mt-4">
            <LoadErrorState
              error={eventRead.error}
              testId="sla-events-error"
              title={eventTotal === null ? t('sLADashboard.eventsFailed') : t('sLADashboard.eventsPageFailed')}
              onRetry={reloadEvents}
            />
          </div>
        ) : eventRead.answer === null || eventsGone ? (
          <LoadingState layout="rows" testId="sla-events-loading" />
        ) : events.length === 0 ? (
          <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 text-success" />
            {t('sLADashboard.noBreachEventsRecorded')} </div>
        ) : (
          <div className="mt-4 overflow-x-auto" aria-busy={eventRead.loading}>
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.device')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.eventType')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.detected')}</th>
                  <th className="pb-2 font-medium">{t('sLADashboard.resolved')}</th>
                </tr>
              </thead>
              <tbody>
                {events.map((evt) => {
                  // Only an RPO breach during the first backup can have its notification held.
                  const type = eventTypes[evt.eventType];
                  const seeding = type === 'rpo' && evt.notificationHeld && !evt.resolvedAt;
                  const badge = eventTypeBadge[type] ?? eventTypeBadge.missed;
                  return (
                    <tr key={evt.id} className="border-b last:border-0">
                      <td className="py-2.5 pr-4 font-medium text-foreground">
                        {evt.deviceId ? (
                          <DeviceCell device={{ id: evt.deviceId, name: evt.deviceName ?? evt.deviceId.slice(0, 8), hostname: evt.deviceHostname }} showOrg={false} />
                        ) : (evt.deviceName ?? '--')}
                      </td>
                      <td className="py-2.5 pr-4">
                        <span
                          data-testid={seeding ? 'sla-seeding' : `sla-event-${evt.eventType}`}
                          className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', badge.className)}
                        >
                          {seeding ? t('sLADashboard.seeding') : badge.label}
                        </span>
                        {seeding && (
                          <p data-testid="sla-notification-held" className="mt-1 text-xs text-muted-foreground">
                            {t('sLADashboard.held')}
                          </p>
                        )}
                      </td>
                      <td className="py-2.5 pr-4 text-muted-foreground">{formatTime(evt.detectedAt)}</td>
                      <td className="py-2.5 text-muted-foreground">
                        {evt.resolvedAt ? (
                          <span className="inline-flex items-center gap-1">
                            <CheckCircle2 className="h-3 w-3 text-success" />
                            {formatTime(evt.resolvedAt)}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-destructive">
                            <XCircle className="h-3 w-3" /> {t('sLADashboard.active')} </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {eventTotal !== null && eventTotal > 0 && (
          <div className="mt-4">
            <ListPager
              testId="sla-events-pager"
              page={shownPage(eventView.page, eventView.size, eventTotal, eventRead.loading)}
              pageSize={eventView.size}
              total={eventTotal}
              pageRowCount={events.length}
              pageSizes={EVENT_PAGE_SIZES}
              busy={eventRead.loading}
              onPageChange={(page) => setEventView((view) => ({ ...view, page }))}
              onPageSizeChange={(size) => setEventView({ page: 1, size })}
            />
          </div>
        )}
      </div>

      {/* SLA Config Dialog */}
      {dialogOpen && (
        <SLAConfigDialog
          config={editingConfig}
          onClose={handleDialogClose}
        />
      )}
    </div>
  );
}
