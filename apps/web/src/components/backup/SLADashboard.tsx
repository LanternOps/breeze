import { useCallback, useEffect, useState } from 'react';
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
import MaturityBadge from '../shared/MaturityBadge';
import { formatPercent } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import '../../lib/i18n';
import { DeviceCell } from '../shared/list';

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

// ── Component ─────────────────────────────────────────────────────

export default function SLADashboard() {
  const { t } = useTranslation('backup');
  const eventTypeBadge = {
    rpo: { label: t('sLADashboard.rpoBreach'), className: 'bg-destructive/10 text-destructive' },
    rto: { label: t('sLADashboard.rtoBreach'), className: 'bg-warning/10 text-warning' },
    missed: { label: t('sLADashboard.missedBackup'), className: 'bg-muted text-muted-foreground' },
  };
  const [dashboard, setDashboard] = useState<SLADashboardData>({});
  const [configs, setConfigs] = useState<SLAConfig[]>([]);
  const [events, setEvents] = useState<SLAEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingConfig, setEditingConfig] = useState<SLAConfig | null>(null);

  const fetchData = useCallback(async () => {
    try {
      setError(undefined);
      const [dashRes, cfgRes, evtRes] = await Promise.all([
        fetchWithAuth('/backup/sla/dashboard'),
        fetchWithAuth('/backup/sla/configs'),
        fetchWithAuth('/backup/sla/events'),
      ]);

      if (dashRes.ok) {
        const payload = await dashRes.json();
        setDashboard(payload?.data ?? payload ?? {});
      }

      if (cfgRes.ok) {
        const payload = await cfgRes.json();
        const data = asList(payload);
        setConfigs(Array.isArray(data) ? data : []);
      }

      if (evtRes.ok) {
        const payload = await evtRes.json();
        const data = asList(payload);
        setEvents(Array.isArray(data) ? data : []);
      }

      const firstFail = [dashRes, cfgRes, evtRes].find((r) => !r.ok);
      if (firstFail) setError(`Some data failed to load (${firstFail.status})`);
    } catch (err) {
      console.error('[SLADashboard] fetchData:', err);
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleToggleActive = useCallback(async (config: SLAConfig) => {
    try {
      const response = await fetchWithAuth(`/backup/sla/configs/${config.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !config.isActive }),
      });
      if (!response.ok) throw new Error('Failed to toggle SLA config');
      await fetchData();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update config');
    }
  }, [fetchData]);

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
    if (saved) fetchData();
  }, [fetchData]);

  // null means "nothing measured": render that, never a 100% / 0 min figure (#12095).
  const compliance = typeof dashboard.compliancePercent === 'number' ? dashboard.compliancePercent : null;
  const activeBreaches = dashboard.activeBreaches ?? 0;
  const avgRpo = typeof dashboard.avgRpoMinutes === 'number' ? dashboard.avgRpoMinutes : null;
  const avgRto = typeof dashboard.avgRtoMinutes === 'number' ? dashboard.avgRtoMinutes : null;
  const unscopedConfigs = dashboard.unscopedConfigs ?? 0;
  // Explain WHY nothing is measured, only when that is certain. A site-restricted
  // caller gets activeConfigs 0 from the API while configs exist, so the "no SLA
  // configured" prompt also requires an empty config list.
  const notMeasuredPrompt = compliance !== null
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

  return (
    <div className="space-y-6">
      <MaturityBadge feature="backup_sla" variant="banner" disclaimer={"Backup SLA monitoring is in early access. RPO/RTO compliance tracking and breach alerts are functional but thresholds and detection timing may need tuning."} />
      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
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
              {t('sLADashboard.notMeasured')}
            </p>
          ) : (
            <p data-testid="sla-compliance-value" className={cn(
              'mt-1 text-2xl font-bold',
              compliance >= 95 ? 'text-success' : compliance >= 80 ? 'text-warning' : 'text-destructive'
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
          <p className={cn('mt-1 text-2xl font-bold', activeBreaches > 0 ? 'text-destructive' : 'text-foreground')}>
            {activeBreaches}
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-primary" />
            <p className="text-xs font-medium text-muted-foreground">{t('sLADashboard.avgRpo')}</p>
          </div>
          <p data-testid="sla-avg-rpo-value" className={cn('mt-1 text-2xl font-bold', avgRpo === null ? 'text-muted-foreground' : 'text-foreground')}>
            {avgRpo === null ? t('sLADashboard.notMeasured') : `${avgRpo} ${t('sLADashboard.min')}`}
          </p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-primary" />
            <p className="text-xs font-medium text-muted-foreground">{t('sLADashboard.avgRto')}</p>
          </div>
          <p data-testid="sla-avg-rto-value" className={cn('mt-1 text-2xl font-bold', avgRto === null ? 'text-muted-foreground' : 'text-foreground')}>
            {avgRto === null ? t('sLADashboard.notMeasured') : `${avgRto} ${t('sLADashboard.min')}`}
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
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-warning"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('sLADashboard.unscopedConfigsWarning', { count: unscopedConfigs })}</span>
        </div>
      )}

      {/* SLA Configs */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">{t('sLADashboard.slaConfigurations')}</h3>
          <button
            type="button"
            onClick={handleAdd}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" /> {t('sLADashboard.addSlaConfig')} </button>
        </div>

        {configs.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">{t('sLADashboard.noSlaConfigurationsDefined')}</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.name')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.rpoTarget')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.rtoTarget')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.devices')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('sLADashboard.active')}</th>
                  <th className="pb-2 font-medium">{t('sLADashboard.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {configs.map((cfg) => (
                  <tr key={cfg.id} className="border-b last:border-0">
                    <td className="py-2.5 pr-4 font-medium text-foreground">{cfg.name}</td>
                    <td className="py-2.5 pr-4 text-muted-foreground">{cfg.rpoTargetMinutes} {t('sLADashboard.min')}</td>
                    <td className="py-2.5 pr-4 text-muted-foreground">{cfg.rtoTargetMinutes} {t('sLADashboard.min')}</td>
                    <td className="py-2.5 pr-4 text-muted-foreground">
                      {(cfg.targetDevices?.length ?? 0) + (cfg.targetGroups?.length ?? 0) === 0
                        ? <span className="text-warning">{t('sLADashboard.noTargets')}</span>
                        : (cfg.targetDevices?.length ?? 0) > 0
                          ? cfg.targetDevices!.length
                          : `${cfg.targetGroups!.length} ${t('sLAConfigDialog.deviceGroups')}`}
                    </td>
                    <td className="py-2.5 pr-4">
                      <button
                        type="button"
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
                      </button>
                    </td>
                    <td className="py-2.5">
                      <button
                        type="button"
                        onClick={() => handleEdit(cfg)}
                        className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                      >
                        {t('sLADashboard.edit')} </button>
                    </td>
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
        {events.length === 0 ? (
          <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <CheckCircle2 className="h-4 w-4 text-success" />
            {t('sLADashboard.noBreachEventsRecorded')} </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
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
