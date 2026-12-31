import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { HardDrive, Loader2, Usb, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ActionError, runAction } from '@/lib/runAction';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { MissingValue } from '../shared/states/MissingValue';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { isUnknownOutcome } from '@/lib/unknownOutcome';
import { saidOnlyWhile, startedInOrg } from './orgOfAction';
import { useUnsavedForm } from '../settings/unsavedForms';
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
  /** The device as the vault list names it. */
  deviceLabel?: string;
  vaultPath: string;
  type: VaultType;
  retentionCount?: number | null;
  [key: string]: unknown;
};

type VaultConfigDialogProps = {
  vault: Vault | null;
  onClose: (saved?: boolean) => void;
  /** No answer said whether the vault was saved: the list can tell. The window stays open. */
  onOutcomeUnknown: () => void;
};

type SavedVault = { id: string; deviceConfig?: { status?: string; error?: string } };

/** An answer without the vault is not one of the API, so it does not say that the vault was saved. */
function requireVault(body: unknown): SavedVault {
  const id = (body as { id?: unknown } | null)?.id;
  if (typeof id !== 'string' || id === '') throw new Error('the answer names no vault');
  return body as SavedVault;
}

/** Not known whether it was saved. An answer that names its own failure is known, whatever its status. */
const isSaveUnknown = (status: number, code: string | undefined, body: unknown): boolean =>
  isUnknownOutcome(status, code, body)
  || (status >= 200 && status < 300 && (body as { success?: unknown } | null | undefined)?.success !== false);

const PLACEHOLDER: Record<SupportedVaultType, string> = {
  local: 'D:\\Backups\\Vault  /var/backups/breeze-vault',
  usb: 'E:\\BreezeVault',
};

// ── Component ─────────────────────────────────────────────────────

export default function VaultConfigDialog({ vault, onClose, onOutcomeUnknown }: VaultConfigDialogProps) {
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
  /** The form was left while it saved: nothing said in it is seen any more. */
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => { left.current = true; };
  }, []);
  const dirty = deviceId !== (vault?.deviceId ?? '')
    || vaultPath !== (vault?.vaultPath ?? '')
    || vaultType !== (vault?.type === 'usb' ? 'usb' : 'local')
    || retention !== String(vault?.retentionCount ?? 3);
  // For the ways out that do not go through the window: Back, a link, another tab, a reload.
  useUnsavedForm(dirty);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose: () => onClose() });
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    includeIds: deviceId ? [deviceId] : [],
    // A saved vault stays on its device, which the list has named already.
    enabled: !isEdit,
  });

  const handleSave = useCallback(async () => {
    setError(undefined);

    if (!isEdit && !deviceId.trim()) {
      setError(t('vaultConfigDialog.chooseDevice'));
      return;
    }
    if (!isEdit && !deviceOptions.canSubmit) {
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
    const stays = startedInOrg();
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

      const result = await runAction<SavedVault>(saidOnlyWhile(stays, {
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(body) }),
        errorFallback: t('vaultConfigDialog.failedToSave'),
        // Not a plain success when the device did not get it: the warning below says so.
        parseSuccess: requireVault,
        suppressErrorToast: isSaveUnknown,
        successMessage: (answer) => (answer.deviceConfig?.status === 'failed'
          ? ''
          : isEdit ? t('vaultConfigDialog.saved') : t('vaultConfigDialog.added')),
      }));
      if (!stays()) return;

      // The row is saved either way; tell the operator when the device did not
      // receive the configuration.
      if (result.deviceConfig?.status === 'failed') {
        showToast({
          type: 'warning',
          message: t('vaultConfigDialog.deviceConfigNotSent', { error: result.deviceConfig.error ?? '' }),
        });
      }

      onClose(true);
    } catch (err) {
      if (!stays()) return;
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (err instanceof ActionError && isSaveUnknown(err.status, err.code, err.body)) {
        if (left.current) {
          showToast({ type: 'warning', message: t('vaultConfigDialog.unknownAfterLeaving') });
          return;
        }
        setError(isEdit ? t('vaultConfigDialog.saveUnknown') : t('vaultConfigDialog.addUnknown'));
        onOutcomeUnknown();
        return;
      }
      // Also in the window: the toast goes, and what was typed is still to be corrected.
      setError(err instanceof ActionError ? err.message : t('vaultConfigDialog.failedToSave'));
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('vaultConfigDialog.failedToSave') });
    } finally {
      setSaving(false);
    }
  }, [deviceId, deviceOptions.canSubmit, isEdit, onClose, onOutcomeUnknown, retention, t, vault?.id, vaultPath, vaultType]);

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
                {vault.deviceLabel || vault.deviceId || <MissingValue reason="notReported" />}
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
