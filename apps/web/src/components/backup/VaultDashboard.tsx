import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, HardDrive, Plus, RefreshCw, Server, Usb, XCircle } from 'lucide-react';
import type { TFunction } from 'i18next';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import AccessDenied from '../shared/AccessDenied';
import { fetchWithAuth } from '../../stores/auth';
import { formatBytes, formatTime } from './backupDashboardHelpers';
import { LinkNotFound } from './LinkNotFound';
import { useFormInAddress } from './useFormInAddress';
import VaultConfigDialog from './VaultConfigDialog';
import { saidOnlyWhile, startedInOrg } from './orgOfAction';
import MaturityBadge from '../shared/MaturityBadge';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import { formatNumber } from '@/lib/i18n/format';
import { handleActionError, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import HashLink from '../shared/HashLink';
import { FilterBar } from '../shared/filter/FilterBar';
import { DeviceCell, ObjectList, type ListColumn, type ObjectAction } from '../shared/list';
import { ErrorState } from '../shared/states/ErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import {
  matchesVault, readVault, vaultFilterFields, vaultFilterSupports, vaultListHash, vaultQuickFilters, vaultStateLabels, vaultTypeLabels,
  type Vault, type VaultState, type VaultType,
} from './vaultRows';
import '../../lib/i18n';

const STATE_LOOK: Record<VaultState, { icon: typeof CheckCircle2; className: string }> = {
  syncing: { icon: RefreshCw, className: 'text-primary-ink bg-primary/10' },
  completed: { icon: CheckCircle2, className: 'text-success-ink bg-success/10' },
  failed: { icon: XCircle, className: 'text-destructive-ink bg-destructive/10' },
  never: { icon: Clock, className: 'text-muted-foreground bg-muted' },
  inactive: { icon: XCircle, className: 'text-muted-foreground bg-muted' },
};

const TYPE_LOOK: Record<VaultType, { icon: typeof HardDrive; className: string }> = {
  local: { icon: HardDrive, className: 'bg-primary/10 text-primary-ink' },
  // A vault saved with the SMB share type before it was refused; the device
  // does not use it.
  smb: { icon: Server, className: 'bg-warning/10 text-warning-ink' },
  usb: { icon: Usb, className: 'bg-muted text-muted-foreground' },
};

const COLUMN_IDS = ['device', 'path', 'type', 'status', 'lastSync', 'size'];

// ── Component ─────────────────────────────────────────────────────

