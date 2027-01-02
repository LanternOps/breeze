import { useEffect, useState, useId } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Clock3,
  HardDrive,
  Server,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  DR_STEP_TYPES,
  isDrStepType,
  normalizeDrStepType,
  type DrStepType,
} from '@breeze/shared';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import {
  REBUILD_DEFAULT_OUTPUT_DIR_LINUX,
  defaultRebuildOutputDir,
  isAbsoluteRebuildPath,
  rebuildPathMatchesOs,
  type RebuildHostOs,
} from '../../lib/rebuildPaths';
import '../../lib/i18n';

/** DR step types the dispatcher accepts — the same shared list the API
 *  allow-list is built from (#11856). Order is the order the selector lists them in. */
export { DR_STEP_TYPES };

export type DRStepType = DrStepType;

/** The stored "operator left it unset" sentinel (`DR_BARE_METAL_REBUILD_DEFAULT_OUTPUT_DIR`
 *  on the API). Dispatch maps it to the rebuild host's own per-OS default
 *  (W06d), so the form shows it as a blank field with that default as the
 *  placeholder. */
export const DEFAULT_REBUILD_OUTPUT_DIR = REBUILD_DEFAULT_OUTPUT_DIR_LINUX;
const REBUILD_HOST_OSES: readonly RebuildHostOs[] = ['linux', 'windows'];
/** Mirrors `DR_BARE_METAL_REBUILD_DEFAULT_WAIT_TIMEOUT_MINUTES` on the API: 24 h,
 *  the rebuild command's own ceiling, so a multi-hour rehearsal is not
 *  cancelled by the step (#7087). */
export const DEFAULT_REBUILD_WAIT_TIMEOUT_MINUTES = 1440;
/** Mirrors `drBareMetalRebuildConfigSchema.outputDir.max` on the API (#6382). */
export const REBUILD_OUTPUT_DIR_MAX_LENGTH = 1024;
export const REBUILD_WAIT_TIMEOUT_MIN = 5;
export const REBUILD_WAIT_TIMEOUT_MAX = 1440;

export function isDRStepType(value: unknown): value is DRStepType {
  return isDrStepType(value);
}

/** Maps a stored `commandType` to the editor's step type. Plans saved by an
 *  earlier editor hold upper-case spellings (#11856), so match case-insensitively. */
export function normalizeDRStepType(value: unknown): DRStepType | null {
  return normalizeDrStepType(value);
}

export type DRGroupForm = {
  localId: string;
  id?: string;
  name: string;
  deviceIds: string[];
  estimatedDurationMinutes: string;
  dependsOnGroupKey: string | null;
  /** The stored order number of a loaded group. */
  sequence?: number;
  /** `restoreConfig.commandType`; '' until the operator picks one (required on save). */
  stepType: DRStepType | '';
  /** BARE_METAL_REBUILD only: Linux or Windows device that runs the rebuild engine for rehearsals
   *  (must match the rehearsed devices' platform — enforced at dispatch). */
  rebuildHostDeviceId: string | null;
  /** BARE_METAL_REBUILD only: a host is stored, but the server did not name it to this user. */
  rebuildHostWithheld?: boolean;
  /** BARE_METAL_REBUILD only: directory on the rebuild host that receives the VHDX images;
   *  '' = the host's per-OS default. */
  outputDir: string;
  /** BARE_METAL_REBUILD only: minutes to wait for `checked_in` before the device is marked failed. */
  waitTimeoutMinutes: string;
  /** Opaque `restoreConfig.payload` of a loaded command-type step, re-sent untouched. */
  restorePayload?: Record<string, unknown>;
};

/** The fields of a step's `payload` that name what it restores from; mirrors
 *  `resolveDrGroupAuthorizationRefs` on the API, which refuses to start a group
 *  without one (`no_recovery_source`). */
const RECOVERY_SOURCE_FIELDS = [
  'snapshotId',
  'sourceSnapshotId',
  'restoreJobId',
  'recoveryTokenId',
  'mediaArtifactId',
  'bootMediaArtifactId',
] as const;

/** True when the step can never start because it names no recovery source.
 *  The rebuild step finds its own: each device's latest restorable snapshot. */
export function lacksRecoverySource(group: Pick<DRGroupForm, 'stepType' | 'restorePayload'>): boolean {
  if (!group.stepType || group.stepType === 'BARE_METAL_REBUILD') return false;
  return !RECOVERY_SOURCE_FIELDS.some((field) => {
    const value = group.restorePayload?.[field];
    return typeof value === 'string' && value.trim() !== '';
  });
}

