import { useCallback, useId, useState } from 'react';
import { HardDrive, Loader2, Usb, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ActionError, runAction } from '@/lib/runAction';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

// 'smb' can still be read back from a vault saved before SMB share vaults
// were refused; it is no longer offered or saved.
type VaultType = 'local' | 'smb' | 'usb';
type SupportedVaultType = Exclude<VaultType, 'smb'>;

type Vault = {
  id: string;
  deviceId: string;
  vaultPath: string;
  type: VaultType;
  retentionCount?: number | null;
  [key: string]: unknown;
};

type VaultConfigDialogProps = {
  vault: Vault | null;
  onClose: (saved?: boolean) => void;
};

const PLACEHOLDER: Record<SupportedVaultType, string> = {
  local: 'D:\\Backups\\Vault  /var/backups/breeze-vault',
  usb: 'E:\\BreezeVault',
};

// ── Component ─────────────────────────────────────────────────────

export default function VaultConfigDialog({ vault, onClose }: VaultConfigDialogProps) {
  const { t } = useTranslation(['backup', 'common']);
  const isEdit = !!vault;

  const [deviceId, setDeviceId] = useState(vault?.deviceId ?? '');
  const [vaultPath, setVaultPath] = useState(vault?.vaultPath ?? '');
  const savedOnShare = vault?.type === 'smb';
  const [vaultType, setVaultType] = useState<SupportedVaultType>(
    vault?.type === 'usb' ? 'usb' : 'local',
  );
  // As typed: an emptied field stays empty until a number is in it.
  const [retention, setRetention] = useState(String(vault?.retentionCount ?? 3));
  const [deviceSearch, setDeviceSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const titleId = useId();
  const dirty = deviceId !== (vault?.deviceId ?? '')
    || vaultPath !== (vault?.vaultPath ?? '')
    || vaultType !== (vault?.type === 'usb' ? 'usb' : 'local')
    || retention !== String(vault?.retentionCount ?? 3);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose: () => onClose() });
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    includeIds: deviceId ? [deviceId] : [],
  });

  // Edit mode shows the vault's own device; options[] is just the org's device
  // page (alphabetical), so index 0 is not it.
  const selectedDevice = deviceOptions.options.find((o) => o.id === deviceId);

  const handleSave = useCallback(async () => {
    setError(undefined);

    if (!deviceId.trim()) {
      setError(t('vaultConfigDialog.chooseDevice'));
      return;
    }
    if (!deviceOptions.canSubmit) {
      setError(t('vaultConfigDialog.deviceNotReady'));
      return;
    }
    if (!vaultPath.trim()) {
      setError(t('vaultConfigDialog.enterPath'));
      return;
    }
    const retentionCount = Number(retention);
    if (!Number.isInteger(retentionCount) || retentionCount < 1 || retentionCount > 100) {
      setError(t('vaultConfigDialog.retentionRange'));
      return;
    }

    setSaving(true);
    try {
      // The API schema keys are `vaultType` / `vaultPath` / `retentionCount`
      // (unknown keys are silently stripped, which is how `type` was ignored).
      // PATCH never moves a vault to another device, so deviceId is create-only.
      const body = {
        ...(isEdit ? {} : { deviceId }),
        vaultPath,
        vaultType,
        retentionCount,
      };

      const url = isEdit ? `/backup/vault/${vault.id}` : '/backup/vault';
      const method = isEdit ? 'PATCH' : 'POST';

      const result = await runAction<{ deviceConfig?: { status?: string; error?: string } } | null>({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(body) }),
        errorFallback: t('vaultConfigDialog.failedToSave'),
        // Not a plain success when the device did not get it: the warning below says so.
        successMessage: (answer) => (answer?.deviceConfig?.status === 'failed'
          ? ''
          : isEdit ? t('vaultConfigDialog.saved') : t('vaultConfigDialog.added')),
      });

      // The row is saved either way; tell the operator when the device did not
      // receive the configuration.
      if (result?.deviceConfig?.status === 'failed') {
        showToast({
          type: 'warning',
          message: t('vaultConfigDialog.deviceConfigNotSent', { error: result.deviceConfig.error ?? '' }),
        });
      }

      onClose(true);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      // Also in the window: the toast goes, and what was typed is still to be corrected.
      setError(err instanceof ActionError ? err.message : t('vaultConfigDialog.failedToSave'));
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('vaultConfigDialog.failedToSave') });
    } finally {
      setSaving(false);
    }
  }, [deviceId, deviceOptions.canSubmit, isEdit, onClose, retention, t, vault?.id, vaultPath, vaultType]);

  const typeOptions = [
    { value: 'local' as const, icon: HardDrive, label: t('deviceVaultStatus.types.local'), description: t('vaultConfigDialog.localDescription') },
    { value: 'usb' as const, icon: Usb, label: t('deviceVaultStatus.types.usb'), description: t('vaultConfigDialog.usbDescription') },
  ];

  return (
    <>
      <Dialog
        open
        onClose={requestClose}
        title={isEdit ? t('vaultConfigDialog.editTitle') : t('vaultDashboard.addVault')}
        labelledBy={titleId}
        maxWidth="lg"
        className="flex max-h-[90vh] flex-col overflow-y-auto p-6"
      >
        <div className="flex items-center justify-between">
          <h3 id={titleId} className="text-lg font-semibold text-foreground">
            {isEdit ? t('vaultConfigDialog.editTitle') : t('vaultDashboard.addVault')}
          </h3>
          <button type="button" onClick={requestClose} aria-label={t('common:actions.close')} className="rounded-md p-1 hover:bg-muted">
            <X className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          </button>
        </div>

        {error && (
          <div role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
            {error}
          </div>
        )}

        {savedOnShare && (
          <div className="mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">
            {t('vaultConfigDialog.smbUnsupported')}
          </div>
        )}

        <fieldset disabled={saving} className="mt-4 min-w-0 space-y-4">
          {/* Device Picker */}
          <div>
            <label htmlFor="vault-device" className="text-xs font-medium text-muted-foreground">
              {t('vaultConfigDialog.device')} </label>
            {isEdit ? (
              <div className="mt-1 rounded-md border bg-muted/20 px-3 py-2 text-sm">
                {deviceOptions.state === 'loading'
                  ? t('vaultConfigDialog.loadingDevices')
                  : deviceOptions.state === 'error' || !deviceOptions.canSubmit
                    ? (deviceOptions.error?.message ?? t('vaultConfigDialog.deviceNotFound'))
                    : (selectedDevice?.displayName?.trim() || selectedDevice?.hostname || deviceId)}
                {deviceOptions.state === 'error' && (
                  <button type="button" onClick={deviceOptions.retry} className="ml-2 font-medium text-primary-ink underline underline-offset-4">
                    {t('common:actions.retry')}
                  </button>
                )}
              </div>
            ) : (
              <DeviceOptionPicker
                className="mt-1"
                result={deviceOptions}
                selectedIds={deviceId ? [deviceId] : []}
                onSelectedIdsChange={(ids) => setDeviceId(ids[0] ?? '')}
                search={deviceSearch}
                onSearchChange={setDeviceSearch}
                selectionMode="single"
              />
            )}
          </div>

          {/* Vault Path */}
          <div>
            <label htmlFor="vault-path" className="text-xs font-medium text-muted-foreground">
              {t('vaultConfigDialog.vaultPath')} </label>
            <input
              id="vault-path"
              value={vaultPath}
              onChange={(e) => setVaultPath(e.target.value)}
              placeholder={PLACEHOLDER[vaultType]}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 font-mono text-sm"
            />
          </div>

          {/* Vault Type */}
          <div>
            <span id={`${titleId}-type`} className="text-xs font-medium text-muted-foreground">{t('vaultConfigDialog.vaultType')}</span>
            <div role="radiogroup" aria-labelledby={`${titleId}-type`} className="mt-2 grid gap-2 sm:grid-cols-2">
              {typeOptions.map((opt) => {
                const Icon = opt.icon;
                return (
                  <label
                    key={opt.value}
                    className={cn(
                      'flex cursor-pointer items-center gap-2 rounded-md border p-3 text-sm transition focus-within:ring-2 focus-within:ring-ring',
                      vaultType === opt.value
                        ? 'border-primary/40 bg-primary/10'
                        : 'border-muted hover:border-muted-foreground/30'
                    )}
                  >
                    <input
                      type="radio"
                      name="vaultType"
                      value={opt.value}
                      checked={vaultType === opt.value}
                      onChange={() => setVaultType(opt.value)}
                      className="sr-only"
                    />
                    <Icon className={cn('h-4 w-4', vaultType === opt.value ? 'text-primary' : 'text-muted-foreground')} />
                    <div>
                      <span className="font-medium text-foreground">{opt.label}</span>
                      <p className="text-[10px] text-muted-foreground">{opt.description}</p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Retention Count */}
          <div>
            <label htmlFor="vault-retention" className="text-xs font-medium text-muted-foreground">
              {t('vaultConfigDialog.retentionCount')} </label>
            <input
              id="vault-retention"
              type="number"
              min={1}
              max={100}
              value={retention}
              onChange={(e) => setRetention(e.target.value)}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
            <p className="mt-1 chart-legend-xs text-muted-foreground">
              {t('vaultConfigDialog.numberOfSnapshotsToKeepInTheVault')} </p>
          </div>
        </fieldset>

        {/* Footer */}
        <div className="mt-6 flex items-center justify-end gap-2 border-t pt-4">
          <button
            type="button"
            onClick={requestClose}
            className="rounded-md border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted"
          >
            {t('vaultConfigDialog.cancel')} </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {isEdit ? t('vaultConfigDialog.update') : t('vaultConfigDialog.create')}
          </button>
        </div>
      </Dialog>
      {discardDialog}
    </>
  );
}
