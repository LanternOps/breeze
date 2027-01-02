import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Loader2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { useTranslation } from 'react-i18next';
import { asList } from '@/lib/asList';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import { ErrorState } from '../shared/states/ErrorState';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type SLAConfig = {
  id: string;
  name: string;
  // Field names mirror the API row (backup_sla_configs) and slaConfigCreateSchema.
  rpoTargetMinutes: number;
  rtoTargetMinutes: number;
  seedOverdueGraceDays?: number;
  isActive: boolean;
  alertOnBreach?: boolean;
  targetDevices?: string[] | null;
  targetGroups?: string[] | null;
  [key: string]: unknown;
};

type DeviceGroup = { id: string; name: string };

type SLAConfigDialogProps = {
  config: SLAConfig | null;
  onClose: (saved?: boolean) => void;
};

/** A whole number of minutes, 1 or more; null while the field is empty or holds something else. */
function readMinutes(input: string): number | null {
  const minutes = Number(input);
  return input.trim() !== '' && Number.isInteger(minutes) && minutes >= 1 ? minutes : null;
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

/** One half of the scope, under its name and the number of what is chosen in it. */
function ScopePart({ label, chosen, onClear, children }: {
  label: string;
  chosen: string;
  /** Unchooses all, also what the list no longer offers; absent while nothing is chosen. */
  onClear?: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('common');
  const id = useId();
  const part = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={part} role="group" aria-labelledby={id} tabIndex={-1} className="mt-2 focus:outline-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs">
        <span id={id} className="font-medium text-foreground">{label}</span>
        <span className="flex flex-wrap items-baseline gap-x-3 text-muted-foreground">
          {chosen}
          {onClear && (
            <button
              type="button"
              aria-label={`${t('list.selection.clear')}: ${label}`}
              onClick={() => {
                onClear();
                // The button goes with the last choice: the keyboard stays at this part.
                part.current?.focus();
              }}
              className="font-medium text-primary hover:underline"
            >
              {t('list.selection.clear')}
            </button>
          )}
        </span>
      </div>
      {children}
    </div>
  );
}

// ── Component ─────────────────────────────────────────────────────

export default function SLAConfigDialog({ config, onClose }: SLAConfigDialogProps) {
  const { t } = useTranslation(['backup', 'common']);
  const isEdit = !!config;

  const [name, setName] = useState(config?.name ?? '');
  const [rpoInput, setRpoInput] = useState(String(config?.rpoTargetMinutes ?? 60));
  const [rtoInput, setRtoInput] = useState(String(config?.rtoTargetMinutes ?? 120));
  const rpoMinutes = readMinutes(rpoInput);
  const rtoMinutes = readMinutes(rtoInput);
  const [graceInput, setGraceInput] = useState(String(config?.seedOverdueGraceDays ?? 30));
  const seedOverdueGraceDays = Number(graceInput);
  const graceValid = Number.isInteger(seedOverdueGraceDays) && seedOverdueGraceDays >= 1 && seedOverdueGraceDays <= 365;
  const [alertOnBreach, setAlertOnBreach] = useState(config?.alertOnBreach ?? true);
  const [active, setActive] = useState(config?.isActive ?? true);
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>(
    config?.targetDevices ?? []
  );
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>(
    config?.targetGroups ?? []
  );
  const [deviceSearch, setDeviceSearch] = useState('');
  const [groups, setGroups] = useState<DeviceGroup[]>([]);
  const [groupsState, setGroupsState] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    includeIds: selectedDeviceIds,
  });
  const devicesChanged = !sameIds(selectedDeviceIds, config?.targetDevices ?? []);
  const groupsChanged = !sameIds(selectedGroupIds, config?.targetGroups ?? []);
  // Devices that stay as they are need no list: they are not sent. Nor does a selection that was cleared.
  const devicesReady = !devicesChanged || selectedDeviceIds.length === 0 || deviceOptions.canSubmit;

  const fetchGroups = useCallback(async () => {
    setGroupsState('loading');
    try {
      const response = await fetchWithAuth('/device-groups');
      if (!response.ok) throw new Error(`device groups: ${response.status}`);
      const data = asList<DeviceGroup>(await response.json());
      setGroups(Array.isArray(data) ? data : []);
      setGroupsState('loaded');
    } catch (err) {
      console.error('[SLAConfigDialog] fetchGroups:', err);
      setGroupsState('failed');
    }
  }, []);

  useEffect(() => {
    void fetchGroups();
  }, [fetchGroups]);

  const handleSave = useCallback(async () => {
    if (!graceValid || rpoMinutes === null || rtoMinutes === null) return;
    setError(undefined);
    if (!name.trim()) {
      setError(t('sLAConfigDialog.nameRequired'));
      return;
    }
    const scopeEmpty = selectedDeviceIds.length + selectedGroupIds.length === 0;
    // A legacy row saved before the scope rule can still be renamed or retuned
    // while its scope stays empty; its targets are then left out of the PATCH.
    const legacyEmptyScope = isEdit
      && (config?.targetDevices?.length ?? 0) + (config?.targetGroups?.length ?? 0) === 0;
    if (scopeEmpty && !legacyEmptyScope) {
      // The API refuses an empty scope (#12335); catch it before the round trip.
      setError(t('sLAConfigDialog.scopeRequired'));
      return;
    }
    if (!devicesReady) {
      setError(t('sLAConfigDialog.devicesNotReady'));
      return;
    }

    setSaving(true);
    try {
      const body = {
        name,
        rpoTargetMinutes: rpoMinutes,
        rtoTargetMinutes: rtoMinutes,
        seedOverdueGraceDays,
        alertOnBreach,
        isActive: active,
        // A half that is left out stays as it is.
        ...(!isEdit || devicesChanged ? { targetDevices: selectedDeviceIds } : {}),
        ...(!isEdit || groupsChanged ? { targetGroups: selectedGroupIds } : {}),
      };

      const url = isEdit ? `/backup/sla/configs/${config.id}` : '/backup/sla/configs';
      const method = isEdit ? 'PATCH' : 'POST';

      await runAction({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(body) }),
        errorFallback: t('sLAConfigDialog.saveFailed'),
        successMessage: t('common:states.saved'),
      });

      onClose(true);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      setError(err instanceof Error ? err.message : t('sLAConfigDialog.saveFailed'));
    } finally {
      setSaving(false);
    }
  }, [t, active, alertOnBreach, config?.id, config?.targetDevices, config?.targetGroups, devicesChanged, devicesReady, graceValid, groupsChanged, isEdit, name, onClose, rpoMinutes, rtoMinutes, seedOverdueGraceDays, selectedDeviceIds, selectedGroupIds]);

  const toggleGroup = (id: string) => {
    setSelectedGroupIds((prev) =>
      prev.includes(id) ? prev.filter((g) => g !== id) : [...prev, id]
    );
  };

  const dirty = name !== (config?.name ?? '')
    || rpoInput !== String(config?.rpoTargetMinutes ?? 60)
    || rtoInput !== String(config?.rtoTargetMinutes ?? 120)
    || graceInput !== String(config?.seedOverdueGraceDays ?? 30)
    || alertOnBreach !== (config?.alertOnBreach ?? true)
    || active !== (config?.isActive ?? true)
    || devicesChanged
    || groupsChanged;
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose: () => onClose() });
  const title = isEdit ? t('sLAConfigDialog.editTitle') : t('sLAConfigDialog.addTitle');

  return (
    <>
      <Dialog open onClose={requestClose} title={title} maxWidth="lg" className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-foreground">{title}</h2>
          <button type="button" onClick={requestClose} aria-label={t('common:actions.close')} className="rounded-md p-1 hover:bg-muted">
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        {error && (
          <div role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
            {error}
          </div>
        )}

        <div className="mt-4 space-y-4">
          {/* Name */}
          <div>
            <label htmlFor="sla-name" className="text-xs font-medium text-muted-foreground">{t('sLAConfigDialog.name')}</label>
            <input
              id="sla-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('sLAConfigDialog.eGCriticalServersSla')}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
          </div>

          {/* RPO / RTO */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="sla-rpo" className="text-xs font-medium text-muted-foreground">{t('sLAConfigDialog.rpoTargetMinutes')}</label>
              <input
                id="sla-rpo"
                type="number"
                min={1}
                step={1}
                required
                aria-invalid={rpoMinutes === null}
                aria-describedby={rpoMinutes === null ? 'sla-rpo-error' : undefined}
                value={rpoInput}
                onChange={(e) => setRpoInput(e.target.value)}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
              />
              {rpoMinutes === null && (
                <p id="sla-rpo-error" role="alert" className="mt-1 text-xs text-destructive">{t('sLAConfigDialog.minutesError')}</p>
              )}
            </div>
            <div>
              <label htmlFor="sla-rto" className="text-xs font-medium text-muted-foreground">{t('sLAConfigDialog.rtoTargetMinutes')}</label>
              <input
                id="sla-rto"
                type="number"
                min={1}
                step={1}
                required
                aria-invalid={rtoMinutes === null}
                aria-describedby={rtoMinutes === null ? 'sla-rto-error' : undefined}
                value={rtoInput}
                onChange={(e) => setRtoInput(e.target.value)}
                className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
              />
              {rtoMinutes === null && (
                <p id="sla-rto-error" role="alert" className="mt-1 text-xs text-destructive">{t('sLAConfigDialog.minutesError')}</p>
              )}
            </div>
          </div>

          <div>
            <label htmlFor="sla-seed-grace" className="text-xs font-medium text-muted-foreground">
              {t('sLAConfigDialog.seedGrace')}
            </label>
            <input
              id="sla-seed-grace"
              data-testid="sla-seed-grace"
              aria-describedby={graceValid ? 'sla-seed-grace-help' : 'sla-seed-grace-help sla-seed-grace-error'}
              aria-invalid={!graceValid}
              type="number"
              min={1}
              max={365}
              step={1}
              required
              value={graceInput}
              onChange={(e) => setGraceInput(e.target.value)}
              className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
            <p id="sla-seed-grace-help" data-testid="sla-seed-grace-help" className="mt-1 text-xs text-muted-foreground">
              {t('sLAConfigDialog.seedGraceHelp')}
            </p>
            {!graceValid && (
              <p id="sla-seed-grace-error" data-testid="sla-seed-grace-error" role="alert" className="mt-1 text-xs text-destructive">
                {t('sLAConfigDialog.seedGraceError')}
              </p>
            )}
          </div>

          {/* Target Scope */}
          <div>
            <p className="text-xs font-medium text-muted-foreground">{t('sLAConfigDialog.targetScope')}</p>
            <ScopePart
              label={t('sLAConfigDialog.devices')}
              chosen={t('common:filters.targets.selectedDevices', { count: selectedDeviceIds.length })}
              onClear={selectedDeviceIds.length > 0 ? () => setSelectedDeviceIds([]) : undefined}
            >
              <div className="mt-1 rounded-md border bg-muted/10 p-2">
                <DeviceOptionPicker
                  result={deviceOptions}
                  selectedIds={selectedDeviceIds}
                  onSelectedIdsChange={setSelectedDeviceIds}
                  search={deviceSearch}
                  onSearchChange={setDeviceSearch}
                  showSelectAll
                />
              </div>
            </ScopePart>
            <ScopePart
              label={t('sLAConfigDialog.deviceGroups')}
              chosen={t('common:filters.targets.selectedGroups', { count: selectedGroupIds.length })}
              onClear={selectedGroupIds.length > 0 ? () => setSelectedGroupIds([]) : undefined}
            >
              <div className="mt-1 max-h-32 overflow-y-auto rounded-md border bg-muted/10 p-2">
                {groupsState === 'failed' ? (
                  <ErrorState
                    testId="sla-groups-error"
                    title={t('sLAConfigDialog.deviceGroupsFailed')}
                    onRetry={() => void fetchGroups()}
                  />
                ) : groupsState === 'loading' ? (
                  <p className="text-xs text-muted-foreground">{t('sLAConfigDialog.deviceGroupsLoading')}</p>
                ) : groups.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('sLAConfigDialog.noDeviceGroupsAvailable')}</p>
                ) : (
                  groups.map((g) => (
                    <label key={g.id} className="flex items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted/20">
                      <input
                        type="checkbox"
                        checked={selectedGroupIds.includes(g.id)}
                        onChange={() => toggleGroup(g.id)}
                        className="h-3.5 w-3.5"
                      />
                      <span className="min-w-0 break-words text-foreground">{g.name}</span>
                    </label>
                  ))
                )}
              </div>
            </ScopePart>
          </div>

          {/* Toggles */}
          <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
            <div>
              <p className="text-sm font-medium">{t('sLAConfigDialog.alertOnBreach')}</p>
              <p className="text-xs text-muted-foreground">{t('sLAConfigDialog.sendAlertWhenSlaIsBreached')}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={alertOnBreach}
              aria-label={t('sLAConfigDialog.alertOnBreach')}
              onClick={() => setAlertOnBreach(!alertOnBreach)}
              className={cn(
                'relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors',
                alertOnBreach ? 'bg-primary' : 'bg-muted'
              )}
            >
              <span className={cn('pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform', alertOnBreach ? 'translate-x-5' : 'translate-x-0')} />
            </button>
          </div>

          <div className="flex items-center justify-between rounded-md border bg-background px-4 py-3">
            <div>
              <p className="text-sm font-medium">{t('sLAConfigDialog.active')}</p>
              <p className="text-xs text-muted-foreground">{t('sLAConfigDialog.enableSlaMonitoring')}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={active}
              aria-label={t('sLAConfigDialog.active')}
              onClick={() => setActive(!active)}
              className={cn(
                'relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors',
                active ? 'bg-primary' : 'bg-muted'
              )}
            >
              <span className={cn('pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-xs transition-transform', active ? 'translate-x-5' : 'translate-x-0')} />
            </button>
          </div>
        </div>

        {/* Footer */}
        <form
          data-testid="sla-config-form"
          className="mt-6 flex items-center justify-end gap-2 border-t pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!saving) void handleSave();
          }}
        >
          <button
            type="button"
            onClick={requestClose}
            className="rounded-md border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-muted"
          >
            {t('sLAConfigDialog.cancel')} </button>
          <button
            type="submit"
            disabled={saving || !graceValid || rpoMinutes === null || rtoMinutes === null || !devicesReady}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {isEdit ? t('sLAConfigDialog.update') : t('common:actions.create')}
          </button>
        </form>
      </Dialog>
      {discardDialog}
    </>
  );
}
