import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  HardDrive,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Usb,
  XCircle,
} from 'lucide-react';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import AccessDenied from '../shared/AccessDenied';
import { fetchWithAuth } from '../../stores/auth';
import { formatBytes, formatTime } from './backupDashboardHelpers';
import VaultConfigDialog from './VaultConfigDialog';
import MaturityBadge from '../shared/MaturityBadge';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import '../../lib/i18n';
import { DeviceCell } from '../shared/list';

// ── Types ──────────────────────────────────────────────────────────

type VaultType = 'local' | 'smb' | 'usb';
type VaultStatus = 'syncing' | 'completed' | 'failed' | 'never';

type Vault = {
  id: string;
  deviceId: string;
  deviceName?: string | null;
  deviceHostname?: string | null;
  vaultPath: string;
  type: VaultType;
  status: VaultStatus;
  lastSyncAt?: string | null;
  sizeBytes?: number | null;
  retentionCount?: number | null;
  active?: boolean;
  lastSyncError?: string | null;
};

const statusConfig = {
  syncing: { icon: RefreshCw, className: 'text-primary-ink bg-primary/10', labelKey: 'vaultDashboard.state.syncing' },
  completed: { icon: CheckCircle2, className: 'text-success-ink bg-success/10', labelKey: 'vaultDashboard.state.completed' },
  failed: { icon: XCircle, className: 'text-destructive-ink bg-destructive/10', labelKey: 'vaultDashboard.state.failed' },
  never: { icon: Clock, className: 'text-muted-foreground bg-muted', labelKey: 'vaultDashboard.state.never' },
} as const satisfies Record<VaultStatus, { icon: typeof CheckCircle2; className: string; labelKey: string }>;

const typeConfig = {
  local: { icon: HardDrive, labelKey: 'deviceVaultStatus.types.local', className: 'bg-primary/10 text-primary-ink' },
  // A vault saved with the SMB share type before it was refused; the device
  // does not use it.
  smb: { icon: Server, labelKey: 'vaultDashboard.smbUnsupported', className: 'bg-warning/10 text-warning-ink' },
  usb: { icon: Usb, labelKey: 'deviceVaultStatus.types.usb', className: 'bg-muted text-muted-foreground' },
} as const satisfies Record<VaultType, { icon: typeof HardDrive; className: string; labelKey: string }>;

// ── Component ─────────────────────────────────────────────────────