type DRPlanGroupCardProps = {
  group: DRGroupForm;
  index: number;
  total: number;
  dependencyOptions: DRGroupForm[];
  /** The group it depends on although that one runs after it, as an older plan may have it. */
  laterDependency?: DRGroupForm;
  onChange: (updater: (group: DRGroupForm) => DRGroupForm) => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
  onCanSubmitChange: (canSubmit: boolean) => void;
};

export default function DRPlanGroupCard({
  group,
  index,
  total,
  dependencyOptions,
  laterDependency,
  onChange,
  onMove,
  onRemove,
  onCanSubmitChange,
}: DRPlanGroupCardProps) {
  const fieldId = useId();
  const { t } = useTranslation('backup');
  // These two step types belong to hidden features in the feature maturity registry.
  const { available: vmRestoreAvailable } = useFeatureAvailable('backup_vm_restore_new');
  const { available: vmInstantBootAvailable } = useFeatureAvailable('backup_instant_boot');
  const stepTypes = DR_STEP_TYPES.filter((type) => {
    if (type === group.stepType) return true;
    if (type === 'vm_restore_from_backup') return vmRestoreAvailable;
    if (type === 'vm_instant_boot') return vmInstantBootAvailable;
    return true;
  });
  const [deviceSearch, setDeviceSearch] = useState('');
  const [hostSearch, setHostSearch] = useState('');
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    includeIds: group.deviceIds,
  });
  const isRebuild = group.stepType === 'BARE_METAL_REBUILD';
  const noSource = lacksRecoverySource(group);
  // Rebuild hosts (W06d): Linux or Windows — never macOS — one OS at a time,
  // filtered server-side and only loaded once the step needs one. The group's
  // devices' snapshot platform is not knowable here, so the operator picks the
  // host OS; dispatch refuses a mismatched host/snapshot pair.
  const [hostOs, setHostOs] = useState<RebuildHostOs>('linux');
  const hostOptions = useDeviceOptions({
    search: hostSearch,
    osType: hostOs,
    includeIds: group.rebuildHostDeviceId ? [group.rebuildHostDeviceId] : [],
    enabled: isRebuild,
  });
  const selectedHost = hostOptions.options.find((option) => option.id === group.rebuildHostDeviceId);
  // A saved host is hydrated through includeIds regardless of the OS filter;
  // follow it so the filter, placeholder and warnings describe the real host.
  const selectedHostOs = selectedHost?.osType;
  useEffect(() => {
    if ((selectedHostOs === 'linux' || selectedHostOs === 'windows') && selectedHostOs !== hostOs) {
      setHostOs(selectedHostOs);
    }
    // Keyed on the resolved host OS only: a filter change must not snap back.
  }, [selectedHostOs]);
  const changeHostOs = (next: RebuildHostOs) => {
    setHostOs(next);
    if (group.rebuildHostDeviceId && selectedHostOs !== next) {
      onChange((current) => ({ ...current, rebuildHostDeviceId: null }));
    }
  };
  const outputDirValue = group.outputDir.trim();
  const outputDirOsMismatch =
    outputDirValue !== '' && isAbsoluteRebuildPath(outputDirValue) && !rebuildPathMatchesOs(outputDirValue, hostOs);
  const stepTypeLabels: Record<DRStepType, string> = {
    vm_restore_from_backup: t('dRPlanGroupCard.stepTypes.vmRestoreFromBackup'),
    vm_instant_boot: t('dRPlanGroupCard.stepTypes.vmInstantBoot'),
    hyperv_restore: t('dRPlanGroupCard.stepTypes.hypervRestore'),
    mssql_restore: t('dRPlanGroupCard.stepTypes.mssqlRestore'),
    bmr_recover: t('dRPlanGroupCard.stepTypes.bmrRecover'),
    BARE_METAL_REBUILD: t('dRPlanGroupCard.stepTypes.bareMetalRebuild'),
  };
  return (
    <article className="rounded-lg border">
      <div className="flex items-center justify-between border-b bg-muted/20 px-4 py-3">
        <div className="flex items-center gap-3">
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">
            {index + 1}
          </span>
          <div>
            <p className="text-sm font-medium text-foreground">
              {group.name.trim() || t('dRPlanGroupCard.unnamedGroup', { number: index + 1 })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('dRPlanGroupCard.deviceCount', { count: group.deviceIds.length })}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onMove(-1)}
            disabled={index === 0}
            className="rounded-md border p-2 hover:bg-muted disabled:opacity-40"
            aria-label={t('dRPlanGroupCard.moveGroupUp')}
          >
            <ArrowUp className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => onMove(1)}
            disabled={index === total - 1}
            className="rounded-md border p-2 hover:bg-muted disabled:opacity-40"
            aria-label={t('dRPlanGroupCard.moveGroupDown')}
          >
            <ArrowDown className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="rounded-md border p-2 text-destructive hover:bg-destructive/10"
            aria-label={t('dRPlanGroupCard.removeGroup')}
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="grid gap-4 p-4 lg:grid-cols-[minmax(0,280px)_160px_200px_minmax(0,1fr)]">
        <div className="space-y-4">
          <div>
            <label htmlFor={`${fieldId}-groupName`} className="mb-1 block text-xs font-medium text-muted-foreground">{t('dRPlanGroupCard.groupName')}</label>
            <input
              id={`${fieldId}-groupName`}
              value={group.name}
              onChange={(event) => {
                const name = event.target.value;
                onChange((current) => ({ ...current, name }));
              }}
              placeholder={t('dRPlanGroupCard.coreServices')}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor={`dr-group-step-type-${group.localId}`}
              className="mb-1 block text-xs font-medium text-muted-foreground"
            >
              {t('dRPlanGroupCard.stepType')}
            </label>
            <select
              id={`dr-group-step-type-${group.localId}`}
              data-testid="dr-group-step-type"
              aria-describedby={noSource ? `dr-group-no-source-${group.localId}` : undefined}
              value={group.stepType}
              onChange={(event) => {
                const value = event.target.value;
                onChange((current) => ({
                  ...current,
                  stepType: normalizeDRStepType(value) ?? '',
                }));
              }}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="">{t('dRPlanGroupCard.chooseAStepType')}</option>
              {stepTypes.map((type) => (
                <option key={type} value={type}>
                  {stepTypeLabels[type]}
                </option>
              ))}
            </select>
            {noSource && (
              <p
                id={`dr-group-no-source-${group.localId}`}
                data-testid="dr-group-no-source"
                className="mt-1 text-xs font-medium text-foreground"
              >
                {t('dRPlanGroupCard.noRecoverySource')}
              </p>
            )}
          </div>
        </div>
        <div>
          <label htmlFor={`${fieldId}-estimatedDuration`} className="mb-1 block text-xs font-medium text-muted-foreground">{t('dRPlanGroupCard.estimatedDuration')}</label>
          <div className="relative">
            <Clock3 className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              id={`${fieldId}-estimatedDuration`}
              type="number"
              min={0}
              value={group.estimatedDurationMinutes}
              onChange={(event) => {
                const estimatedDurationMinutes = event.target.value;
                onChange((current) => ({ ...current, estimatedDurationMinutes }));
              }}
              placeholder="45"
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm"
            />
          </div>
        </div>
        <div>
          <label
            htmlFor={`dr-group-dependency-${group.localId}`}
            className="mb-1 block text-xs font-medium text-muted-foreground"
          >
            {t('dRPlanGroupCard.dependency')}
          </label>
          <select
            id={`dr-group-dependency-${group.localId}`}
            value={group.dependsOnGroupKey ?? ''}
            aria-invalid={laterDependency ? true : undefined}
            aria-describedby={laterDependency ? `dr-group-dependency-later-${group.localId}` : undefined}
            onChange={(event) => {
              const dependsOnGroupKey = event.target.value || null;
              onChange((current) => ({ ...current, dependsOnGroupKey }));
            }}
            className="h-10 w-full rounded-md border bg-background px-3 text-sm"
          >
            <option value="">{t('dRPlanGroupCard.noDependency')}</option>
            {dependencyOptions.map((option, optionIndex) => (
              <option key={option.localId} value={option.localId}>
                {optionIndex + 1}. {option.name || t('dRPlanGroupCard.unnamedGroup', { number: optionIndex + 1 })}
              </option>
            ))}
            {laterDependency && <option value={laterDependency.localId}>{laterDependency.name}</option>}
          </select>
          {laterDependency && (
            <p id={`dr-group-dependency-later-${group.localId}`} className="mt-1 text-xs text-destructive">
              {t('dRPlanEditor.dependencyRunsLater', { group: group.name, dependency: laterDependency.name })}
            </p>
          )}
        </div>

        <div className="rounded-lg border bg-muted/20 p-3">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            <Server className="h-3.5 w-3.5" />
            {t('dRPlanGroupCard.deviceSelection')} </div>
          <div className="rounded-md border bg-background p-2">
            <DeviceOptionPicker
              result={deviceOptions}
              selectedIds={group.deviceIds}
              onSelectedIdsChange={(deviceIds) =>
                onChange((current) => ({ ...current, deviceIds }))
              }
              search={deviceSearch}
              onSearchChange={setDeviceSearch}
              showSelectAll
              onCanSubmitChange={onCanSubmitChange}
            />
          </div>
        </div>
      </div>

      {isRebuild && (
        <div
          className="grid gap-4 border-t p-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,280px)_160px]"
          data-testid="dr-group-rebuild-options"
        >
          <div className="rounded-lg border bg-muted/20 p-3">
            <div className="mb-1 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              <HardDrive className="h-3.5 w-3.5" />
              {t('dRPlanGroupCard.rebuildHost')}
            </div>
            <p className="mb-2 text-xs text-muted-foreground">{t('dRPlanGroupCard.rebuildHostHint')}</p>
            {group.rebuildHostWithheld && !group.rebuildHostDeviceId && (
              <p data-testid="dr-group-rebuild-host-withheld" className="mb-2 text-xs font-medium text-foreground">
                {t('dRPlanGroupCard.rebuildHostWithheld')}
              </p>
            )}
            <label
              htmlFor={`dr-group-rebuild-host-os-${group.localId}`}
              className="mb-1 block text-xs font-medium text-muted-foreground"
            >
              {t('dRPlanGroupCard.rebuildHostOs')}
            </label>
            <select
              id={`dr-group-rebuild-host-os-${group.localId}`}
              data-testid="dr-group-rebuild-host-os"
              value={hostOs}
              onChange={(event) => {
                const next = REBUILD_HOST_OSES.find((os) => os === event.target.value);
                if (next) changeHostOs(next);
              }}
              className="mb-2 h-9 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="linux">{t('dRPlanGroupCard.rebuildHostOsLinux')}</option>
              <option value="windows">{t('dRPlanGroupCard.rebuildHostOsWindows')}</option>
            </select>
            <div className="rounded-md border bg-background p-2">
              <DeviceOptionPicker
                result={hostOptions}
                selectedIds={group.rebuildHostDeviceId ? [group.rebuildHostDeviceId] : []}
                onSelectedIdsChange={(ids) =>
                  onChange((current) => ({ ...current, rebuildHostDeviceId: ids[0] ?? null }))
                }
                search={hostSearch}
                onSearchChange={setHostSearch}
                selectionMode="single"
              />
            </div>
          </div>
          <div>
            <label
              htmlFor={`dr-group-output-dir-${group.localId}`}
              className="mb-1 block text-xs font-medium text-muted-foreground"
            >
              {t('dRPlanGroupCard.outputDir')}
            </label>
            <input
              id={`dr-group-output-dir-${group.localId}`}
              data-testid="dr-group-rebuild-output-dir"
              value={group.outputDir}
              onChange={(event) => {
                const outputDir = event.target.value;
                onChange((current) => ({ ...current, outputDir }));
              }}
              placeholder={defaultRebuildOutputDir(hostOs)}
              className="h-10 w-full rounded-md border bg-background px-3 font-mono text-sm"
            />
            <p className="mt-1 text-xs text-muted-foreground">{t('dRPlanGroupCard.outputDirHint')}</p>
            {outputDirOsMismatch && (
              <p data-testid="dr-group-rebuild-output-dir-os-mismatch" className="mt-1 text-xs text-destructive">
                {t('dRPlanGroupCard.outputDirOsMismatch')}
              </p>
            )}
          </div>
          <div>
            <label
              htmlFor={`dr-group-wait-timeout-${group.localId}`}
              className="mb-1 block text-xs font-medium text-muted-foreground"
            >
              {t('dRPlanGroupCard.waitTimeout')}
            </label>
            <input
              id={`dr-group-wait-timeout-${group.localId}`}
              data-testid="dr-group-rebuild-wait-timeout"
              type="number"
              min={REBUILD_WAIT_TIMEOUT_MIN}
              max={REBUILD_WAIT_TIMEOUT_MAX}
              value={group.waitTimeoutMinutes}
              onChange={(event) => {
                const waitTimeoutMinutes = event.target.value;
                onChange((current) => ({ ...current, waitTimeoutMinutes }));
              }}
              placeholder={`${DEFAULT_REBUILD_WAIT_TIMEOUT_MINUTES}`}
              className="h-10 w-full rounded-md border bg-background px-3 text-sm"
            />
            <p className="mt-1 text-xs text-muted-foreground">{t('dRPlanGroupCard.waitTimeoutHint')}</p>
          </div>
        </div>
      )}
    </article>
  );
}