export default function VaultDashboard() {
  const { t } = useTranslation(['backup', 'common']);
  const { can } = usePermissions();
  const canChange = can('organizations', 'write');
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [syncingIds, setSyncingIds] = useState<string[]>([]);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [deactivating, setDeactivating] = useState<Vault | null>(null);
  const { form, openForm, closeForm, notFound, dismissNotFound } = useFormInAddress('vault', {
    records: vaults, listed: !loading && !loadFailed && !denied, mayEdit: canChange,
  });

  // Only the answer to the newest read is shown.
  const newestRead = useRef(0);
  const fetchVaults = useCallback(async () => {
    const read = ++newestRead.current;
    try {
      const response = await fetchWithAuth('/backup/vault');
      if (response.ok) {
        const rows = asList(await response.json());
        if (read !== newestRead.current) return;
        setVaults(Array.isArray(rows) ? rows.map(readVault) : []);
        setDenied(false);
        setLoadFailed(false);
        return;
      }
      if (read !== newestRead.current) return;
      setDenied(response.status === 403);
      setLoadFailed(true);
    } catch (err) {
      console.error('[VaultDashboard] fetchVaults:', err);
      if (read === newestRead.current) setLoadFailed(true);
    } finally {
      if (read === newestRead.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchVaults();
  }, [fetchVaults]);

  const handleSync = useCallback(async (vaultId: string) => {
    const stays = startedInOrg();
    try {
      setSyncingIds((ids) => [...ids, vaultId]);
      await runAction(saidOnlyWhile(stays, {
        request: () => fetchWithAuth(`/backup/vault/${vaultId}/sync`, { method: 'POST' }),
        errorFallback: t('vaultDashboard.failedToSync'),
        successMessage: t('vaultDashboard.syncStarted'),
      }));
      if (!stays()) return;
      await fetchVaults();
    } catch (err) {
      if (stays()) handleActionError(err, t('vaultDashboard.failedToSync'));
    } finally {
      setSyncingIds((ids) => ids.filter((id) => id !== vaultId));
    }
  }, [fetchVaults, t]);

  const setVaultActive = useCallback(async (vaultId: string, isActive: boolean) => {
    const failed = isActive ? t('vaultDashboard.failedToActivate') : t('vaultDashboard.failedToDeactivate');
    const stays = startedInOrg();
    try {
      setSwitchingId(vaultId);
      const result = await runAction<{ deviceConfig?: { status?: string; error?: string } } | null>(saidOnlyWhile(stays, {
        request: () => fetchWithAuth(`/backup/vault/${vaultId}`, {
          method: 'PATCH',
          body: JSON.stringify({ isActive }),
        }),
        errorFallback: failed,
        // Not a plain success when the device did not get it: the warning below says so.
        successMessage: (body) => (body?.deviceConfig?.status === 'failed'
          ? ''
          : isActive ? t('vaultDashboard.activated') : t('vaultDashboard.deactivated')),
      }));
      if (!stays()) return;
      if (result?.deviceConfig?.status === 'failed') {
        showToast({
          type: 'warning',
          message: t('vaultDashboard.deviceConfigNotSent', { error: result.deviceConfig.error ?? '' }),
        });
      }
      await fetchVaults();
    } catch (err) {
      if (stays()) handleActionError(err, failed);
    } finally {
      setSwitchingId(null);
    }
  }, [fetchVaults, t]);

  const handleDialogClose = useCallback((saved?: boolean) => {
    closeForm();
    if (saved) void fetchVaults();
  }, [closeForm, fetchVaults]);

  const supports = useMemo(() => vaultFilterSupports(t('vaultDashboard.filterNotHere')), [t]);
  const filterFields = useMemo(() => vaultFilterFields(t), [t]);
  const quickFilters = useMemo(() => vaultQuickFilters(t), [t]);
  const columns = useMemo(() => vaultColumns(t), [t]);
  const actions = useMemo(() => {
    /** An action on the one vault of the row it was chosen on. */
    const onVault = (run: (vault: Vault) => void | Promise<void>): ObjectAction<Vault, unknown>['run'] => async (targets) => {
      const vault = targets.mode === 'ids' ? vaults.find(({ id }) => id === targets.ids[0]) : undefined;
      if (vault) await run(vault);
    };
    const whileNoneSwitches = () => (switchingId === null ? true as const : { reason: t('vaultDashboard.changeRunning') });
    // As the vault routes ask: a change belongs to the organization, a sync runs a command on the device.
    const list: ObjectAction<Vault, unknown>[] = [
      {
        id: 'sync', label: t('vaultDashboard.sync'), permission: 'devices:execute', surfaces: ['row'], primary: true,
        accessibleName: (vault) => t('vaultDashboard.syncOf', { device: vault.deviceLabel }),
        appliesTo: (vault) => {
          if (!vault.active) return { reason: t('vaultDashboard.inactiveNoSync') };
          return syncingIds.includes(vault.id) ? { reason: t('vaultDashboard.syncStarting') } : true;
        },
        run: onVault((vault) => handleSync(vault.id)),
      },
      {
        id: 'edit', label: t('vaultDashboard.edit'), permission: 'organizations:write', surfaces: ['row'],
        appliesTo: () => true,
        run: onVault(openForm),
      },
      {
        id: 'deactivate', label: t('vaultDashboard.deactivate'), permission: 'organizations:write', surfaces: ['row'], confirm: 'destructive',
        visibleFor: (vault) => vault.active, appliesTo: whileNoneSwitches,
        run: onVault((vault) => setDeactivating(vault)),
      },
      {
        id: 'activate', label: t('vaultDashboard.activate'), permission: 'organizations:write', surfaces: ['row'],
        visibleFor: (vault) => !vault.active, appliesTo: whileNoneSwitches,
        run: onVault((vault) => setVaultActive(vault.id, true)),
      },
    ];
    return list;
  }, [vaults, syncingIds, switchingId, handleSync, openForm, setVaultActive, t]);

  // A vault that has not synced has no size. With no size at all there is no total either.
  const knownSizes = vaults.flatMap((v) => (v.sizeBytes == null ? [] : [v.sizeBytes]));
  const totalSyncedSize = vaults.length > 0 && knownSizes.length === 0
    ? null
    : knownSizes.reduce((sum, size) => sum + size, 0);
  const vaultsWithErrors = vaults.filter((v) => v.state === 'failed').length;

  /** What stands behind the vault form. */
  const page = () => {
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

    const loadError = loadFailed && (
      <ErrorState title={t('vaultDashboard.failedToLoad')} onRetry={() => void fetchVaults()} testId="vaults-load-error" />
    );
    // Nothing is known of the vaults, so nothing is counted.
    if (loadError && vaults.length === 0) return loadError;

    return (
      <div className="space-y-6">
        <MaturityBadge feature="backup_local_vault" variant="banner" disclaimer={t('vaultDashboard.earlyAccess')} />
        {loadError}
        {notFound && (
          <LinkNotFound text={t('vaultDashboard.linkedVaultNotFound')} onClose={dismissNotFound} testId="vault-linked-not-found" />
        )}

        <div className="grid gap-4 sm:grid-cols-3">
          <CountTile label={t('vaultDashboard.totalVaults')} count={vaults.length} hash={vaultListHash()} />
          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <p className="text-xs font-medium text-muted-foreground">{t('vaultDashboard.totalSyncedSize')}</p>
            <p data-testid="vault-total-size" className="mt-1 text-2xl font-bold tabular-nums text-foreground">
              {totalSyncedSize === null ? <MissingValue reason="notReported" /> : formatBytes(totalSyncedSize)}
            </p>
          </div>
          <CountTile label={t('vaultDashboard.vaultsWithErrors')} count={vaultsWithErrors} hash={vaultListHash('failed')} alarming />
        </div>

        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground">{t('vaultDashboard.localVaults')}</h3>
          {canChange && (
            <button
              type="button"
              onClick={() => openForm(null)}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {t('vaultDashboard.addVault')}
            </button>
          )}
        </div>

        {vaults.length === 0 ? (
          <EmptyState
            icon={<HardDrive className="h-7 w-7" />}
            title={t('vaultDashboard.noVaultsConfigured')}
            description={t('vaultDashboard.addALocalVaultToEnableOnSite')}
          />
        ) : (
          <ObjectList<Vault, unknown>
            listId="backup-vaults"
            label={t('vaultDashboard.localVaults')}
            object={t('vaultDashboard.object')}
            columns={columns}
            defaultColumns={COLUMN_IDS}
            source={{ kind: 'static', rows: vaults, matches: matchesVault, supports }}
            getRowId={(vault) => vault.id}
            getRowLabel={(vault) => vault.deviceLabel}
            rowSelection={false}
            actions={actions}
            toolbar={(api) => (
              <FilterBar
                state={api}
                fields={filterFields}
                quickFilters={quickFilters}
                supports={supports}
                search={{ scope: t('vaultDashboard.searchByDeviceOrPath'), wait: false }}
                testId="vault-filter"
              />
            )}
            testId="vaults"
          />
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
          title={t('vaultDashboard.deactivateTitle', { device: deactivating?.deviceLabel ?? '' })}
          message={t('vaultDashboard.deactivateMessage', { path: deactivating?.vaultPath ?? '' })}
          confirmLabel={t('vaultDashboard.deactivateConfirm')}
          confirmTestId="vault-deactivate-confirm"
          dialogTestId="vault-deactivate-dialog"
        />
      </div>
    );
  };

  return (
    <>
      {page()}
      {/* Beside the page: whatever a read of the list ends with, the form keeps what was typed. */}
      {form && (
        <VaultConfigDialog vault={form.record} onClose={handleDialogClose} onOutcomeUnknown={() => void fetchVaults()} />
      )}
    </>
  );
}

/** A count of vaults that opens exactly those in the list below. A count of nothing has none to open. */
function CountTile({ label, count, hash, alarming = false }: { label: string; count: number; hash: string; alarming?: boolean }) {
  const content = (
    <>
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>{' '}
      <span className={cn('mt-1 block text-2xl font-bold tabular-nums', alarming && count > 0 ? 'text-destructive' : 'text-foreground')}>
        {formatNumber(count)}
      </span>
    </>
  );
  const box = 'block rounded-lg border bg-card p-4 shadow-xs';
  return count === 0
    ? <div className={box}>{content}</div>
    : <HashLink hash={hash} className={cn(box, 'transition hover:bg-muted/40')}>{content}</HashLink>;
}

function vaultColumns(t: TFunction<['backup', 'common']>): ListColumn<Vault>[] {
  const states = vaultStateLabels(t);
  const types = vaultTypeLabels(t);
  return [
    {
      id: 'device', label: t('vaultDashboard.device'), sortKey: 'device', locked: true, card: 'title',
      exportValue: (vault) => vault.deviceLabel || null,
      cell: (vault) => (vault.deviceId ? (
        <DeviceCell device={{ id: vault.deviceId, name: vault.deviceLabel, hostname: vault.deviceHostname }} showOrg={false} />
      ) : vault.deviceLabel),
    },
    {
      id: 'path', label: t('vaultDashboard.vaultPath'), sortKey: 'path',
      exportValue: (vault) => vault.vaultPath,
      cell: (vault) => (
        <div className="min-w-0 font-mono text-xs text-muted-foreground">
          <div className="break-all">{vault.vaultPath}</div>
          {vault.lastSyncError && (
            <div className="mt-1 flex items-start gap-1 chart-legend-xs text-destructive">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="line-clamp-2" title={vault.lastSyncError}>{vault.lastSyncError}</span>
            </div>
          )}
        </div>
      ),
    },
    {
      id: 'type', label: t('vaultDashboard.type'), sortKey: 'type',
      exportValue: (vault) => types[vault.type],
      cell: (vault) => {
        const { icon: Icon, className } = TYPE_LOOK[vault.type];
        return (
          <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', className)}>
            <Icon className="h-3 w-3" aria-hidden="true" />
            {types[vault.type]}
          </span>
        );
      },
    },
    {
      id: 'status', label: t('vaultDashboard.status'), sortKey: 'status',
      exportValue: (vault) => states[vault.state],
      cell: (vault) => {
        const { icon: Icon, className } = STATE_LOOK[vault.state];
        return (
          <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium', className)}>
            <Icon className={cn('h-3 w-3', vault.state === 'syncing' && 'animate-spin')} aria-hidden="true" />
            {states[vault.state]}
          </span>
        );
      },
    },
    {
      id: 'lastSync', label: t('vaultDashboard.lastSync'), sortKey: 'lastSync',
      exportValue: (vault) => (vault.lastSyncAt ? Date.parse(vault.lastSyncAt) || null : null),
      cell: (vault) => (vault.lastSyncAt ? formatTime(vault.lastSyncAt) : <MissingValue reason="none" />),
    },
    {
      id: 'size', label: t('vaultDashboard.size'), sortKey: 'size', align: 'right',
      exportValue: (vault) => vault.sizeBytes,
      cell: (vault) => (
        <span data-testid="vault-size">{vault.sizeBytes == null ? <MissingValue reason="notReported" /> : formatBytes(vault.sizeBytes)}</span>
      ),
    },
  ];
}