export default function VaultDashboard() {
  const { t } = useTranslation('backup');
  const { can } = usePermissions();
  // As the vault routes ask: a change belongs to the organization, a sync runs a command on the device.
  const canChange = can('organizations', 'write');
  const canSync = can('devices', 'execute');
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<string>();
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deactivating, setDeactivating] = useState<Vault | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingVault, setEditingVault] = useState<Vault | null>(null);

  const fetchVaults = useCallback(async () => {
    try {
      setError(undefined);
      const response = await fetchWithAuth('/backup/vault');
      setDenied(response.status === 403);
      if (!response.ok) throw new Error('Failed to fetch vaults');
      const payload = await response.json();
      const data = asList(payload);
      setVaults(
        Array.isArray(data)
          ? data.map((item) => {
              const raw = item as Record<string, unknown>;
              const rawStatus = `${raw.lastSyncStatus ?? ''}`.toLowerCase();
              const status: VaultStatus =
                rawStatus === 'pending' || rawStatus === 'running'
                  ? 'syncing'
                  : rawStatus === 'completed'
                    ? 'completed'
                    : rawStatus === 'failed'
                      ? 'failed'
                      : 'never';

              return {
                id: String(raw.id ?? ''),
                deviceId: String(raw.deviceId ?? ''),
                deviceName: typeof raw.deviceName === 'string' ? raw.deviceName : null,
                deviceHostname: typeof raw.deviceHostname === 'string' ? raw.deviceHostname : null,
                vaultPath: String(raw.vaultPath ?? ''),
                type: (raw.vaultType === 'smb' || raw.vaultType === 'usb' ? raw.vaultType : 'local') as VaultType,
                status,
                lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
                sizeBytes: typeof raw.syncSizeBytes === 'number'
                  ? raw.syncSizeBytes
                  : typeof raw.sizeBytes === 'number'
                    ? raw.sizeBytes
                    : null,
                retentionCount: typeof raw.retentionCount === 'number' ? raw.retentionCount : null,
                active: typeof raw.isActive === 'boolean' ? raw.isActive : true,
                lastSyncError: typeof raw.lastSyncError === 'string' ? raw.lastSyncError : null,
              } satisfies Vault;
            })
          : []
      );
    } catch (err) {
      console.error('[VaultDashboard] fetchVaults:', err);
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchVaults();
  }, [fetchVaults]);

  const handleSync = useCallback(async (vaultId: string) => {
    try {
      setSyncingId(vaultId);
      await runAction({
        request: () => fetchWithAuth(`/backup/vault/${vaultId}/sync`, { method: 'POST' }),
        errorFallback: t('vaultDashboard.failedToSync'),
        successMessage: t('vaultDashboard.syncStarted'),
      });
      await fetchVaults();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('vaultDashboard.failedToSync') });
    } finally {
      setSyncingId(null);
    }
  }, [fetchVaults, t]);

  const setVaultActive = useCallback(async (vaultId: string, isActive: boolean) => {
    const failed = isActive ? t('vaultDashboard.failedToActivate') : t('vaultDashboard.failedToDeactivate');
    try {
      setSwitchingId(vaultId);
      const result = await runAction<{ deviceConfig?: { status?: string; error?: string } } | null>({
        request: () => fetchWithAuth(`/backup/vault/${vaultId}`, {
          method: 'PATCH',
          body: JSON.stringify({ isActive }),
        }),
        errorFallback: failed,
        // Not a plain success when the device did not get it: the warning below says so.
        successMessage: (body) => (body?.deviceConfig?.status === 'failed'
          ? ''
          : isActive ? t('vaultDashboard.activated') : t('vaultDashboard.deactivated')),
      });
      if (result?.deviceConfig?.status === 'failed') {
        showToast({
          type: 'warning',
          message: t('vaultDashboard.deviceConfigNotSent', { error: result.deviceConfig.error ?? '' }),
        });
      }
      await fetchVaults();
    } catch (err) {
      handleActionError(err, failed);
    } finally {
      setSwitchingId(null);
    }
  }, [fetchVaults, t]);

  const handleEdit = useCallback((vault: Vault) => {
    setEditingVault(vault);
    setDialogOpen(true);
  }, []);

  const handleAdd = useCallback(() => {
    setEditingVault(null);
    setDialogOpen(true);
  }, []);

  const handleDialogClose = useCallback((saved?: boolean) => {
    setDialogOpen(false);
    setEditingVault(null);
    if (saved) fetchVaults();
  }, [fetchVaults]);

  // Summary stats
  const totalVaults = vaults.length;
  // A vault that has not synced has no size. With no size at all there is no total either.
  const knownSizes = vaults.flatMap((v) => (v.sizeBytes == null ? [] : [v.sizeBytes]));
  const totalSyncedSize = vaults.length > 0 && knownSizes.length === 0
    ? null
    : knownSizes.reduce((sum, size) => sum + size, 0);
  const vaultsWithErrors = vaults.filter((v) => v.status === 'failed').length;

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('vaultDashboard.loadingVaults')}</p>
        </div>
      </div>
    );
  }

  if (denied) return <AccessDenied testId="vault-access-denied" />;

  if (error && vaults.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchVaults}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('vaultDashboard.tryAgain')} </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <MaturityBadge feature="backup_local_vault" variant="banner" disclaimer={t('vaultDashboard.earlyAccess')} />
      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-xs font-medium text-muted-foreground">{t('vaultDashboard.totalVaults')}</p>
          <p className="mt-1 text-2xl font-bold text-foreground">{totalVaults}</p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-xs font-medium text-muted-foreground">{t('vaultDashboard.totalSyncedSize')}</p>
          <p data-testid="vault-total-size" className="mt-1 text-2xl font-bold text-foreground">{formatBytes(totalSyncedSize, '--')}</p>
        </div>
        <div className="rounded-lg border bg-card p-4 shadow-xs">
          <p className="text-xs font-medium text-muted-foreground">{t('vaultDashboard.vaultsWithErrors')}</p>
          <p className={cn('mt-1 text-2xl font-bold', vaultsWithErrors > 0 ? 'text-destructive' : 'text-foreground')}>
            {vaultsWithErrors}
          </p>
        </div>
      </div>

      {/* Action Bar */}
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-foreground">{t('vaultDashboard.localVaults')}</h3>
        {canChange && (
          <button
            type="button"
            onClick={handleAdd}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-3.5 w-3.5" />
            {t('vaultDashboard.addVault')} </button>
        )}
      </div>

      {/* Vault Table */}
      {vaults.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed py-16 text-center">
          <HardDrive className="h-12 w-12 text-muted-foreground/40" />
          <h3 className="mt-4 text-base font-semibold text-foreground">{t('vaultDashboard.noVaultsConfigured')}</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('vaultDashboard.addALocalVaultToEnableOnSite')} </p>
        </div>
      ) : (
        <div className="rounded-lg border bg-card shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="px-4 py-3 font-medium">{t('vaultDashboard.device')}</th>
                  <th className="px-4 py-3 font-medium">{t('vaultDashboard.vaultPath')}</th>
                  <th className="px-4 py-3 font-medium">{t('vaultDashboard.type')}</th>
                  <th className="px-4 py-3 font-medium">{t('vaultDashboard.status')}</th>
                  <th className="px-4 py-3 font-medium">{t('vaultDashboard.lastSync')}</th>
                  <th className="px-4 py-3 font-medium">{t('vaultDashboard.size')}</th>
                  {(canChange || canSync) && <th className="px-4 py-3 font-medium">{t('vaultDashboard.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {vaults.map((vault) => {
                  const sCfg = statusConfig[vault.status] ?? statusConfig.never;
                  const StatusIcon = sCfg.icon;
                  const tCfg = typeConfig[vault.type] ?? typeConfig.local;
                  const TypeIcon = tCfg.icon;
                  return (
                    <tr key={vault.id} className="border-b last:border-0">
                      <td className="px-4 py-3 font-medium text-foreground">
                        {vault.deviceId ? (
                          <DeviceCell device={{ id: vault.deviceId, name: vault.deviceName ?? vault.deviceId.slice(0, 8), hostname: vault.deviceHostname }} showOrg={false} />
                        ) : (vault.deviceName ?? '')}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        <div>
                          <div>{vault.vaultPath}</div>
                          {vault.lastSyncError ? (
                            <div className="mt-1 flex items-start gap-1 chart-legend-xs text-destructive">
                              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                              <span className="line-clamp-2">{vault.lastSyncError}</span>
                            </div>
                          ) : null}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', tCfg.className)}>
                          <TypeIcon className="h-3 w-3" />
                          {t(/* i18n-dynamic */ tCfg.labelKey)}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        {vault.active === false ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            <XCircle className="h-3 w-3" />
                            {t('vaultDashboard.inactive')}
                          </span>
                        ) : (
                          <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', sCfg.className)}>
                            <StatusIcon className={cn('h-3 w-3', vault.status === 'syncing' && 'animate-spin')} />
                            {t(/* i18n-dynamic */ sCfg.labelKey)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {formatTime(vault.lastSyncAt)}
                      </td>
                      <td data-testid="vault-size" className="px-4 py-3 text-muted-foreground">
                        {formatBytes(vault.sizeBytes, '--')}
                      </td>
                      {(canChange || canSync) && (
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1">
                            {canSync && (
                              <button
                                type="button"
                                onClick={() => handleSync(vault.id)}
                                disabled={syncingId === vault.id || vault.active === false}
                                className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                              >
                                {syncingId === vault.id ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <RefreshCw className="h-3 w-3" />
                                )}
                                {t('vaultDashboard.sync')} </button>
                            )}
                            {canChange && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleEdit(vault)}
                                  className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                                >
                                  {t('vaultDashboard.edit')} </button>
                                {vault.active === false ? (
                                  <button
                                    type="button"
                                    onClick={() => void setVaultActive(vault.id, true)}
                                    disabled={switchingId !== null}
                                    className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                                  >
                                    {t('vaultDashboard.activate')} </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setDeactivating(vault)}
                                    disabled={switchingId !== null}
                                    className="rounded-md border px-2 py-1 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                                  >
                                    {t('vaultDashboard.deactivate')} </button>
                                )}
                              </>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={deactivating !== null}
        onClose={() => setDeactivating(null)}
        onConfirm={() => {
          const vault = deactivating;
          setDeactivating(null);
          if (vault) void setVaultActive(vault.id, false);
        }}
        variant="warning"
        title={t('vaultDashboard.deactivateTitle', { device: deactivating?.deviceName ?? deactivating?.deviceId.slice(0, 8) ?? '' })}
        message={t('vaultDashboard.deactivateMessage', { path: deactivating?.vaultPath ?? '' })}
        confirmLabel={t('vaultDashboard.deactivateConfirm')}
        confirmTestId="vault-deactivate-confirm"
        dialogTestId="vault-deactivate-dialog"
      />

      {/* Vault Config Dialog */}
      {dialogOpen && (
        <VaultConfigDialog
          vault={editingVault}
          onClose={handleDialogClose}
        />
      )}
    </div>
  );
}
