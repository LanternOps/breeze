import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Cpu,
  HardDrive,
  Loader2,
  MemoryStick,
  Server,
  Wrench,
  Zap,
} from 'lucide-react';
import type { TFunction } from 'i18next';
import { DOCS_BASE_URL, vmRestoreRefusal } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { usePermissions } from '@/lib/permissions';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '@/lib/unknownOutcome';
import { RestoreStartUnknown, useUnansweredRestore } from './useUnansweredRestore';
import {
  isUnattestedRestoreStepUp,
  suppressUnattestedRestoreStepUpToast,
  useUnattestedRestoreStepUp,
  type UnattestedRestoreExtras,
} from './useUnattestedRestoreStepUp';
import SnapshotIntegrityBadge from './SnapshotIntegrityBadge';
import { fetchWithAuth } from '../../stores/auth';
import { formatBytes, formatTime } from './backupDashboardHelpers';
import { formatNumber } from '@/lib/i18n/format';
import VMRestoreSpecsStep, { type SpecsSource } from './VMRestoreSpecsStep';
import { ErrorState } from '../shared/states/ErrorState';
import VMRestoreConfirmStep from './VMRestoreConfirmStep';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import { LinkNotFound, useLinkNotFound } from './LinkNotFound';
import { setHashParams, useHashParam } from '@/lib/useHashParam';
import { groupSnapshotsByDevice, snapshotDeviceKey } from './RestoreSnapshotStep';
import { ShowMoreSnapshots, snapshotTitle, useShownSnapshots } from './snapshotCards';
import { isIncomplete } from './snapshotCoverage';
import { useTranslation } from 'react-i18next';
import { showToast } from '../shared/Toast';
import { asList } from '@/lib/asList';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import {
  defaultRebuildOutputDir,
  isAbsoluteVhdxPath,
  rebuildPathMatchesOs,
  type RebuildHostOs,
} from '../../lib/rebuildPaths';
import '../../lib/i18n';

// ── Types ──────────────────────────────────────────────────────────

type Snapshot = {
  coverageKind?: string | null;
  id: string;
  label: string | null;
  deviceId?: string | null;
  /** Backed-up device's display name / hostname, from GET /backup/snapshots. */
  deviceName?: string | null;
  createdAt?: string;
  /** Integrity status from GET /backup/snapshots (absent on an older API). */
  integrityStatus?: string | null;
  sizeBytes?: number | null;
  /** Sizing fields of the captured hardware profile, under the stored
   * (agent systemstate.HardwareProfile) names GET /backup/snapshots sends. */
  hardwareProfile?: {
    cpuCores?: number | null;
    totalMemoryMB?: number | null;
    disks?: { sizeBytes?: number | null }[] | null;
  } | null;
  /** Storage key of the disk-layout manifest; only whole-machine snapshots
   * carry one, and only those can go through the rebuild engine. */
  layoutManifestKey?: string | null;
  /** Platform recorded in the layout manifest (W06d). The rebuild engine is
   * platform-matched: it picks the host OS filter, and a null platform cannot
   * be rebuilt (the API refuses it as snapshot_not_bare_metal_restorable). */
  layoutPlatform?: RebuildHostOs | null;
  /** The bare-metal guard's verdict on the snapshot's contents. The rebuild
   * engine requires `true` as well as a layout manifest; null (never
   * assessed) and false are both refused with snapshot_not_bare_metal_restorable. */
  bareMetalRestorable?: boolean | null;
  /** What the backup holds, from GET /backup/snapshots (absent on an older API). */
  backupType?: string | null;
  backupKind?: string | null;
  /** The system of the device, for a backup that records no platform itself. */
  deviceOs?: string | null;
  /** The run stored the system state and no files. */
  systemStateOnly?: boolean;
};

type HardwareChips = { cpuCores: number | null; memoryGb: number | null; diskGb: number | null };

function hardwareChips(snapshot: Snapshot): HardwareChips | null {
  const hw = snapshot.hardwareProfile;
  if (!hw) return null;
  const positive = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  const diskBytes = (hw.disks ?? []).reduce((sum, disk) => sum + (positive(disk?.sizeBytes) ?? 0), 0);
  const memoryMb = positive(hw.totalMemoryMB);
  const chips = {
    cpuCores: positive(hw.cpuCores),
    memoryGb: memoryMb === null ? null : memoryMb / 1024,
    diskGb: diskBytes > 0 ? diskBytes / 1024 ** 3 : null,
  };
  return chips.cpuCores === null && chips.memoryGb === null && chips.diskGb === null ? null : chips;
}

function SnapshotHardwareChips({ snapshot }: { snapshot: Snapshot }) {
  const { t } = useTranslation('backup');
  const chips = hardwareChips(snapshot);
  if (!chips) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
      {chips.cpuCores !== null && (
        <span className="inline-flex items-center gap-1">
          <Cpu className="h-3 w-3" /> {chips.cpuCores} {t('vMRestoreWizard.cpu')}
        </span>
      )}
      {chips.memoryGb !== null && (
        <span className="inline-flex items-center gap-1">
          <MemoryStick className="h-3 w-3" /> {formatNumber(chips.memoryGb, { maximumFractionDigits: 1 })} {t('vMRestoreWizard.gb')}
        </span>
      )}
      {chips.diskGb !== null && (
        <span className="inline-flex items-center gap-1">
          <HardDrive className="h-3 w-3" /> {formatNumber(chips.diskGb, { maximumFractionDigits: 0 })} {t('vMRestoreWizard.gb')}
        </span>
      )}
    </div>
  );
}

type VMEstimate = {
  memoryMb?: number;
  cpuCount?: number;
  diskSizeGb?: number;
  recommendedMemoryMb?: number;
  recommendedCpu?: number;
  requiredDiskGb?: number;
};

const SUGGESTED_SPECS = { memoryMB: 4096, cpuCount: 2, diskGB: 80 };

type RestoreMode = 'full' | 'instant' | 'rebuild';

function snapshotRebuildPlatform(snapshot: Snapshot | undefined): RebuildHostOs | null {
  // Mirrors the API's own gate (vmRestoreRebuildEngine): layout manifest AND a
  // bare-metal-restorable verdict AND a recorded platform.
  if (!snapshot?.layoutManifestKey || snapshot.bareMetalRestorable !== true) return null;
  return snapshot.layoutPlatform === 'linux' || snapshot.layoutPlatform === 'windows'
    ? snapshot.layoutPlatform
    : null;
}

/** The Hyper-V engine (full restore, instant boot) takes this backup. */
const fitsHypervEngine = (snapshot: Snapshot): boolean => vmRestoreRefusal(snapshot, 'hyperv') === null;

/** At least one engine can make a machine of this backup; the API refuses the others. */
const canBecomeMachine = (snapshot: Snapshot): boolean =>
  fitsHypervEngine(snapshot) || (vmRestoreRefusal(snapshot, 'rebuild') === null && snapshotRebuildPlatform(snapshot) !== null);

/** A SQL Server or Hyper-V backup. No page restores these, only the API does. */
const needsApiRestore = (snapshot: Snapshot): boolean =>
  ['database', 'virtual_machine'].includes(vmRestoreRefusal(snapshot, 'rebuild')?.reason ?? '');

type StepId = 'snapshot' | 'mode' | 'target' | 'specs' | 'name' | 'review';

/** The step and the snapshot, in the address. What is typed and the host are not: a link never fills those in. */
const STEP_KEY = 'vmstep';
const MODE_KEY = 'vmmode';
const RESTORE_MODES: readonly string[] = ['full', 'instant', 'rebuild'] satisfies RestoreMode[];
const SNAPSHOT_KEY = 'vmsnapshot';

const STEP_LABELS = {
  snapshot: 'vMRestoreConfirmStep.snapshot',
  mode: 'vMRestoreConfirmStep.mode',
  target: 'vMRestoreConfirmStep.targetHost',
  specs: 'vMRestoreConfirmStep.vmSpecs',
  name: 'vMRestoreWizard.vmName',
  review: 'restoreWizard.steps.review',
} as const satisfies Record<StepId, string>;

// The mode decides which inputs the restore needs, so it is picked right after
// the snapshot. Full restore and instant boot run on a Hyper-V target host and
// need a VM name. The rebuild engine picks its own host on the Mode step and
// takes no VM name, so it skips both steps (it keeps VM Specs, which sizes the
// optional Hyper-V VM on a Windows rebuild host).
const HYPERVISOR_STEPS: readonly StepId[] = ['snapshot', 'mode', 'target', 'specs', 'name', 'review'];
const REBUILD_STEPS: readonly StepId[] = ['snapshot', 'mode', 'specs', 'review'];
// No mode is available (both hypervisor modes are hidden and the snapshot cannot
// be rebuilt): the Mode step explains why and nothing can be submitted.
const NO_MODE_STEPS: readonly StepId[] = ['snapshot', 'mode'];

/**
 * The restore routes answer some refusals with a bare machine token in
 * `error` (runAction would toast it verbatim). Map the rebuild-engine ones to
 * copy; for any other snake_case token, use the sentence the API ships with it
 * (`message`, e.g. hyperv_requires_windows_host, or `details.reasons`, e.g.
 * snapshot_storage_identity_unknown).
 */
function friendlyRestoreError(t: TFunction, code: string, body: unknown): string | undefined {
  const record = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const details = record.details && typeof record.details === 'object' ? record.details as Record<string, unknown> : {};
  const reasons = Array.isArray(details.reasons)
    ? details.reasons.filter((r): r is string => typeof r === 'string' && r.trim() !== '').map((r) => r.trim())
    : [];
  switch (code) {
    case 'snapshot_not_vm_restorable':
      return t('vMRestoreWizard.snapshotNotVmRestorable');
    case 'checkpoint_selective_only':
      return t('backup:seedRestore.completeRequired');
    case 'checkpoint_not_ready':
      return [t('backup:seedRestore.notReady'), t('backup:seedRestore.completeRequired')].join(' ');
    case 'snapshot_not_bare_metal_restorable':
      return reasons.length > 0
        ? t('vMRestoreWizard.rebuildErrorNotRestorableReasons', { reasons: reasons.join('; ') })
        : t('vMRestoreWizard.rebuildErrorNotRestorable');
    case 'rebuild_host_unsupported':
      return t('vMRestoreWizard.rebuildErrorHostUnsupported');
    case 'recovery_in_progress':
      return t('vMRestoreWizard.rebuildErrorRecoveryInProgress');
    case 'snapshot_not_found':
      return t('vMRestoreWizard.rebuildErrorSnapshotNotFound');
    case 'rebuild_host_not_found':
      return t('vMRestoreWizard.rebuildErrorHostNotFound');
  }
  if (!/^[a-z]+(?:_[a-z]+)+$/.test(code)) return undefined;
  if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
  if (reasons.length > 0) return reasons.join(' ');
  return undefined;
}

// ── Mode options ──────────────────────────────────────────────────

// Full (Hyper-V) restore and instant boot are hidden features in the feature
// maturity registry: each card renders only while the server previews it. The
// rebuild engine is offered whenever the snapshot can be rebuilt.
function RestoreModeOptions({
  mode,
  onSelect,
  hypervEngineAvailable,
  rebuildEngineAvailable,
}: {
  mode: RestoreMode | null;
  onSelect: (mode: RestoreMode) => void;
  hypervEngineAvailable: boolean;
  rebuildEngineAvailable: boolean;
}) {
  const { t } = useTranslation('backup');
  const cardClass = (option: RestoreMode) =>
    cn('rounded-lg border p-4 text-left', mode === option ? 'border-primary bg-primary/5' : 'border-muted bg-muted/20');
  return (
    <div role="group" aria-labelledby="vm-restore-mode-heading" className="grid gap-4 md:grid-cols-2">
      {hypervEngineAvailable && <FeatureGate feature="backup_vm_restore_new">
        <button type="button" onClick={() => onSelect('full')} aria-pressed={mode === 'full'} className={cardClass('full')}>
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Server className="h-4 w-4 text-primary" />
            {t('vMRestoreWizard.fullRestore')} </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t('vMRestoreWizard.restoresTheEntireBackupToANewVm')} </p>
        </button>
      </FeatureGate>}
      {hypervEngineAvailable && <FeatureGate feature="backup_instant_boot">
        <button type="button" onClick={() => onSelect('instant')} aria-pressed={mode === 'instant'} className={cardClass('instant')}>
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Zap className="h-4 w-4 text-primary" />
            {t('vMRestoreWizard.instantBoot')} </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t('vMRestoreWizard.bootsTheVmDirectlyFromTheBackupStorage')} </p>
        </button>
      </FeatureGate>}
      {rebuildEngineAvailable && (
        <button
          type="button"
          onClick={() => onSelect('rebuild')}
          aria-pressed={mode === 'rebuild'}
          data-testid="vm-restore-engine-rebuild"
          className={cardClass('rebuild')}
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Wrench className="h-4 w-4 text-primary" />
            {t('vMRestoreWizard.rebuildEngineLinux')} </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {t('vMRestoreWizard.rebuildEngineDescription')} </p>
        </button>
      )}
    </div>
  );
}

// ── Component ─────────────────────────────────────────────────────

export default function VMRestoreWizard({ orgId }: { orgId: string }) {
  const { t } = useTranslation('backup');
  const [stepParam, setStepParam] = useHashParam(STEP_KEY);
  const stepId: StepId = Object.hasOwn(STEP_LABELS, stepParam) ? stepParam as StepId : 'snapshot';
  const setStepId = (next: StepId) => setStepParam(next === 'snapshot' ? '' : next);
  const [allSnapshots, setSnapshots] = useState<Snapshot[]>([]);
  const snapshots = useMemo(() => allSnapshots.filter(canBecomeMachine), [allSnapshots]);
  const unsuitableCount = allSnapshots.length - snapshots.length;
  const [deviceSearch, setDeviceSearch] = useState('');
  const deviceGroups = useMemo(() => groupSnapshotsByDevice(snapshots), [snapshots]);
  // Which device's backups the first step lists; empty lists them all.
  const [deviceKey, setDeviceKey] = useState('');
  const listed = useMemo(
    () => (deviceKey ? snapshots.filter((s) => snapshotDeviceKey(s) === deviceKey) : snapshots),
    [deviceKey, snapshots],
  );
  const [linkedSnapshotId, setSnapshotId] = useHashParam(SNAPSHOT_KEY);
  // Only one that the first step would let a person choose.
  const snapshotId = snapshots.some((s) => s.id === linkedSnapshotId && !isIncomplete(s)) ? linkedSnapshotId : '';
  const { shown, total, showMore } = useShownSnapshots(listed, snapshotId, deviceKey);
  const [targetDeviceId, setTargetDeviceId] = useState('');
  const [memoryMB, setMemoryMB] = useState(SUGGESTED_SPECS.memoryMB);
  const [cpuCount, setCpuCount] = useState(SUGGESTED_SPECS.cpuCount);
  const [diskGB, setDiskGB] = useState(SUGGESTED_SPECS.diskGB);
  const [specsSource, setSpecsSource] = useState<SpecsSource>('suggested');
  const [vmName, setVmName] = useState('');
  const [virtualSwitch, setVirtualSwitch] = useState('');
  // The operator's pick; the mode in effect is derived below from what is available.
  // It is in the address with the step: a reload must not change the engine under it.
  const [modeParam, setModeParam] = useHashParam(MODE_KEY);
  const chosenMode = RESTORE_MODES.includes(modeParam) ? modeParam as RestoreMode : null;
  const setMode = useCallback((next: RestoreMode | null) => setModeParam(next ?? ''), [setModeParam]);
  const fullMode = useFeatureAvailable('backup_vm_restore_new');
  const instantMode = useFeatureAvailable('backup_instant_boot');
  const [rebuildHostDeviceId, setRebuildHostDeviceId] = useState('');
  const [rebuildHostSearch, setRebuildHostSearch] = useState('');
  const [outputPath, setOutputPath] = useState('');
  const [hypervVmName, setHypervVmName] = useState('');
  const [hypervSwitchName, setHypervSwitchName] = useState('');
  const [loading, setLoading] = useState(true);
  const [snapshotsFailed, setSnapshotsFailed] = useState(false);
  const [restoreError, setRestoreError] = useState<string>();
  const [restoreSuccess, setRestoreSuccess] = useState<string>();
  const [restoring, setRestoring] = useState(false);
  const deviceOptions = useDeviceOptions({
    search: deviceSearch,
    osType: 'windows',
    includeIds: targetDeviceId ? [targetDeviceId] : [],
  });
  const selectedSnapshot = snapshots.find((s) => s.id === snapshotId);
  const forgetLink = useCallback(() => setHashParams({ [SNAPSHOT_KEY]: '', [STEP_KEY]: '', [MODE_KEY]: '' }), []);
  const [linkNotFound, dismissLinkNotFound] = useLinkNotFound({
    id: linkedSnapshotId, found: snapshotId !== '', listed: !loading && !snapshotsFailed, clear: forgetLink,
  });
  const rebuildPlatform = snapshotRebuildPlatform(selectedSnapshot);
  const rebuildEngineAvailable = rebuildPlatform !== null;
  const hypervEngineAvailable = !selectedSnapshot || fitsHypervEngine(selectedSnapshot);
  // Modes this viewer can use for this snapshot, in display order. A hidden mode
  // is never offered, never the default and never submitted.
  const availableModes = useMemo<readonly RestoreMode[]>(() => {
    const modes: RestoreMode[] = [];
    if (hypervEngineAvailable && fullMode.available) modes.push('full');
    if (hypervEngineAvailable && instantMode.available) modes.push('instant');
    if (rebuildEngineAvailable) modes.push('rebuild');
    return modes;
  }, [fullMode.available, hypervEngineAvailable, instantMode.available, rebuildEngineAvailable]);
  const chosenModeAvailable = chosenMode !== null && availableModes.includes(chosenMode);
  // The pick while it stays available, else the first available mode (none: null).
  // After a reload it is not known yet whether the mode of the address can be used: no other one takes its place.
  const modePending = chosenMode !== null && !chosenModeAvailable
    && (loading || snapshotsFailed || (chosenMode === 'full' && !fullMode.settled) || (chosenMode === 'instant' && !instantMode.settled));
  const mode: RestoreMode | null = chosenModeAvailable ? chosenMode : modePending ? null : (availableModes[0] ?? null);
  // Rebuild engine hosts (W06d): platform-matched — the host must run the
  // snapshot's OS (the API refuses a mismatch with 409) — so the picker is
  // filtered server-side by the snapshot's platform and only loads once the
  // rebuild engine is chosen.
  const rebuildHostOs: RebuildHostOs = rebuildPlatform ?? 'linux';
  const rebuildHostOptions = useDeviceOptions({
    search: rebuildHostSearch,
    osType: rebuildHostOs,
    includeIds: rebuildHostDeviceId ? [rebuildHostDeviceId] : [],
    enabled: mode === 'rebuild',
  });

  const steps = mode === 'rebuild' ? REBUILD_STEPS : mode === null ? NO_MODE_STEPS : HYPERVISOR_STEPS;
  // A step the current mode does not show can only be the current one if the
  // mode changed under it; fall back to Mode, where that choice is made.
  const step: StepId = steps.includes(stepId) ? stepId : 'mode';
  const stepIndex = steps.indexOf(step);
  const isLastStep = stepIndex === steps.length - 1;
  const nextStep = () => setStepId(steps[Math.min(stepIndex + 1, steps.length - 1)]);
  const prevStep = () => setStepId(steps[Math.max(stepIndex - 1, 0)]);

  // Fetch snapshots; target hosts are loaded by the shared device-options contract.
  const fetchSnapshots = useCallback(async () => {
    setLoading(true);
    setSnapshotsFailed(false);
    try {
      const snapRes = await fetchWithAuth('/backup/snapshots');
      if (!snapRes.ok) throw new Error(`HTTP ${snapRes.status}`);
      const data = asList(await snapRes.json());
      setSnapshots(Array.isArray(data) ? data as Snapshot[] : []);
    } catch (err) {
      console.error('Failed to load snapshots', err);
      setSnapshotsFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchSnapshots();
  }, [fetchSnapshots]);

  // The API also answers with values when the backup holds no hardware profile;
  // only a complete profile makes them measured.
  const chips = selectedSnapshot ? hardwareChips(selectedSnapshot) : null;
  const hardwareKnown = chips !== null && chips.cpuCores !== null && chips.memoryGb !== null && chips.diskGb !== null;
  // The API raises the disk when the backup would not fit; it rounds each disk up.
  const measuredDiskGb = (chips?.diskGb ?? 0) + (selectedSnapshot?.hardwareProfile?.disks?.length ?? 0);

  // Fetch VM estimate when snapshot is selected
  useEffect(() => {
    if (!snapshotId) return;
    let current = true;
    // The values of another snapshot say nothing about this one.
    setMemoryMB(SUGGESTED_SPECS.memoryMB);
    setCpuCount(SUGGESTED_SPECS.cpuCount);
    setDiskGB(SUGGESTED_SPECS.diskGB);
    setSpecsSource('loading');
    const fetchEstimate = async () => {
      try {
        const response = await fetchWithAuth(`/backup/restore/as-vm/estimate/${snapshotId}`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = await response.json();
        if (!current) return;
        const est: VMEstimate = payload?.data ?? payload ?? {};
        const nextMemory = est.memoryMb ?? est.recommendedMemoryMb;
        const nextCpu = est.cpuCount ?? est.recommendedCpu;
        const nextDisk = est.diskSizeGb ?? est.requiredDiskGb;
        if (typeof nextMemory === 'number') setMemoryMB(nextMemory);
        if (typeof nextCpu === 'number') setCpuCount(nextCpu);
        if (typeof nextDisk === 'number') setDiskGB(nextDisk);
        const complete = [nextMemory, nextCpu, nextDisk].every((value) => typeof value === 'number');
        setSpecsSource(complete && hardwareKnown && nextDisk! <= measuredDiskGb ? 'measured' : 'suggested');
      } catch (err) {
        if (!current) return;
        console.error('Failed to estimate the VM size', err);
        setSpecsSource('suggested');
      }
    };
    void fetchEstimate();
    return () => {
      current = false;
    };
  }, [snapshotId, hardwareKnown, measuredDiskGb]);

  const selectedDevice = deviceOptions.options.find((d) => d.id === targetDeviceId);
  const selectedRebuildHost = rebuildHostOptions.options.find((d) => d.id === rebuildHostDeviceId);
  // Hyper-V VM creation after the rebuild: Windows rebuild hosts only (the API
  // answers 400 hyperv_requires_windows_host otherwise).
  const hypervAvailable = rebuildHostOs === 'windows' && selectedRebuildHost?.osType === 'windows';
  const hypervRequested = mode === 'rebuild' && hypervAvailable && hypervVmName.trim() !== '';
  const outputPathValid = isAbsoluteVhdxPath(outputPath) && rebuildPathMatchesOs(outputPath, rebuildHostOs);
  const outputPathPlaceholder = `${defaultRebuildOutputDir(rebuildHostOs)}${rebuildHostOs === 'windows' ? '\\' : '/'}server-01.vhdx`;

  const selectSnapshot = (snapshot: Snapshot) => {
    // A picked rebuild host (and its Hyper-V options) only fits the platform
    // it was picked for; a snapshot of another platform starts over.
    if (snapshotRebuildPlatform(snapshot) !== rebuildPlatform) {
      setRebuildHostDeviceId('');
      setHypervVmName('');
      setHypervSwitchName('');
    }
    setSnapshotId(snapshot.id);
  };

  // A pick that stops being available (e.g. the rebuild engine after switching
  // to a snapshot it cannot take — no layout manifest, not bare-metal
  // restorable, or no platform) is dropped, so the first available mode takes
  // over and a later snapshot does not silently bring the old pick back.
  useEffect(() => {
    if (chosenMode === null || chosenModeAvailable || modePending) return;
    setMode(null);
    // Past the Mode step the choice is asked for again, never made for the person.
    if (stepParam && stepParam !== 'mode') setStepParam('mode');
  }, [chosenMode, chosenModeAvailable, modePending, setMode, setStepParam, stepParam]);

  // Once the operator moves past the Mode step, the mode in effect is pinned, so a
  // later /config answer that adds a mode cannot switch engines under the later steps.
  useEffect(() => {
    if (chosenMode === null && mode !== null && step !== 'snapshot' && step !== 'mode') setMode(mode);
  }, [chosenMode, mode, setMode, step]);

  const canSubmit =
    mode === 'rebuild'
      ? Boolean(snapshotId && rebuildHostDeviceId && outputPathValid && rebuildHostOptions.canSubmit)
      : mode !== null && Boolean(snapshotId && targetDeviceId && vmName.trim() && deviceOptions.canSubmit);

  // Until the estimate answers or fails, the VM size on screen is neither
  // measured nor chosen by anyone, so nothing starts with it.
  const waitingForEstimate = specsSource === 'loading' && (mode !== 'rebuild' || hypervRequested);

  // Full restore / instant boot need a VM name; the rebuild engine takes none (#7213).
  const vmNameMissing = (mode === 'full' || mode === 'instant') && !vmName.trim();

  // The first choice this step still needs, said beside the button it keeps
  // off. A host is asked for on the step that picks it, and on Review.
  const missingChoice = (): string | null => {
    if (!selectedSnapshot) return t('vMRestoreWizard.chooseASnapshotToContinue');
    return missingTarget() ?? missingSize();
  };
  const missingSize = (): string | null => {
    // A rebuild without its own Hyper-V machine takes no size.
    if ((step !== 'specs' && step !== 'review') || (mode === 'rebuild' && !hypervRequested)) return null;
    const atLeast = (value: number, least: number) => Number.isInteger(value) && value >= least;
    if (!atLeast(memoryMB, 512) || !atLeast(cpuCount, 1)) return t('vMRestoreWizard.enterSpecsToContinue');
    const leastDisk = mode === 'instant' ? 10 : 1;
    return mode === 'rebuild' || atLeast(diskGB, leastDisk) ? null : t('vMRestoreWizard.enterDiskToContinue', { size: leastDisk });
  };
  const missingTarget = (): string | null => {
    if (mode === 'rebuild') {
      if (step !== 'mode' && step !== 'review') return null;
      if (!rebuildHostDeviceId) return t('vMRestoreWizard.chooseARebuildHostToContinue');
      return outputPathValid ? null : t('vMRestoreWizard.enterAnOutputPathToContinue');
    }
    return mode !== null && (step === 'target' || step === 'review') && !targetDeviceId
      ? t('vMRestoreWizard.chooseATargetHostToContinue')
      : null;
  };
  const missing = missingChoice();

  // A backup without an integrity attestation is restored only after the
  // operator confirms it (two-factor when enabled); the server asks for it.
  const unattestedStepUp = useUnattestedRestoreStepUp();

  // Every start asks for both (routes/backup). Unknown while they load: no button, and nothing said.
  const { permissions, can } = usePermissions();
  const mayStart = can('backup', 'read') && can('devices', 'execute');
  const { unanswered, begin, end, lose } = useUnansweredRestore(orgId, 'vm');
  const submitRestore = useCallback(async (extras: UnattestedRestoreExtras): Promise<boolean> => {
    // Never submit a mode this viewer cannot use (a hidden feature, or a
    // snapshot the rebuild engine cannot take).
    if (mode === null || !availableModes.includes(mode)) return false;
    const startedAt = begin(selectedSnapshot?.deviceName ?? null);
    if (startedAt === null) return true; // an earlier one has no answer yet, and the page says so
    setRestoring(true);
    setRestoreError(undefined);
    setRestoreSuccess(undefined);

    const endpoint = mode === 'instant' ? '/backup/restore/instant-boot' : '/backup/restore/as-vm';
    const vmSpecs = {
      memoryMb: memoryMB,
      cpuCount,
      diskSizeGb: diskGB,
    };
    // Optional Hyper-V VM after a Windows rebuild, sized from the VM Specs
    // step (the agent defaults any field left out). Hyper-V startup memory
    // must be a multiple of 2 MB (the API refuses an odd value), so an odd
    // entry is rounded down — 512 is even, so the result never drops below
    // the minimum.
    const hyperv = hypervRequested
      ? {
          vmName: hypervVmName.trim(),
          switchName: hypervSwitchName.trim() || undefined,
          memoryMb: Number.isInteger(memoryMB) && memoryMB >= 512 ? memoryMB - (memoryMB % 2) : undefined,
          cpuCount: Number.isInteger(cpuCount) && cpuCount >= 1 ? cpuCount : undefined,
        }
      : undefined;
    // The rebuild variant deliberately carries no `identity`: the server
    // always creates the recovery with a NEW machine identity.
    const payload =
      mode === 'rebuild'
        ? {
            engine: 'rebuild' as const,
            snapshotId,
            rebuildHostDeviceId,
            outputPath: outputPath.trim(),
            ...(hyperv ? { hyperv } : {}),
          }
        : {
            snapshotId,
            targetDeviceId,
            vmName,
            ...(mode === 'full'
              ? {
                  hypervisor: 'hyperv' as const,
                  vmSpecs,
                  switchName: virtualSwitch.trim() || undefined,
                }
              : {
                  vmSpecs,
                }),
          };

    const successMessage =
      mode === 'full'
        ? t('vMRestoreWizard.fullRestoreStarted')
        : mode === 'instant'
          ? t('vMRestoreWizard.instantBootStarted')
          : t('vMRestoreWizard.rebuildStarted');

    try {
      await runAction({
        request: () =>
          fetchWithAuth(endpoint, {
            method: 'POST',
            body: JSON.stringify({ ...payload, ...extras }),
          }),
        errorFallback: t('restoreWizard.startFailed'),
        successMessage,
        friendly: (code, _message, body) => friendlyRestoreError(t, code, body),
        parseSuccess: requireApiAnswer,
        suppressErrorToast: (status, code, body) => suppressUnattestedRestoreStepUpToast(status, code) || isUnknownOutcome(status, code, body),
      });
      end(startedAt);
      setRestoreSuccess(successMessage);
      return true;
    } catch (err) {
      if (err instanceof ActionError && isUnknownOutcome(err.status, err.code, err.body)) {
        // It may run: Start stays off, and an open confirmation prompt closes.
        lose(startedAt);
        showToast({ type: 'error', message: t('restoreStartUnknown.toast') });
        return true;
      }
      end(startedAt);
      // The confirmation prompt handles a step-up request.
      if (isUnattestedRestoreStepUp(err)) throw err;
      handleActionError(err, t('restoreWizard.startFailed'));
      if (err instanceof ActionError && err.status === 401) return false;
      setRestoreError(err instanceof Error ? err.message : t('restoreWizard.startFailed'));
      return false;
    } finally {
      setRestoring(false);
    }
  }, [availableModes, begin, cpuCount, diskGB, end, hypervRequested, hypervSwitchName, hypervVmName, lose, memoryMB, mode, outputPath, rebuildHostDeviceId, selectedSnapshot, snapshotId, t, targetDeviceId, virtualSwitch, vmName]);

  const { run: runWithStepUp } = unattestedStepUp;
  // One that runs, or has no answer yet: no second one is sent, and the button keeps the focus.
  const waitsForStart = restoring || unanswered !== null;
  const handleRestore = useCallback(() => {
    if (waitsForStart) return;
    // Every other failure was surfaced by submitRestore itself.
    void runWithStepUp(submitRestore).catch(() => undefined);
  }, [runWithStepUp, submitRestore, waitsForStart]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('vMRestoreWizard.loadingVmRestoreOptions')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Beta while previewed: full restore's label covers both hypervisor modes; instant boot's when it is the only one. */}
      <MaturityBadge
        feature={fullMode.available ? 'backup_vm_restore_new' : 'backup_instant_boot'}
        variant="banner"
        disclaimer={t('vMRestoreWizard.earlyAccess')}
      />
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('vMRestoreWizard.vmRestoreWizard')}</h2>
        <p className="text-sm text-muted-foreground">
          {instantMode.available
            ? t('vMRestoreWizard.restoreABackupAsAHyperVVirtual')
            : t('vMRestoreWizard.restoreABackupAsAHyperVVirtualMachine')}
        </p>
      </div>

      {linkNotFound && (
        <LinkNotFound text={t('vMRestoreWizard.linkedSnapshotNotFound')} onClose={dismissLinkNotFound} testId="vm-restore-snapshot-not-found" />
      )}
      {unattestedStepUp.prompt}
      {unanswered && !restoring && <RestoreStartUnknown start={unanswered} />}
      {restoreError && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {restoreError}
        </div>
      )}
      {restoreSuccess && (
        <div className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm text-success-ink">
          {restoreSuccess}
        </div>
      )}

      <div className="rounded-lg border bg-card p-5 shadow-xs">
        {/* Step indicators */}
        <div className="flex flex-wrap gap-2">
          {steps.map((id, index) => (
            <button
              type="button"
              key={id}
              onClick={() => setStepId(id)}
              aria-current={id === step ? 'step' : undefined}
              className={cn(
                'rounded-full border px-4 py-1.5 text-xs font-semibold uppercase tracking-wide transition-colors',
                id === step
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-muted bg-muted/30 text-muted-foreground hover:text-foreground'
              )}
            >
              {index + 1}. {t(/* i18n-dynamic */ STEP_LABELS[id])}
            </button>
          ))}
        </div>

        <div className="mt-6 space-y-6">
          {/* Select Snapshot */}
          {step === 'snapshot' && (
            <div className="space-y-4">
              <div>
                <h3 id="vm-restore-snapshots-heading" className="text-base font-semibold text-foreground">{t('vMRestoreWizard.selectBackupSnapshot')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('vMRestoreWizard.chooseTheSnapshotToRestoreAsAVirtual')} </p>
              </div>
              {snapshotsFailed ? (
                <ErrorState
                  testId="vm-restore-snapshots-error"
                  title={t('vMRestoreWizard.snapshotsLoadFailed')}
                  onRetry={() => void fetchSnapshots()}
                />
              ) : snapshots.length === 0 ? (
                <div className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
                  {unsuitableCount > 0 ? t('vMRestoreWizard.noSuitableBackup') : t('vMRestoreWizard.noSnapshotsAvailable')} </div>
              ) : (
                <>
                {deviceGroups.length > 1 && (
                  <div className="space-y-2">
                    <label htmlFor="vm-restore-device" className="block text-xs font-medium text-muted-foreground">
                      {t('restoreWizard.device')}
                    </label>
                    <select
                      id="vm-restore-device"
                      data-testid="vm-restore-device"
                      value={deviceKey}
                      onChange={(event) => {
                        const key = event.target.value;
                        setDeviceKey(key);
                        // Nothing stays chosen that the list no longer shows.
                        if (key && selectedSnapshot && snapshotDeviceKey(selectedSnapshot) !== key) setSnapshotId('');
                      }}
                      className="w-full rounded-md border bg-background px-3 py-2 text-sm md:max-w-md"
                    >
                      <option value="">{t('vMRestoreWizard.allDevices')}</option>
                      {deviceGroups.map((group) => (
                        <option key={group.key} value={group.key}>
                          {t('restoreWizard.deviceOption', { device: group.deviceName || t('restoreWizard.unknownDevice'), count: group.snapshots.length })}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div role="group" aria-labelledby="vm-restore-snapshots-heading" className="grid gap-3 md:grid-cols-2">
                  {shown.map((snap) => (
                    <button
                      data-testid="vm-restore-snapshot"
                      key={snap.id}
                      type="button"
                      disabled={isIncomplete(snap)}
                      aria-pressed={snapshotId === snap.id}
                      onClick={() => selectSnapshot(snap)}
                      className={cn(
                        'rounded-lg border p-4 text-left',
                        snapshotId === snap.id
                          ? 'border-primary bg-primary/5'
                          : 'border-muted bg-muted/20'
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
                        {snapshotTitle(snap)}
                        <SnapshotIntegrityBadge status={snap.integrityStatus} />
                      </div>
                      {isIncomplete(snap) && (
                        <div className="mt-1 text-xs text-warning-ink" data-testid="vm-incomplete-backup">
                          <strong>{t('seedRestore.partial')}</strong>
                          <p>{t('seedRestore.completeRequired')}</p>
                        </div>
                      )}
                      {snap.deviceName ? (
                        <div className="mt-1 text-xs text-muted-foreground">{snap.deviceName}</div>
                      ) : null}
                      <div className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground">
                        {snap.label && snap.createdAt && <span>{formatTime(snap.createdAt)}</span>}
                        {snap.sizeBytes != null && <span>{formatBytes(snap.sizeBytes)}</span>}
                      </div>
                      <SnapshotHardwareChips snapshot={snap} />
                    </button>
                  ))}
                </div>
                <ShowMoreSnapshots shown={shown.length} total={total} onMore={showMore} />
                </>
              )}
              {unsuitableCount > 0 && (
                <p data-testid="vm-restore-unsuitable" className="text-xs text-muted-foreground">
                  {t('vMRestoreWizard.unsuitableBackups', { count: unsuitableCount, formatted: formatNumber(unsuitableCount) })}
                  {allSnapshots.some(needsApiRestore) && (
                    <>
                      {' '}{t('vMRestoreWizard.restoredByApi')}{' '}
                      <a
                        href={`${DOCS_BASE_URL}/backup/api-reference/`}
                        target="_blank"
                        rel="noopener"
                        className="text-primary-ink underline underline-offset-2"
                      >
                        {t('vMRestoreWizard.apiDocumentation')}
                      </a>
                    </>
                  )}
                </p>
              )}
            </div>
          )}

          {/* Mode */}
          {step === 'mode' && (
            <div className="space-y-4">
              <div>
                <h3 id="vm-restore-mode-heading" className="text-base font-semibold text-foreground">{t('vMRestoreWizard.restoreMode')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('vMRestoreWizard.chooseHowTheVmWillBeCreatedFrom')} </p>
              </div>
              {availableModes.length > 0 ? (
                <RestoreModeOptions mode={mode} onSelect={setMode} hypervEngineAvailable={hypervEngineAvailable} rebuildEngineAvailable={rebuildEngineAvailable} />
              ) : fullMode.settled && instantMode.settled ? (
                <div
                  data-testid="vm-restore-no-mode"
                  className="rounded-md border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground"
                >
                  {t('vMRestoreWizard.noRestoreModeAvailable')}
                </div>
              ) : null}
              {mode === 'rebuild' && (
                <div className="space-y-4 rounded-lg border border-dashed bg-muted/20 p-4">
                  <div>
                    <h4 className="text-sm font-semibold text-foreground">{t('vMRestoreWizard.selectRebuildHost')}</h4>
                    <p className="text-xs text-muted-foreground">
                      {rebuildHostOs === 'windows'
                        ? t('vMRestoreWizard.chooseAWindowsRebuildHost')
                        : t('vMRestoreWizard.chooseALinuxDeviceWithQemuUtils')}
                    </p>
                  </div>
                  <div data-testid="vm-restore-rebuild-host-picker" data-os-filter={rebuildHostOs}>
                    <DeviceOptionPicker
                      result={rebuildHostOptions}
                      selectedIds={rebuildHostDeviceId ? [rebuildHostDeviceId] : []}
                      onSelectedIdsChange={(ids) => setRebuildHostDeviceId(ids[0] ?? '')}
                      search={rebuildHostSearch}
                      onSearchChange={setRebuildHostSearch}
                      selectionMode="single"
                    />
                  </div>
                  <div className="space-y-2">
                    <label htmlFor="rebuild-output-path" className="block text-xs font-medium text-muted-foreground">
                      {t('vMRestoreWizard.outputPath')}
                    </label>
                    <input
                      id="rebuild-output-path"
                      data-testid="vm-restore-rebuild-output-path"
                      value={outputPath}
                      onChange={(e) => setOutputPath(e.target.value)}
                      placeholder={outputPathPlaceholder}
                      className="w-full rounded-md border bg-background px-3 py-2 text-sm font-mono"
                    />
                    <p className="text-xs text-muted-foreground">{t('vMRestoreWizard.outputPathHint')}</p>
                    {outputPath.trim() && !outputPathValid && (
                      <p data-testid="vm-restore-rebuild-output-path-invalid" className="text-xs text-destructive">
                        {t('vMRestoreWizard.outputPathInvalid')}
                      </p>
                    )}
                  </div>
                  {hypervAvailable && (
                    <fieldset data-testid="vm-restore-hyperv-options" className="space-y-3 rounded-md border bg-background p-3">
                      <legend className="px-1 text-xs font-semibold text-foreground">{t('vMRestoreWizard.hypervOptional')}</legend>
                      <p className="text-xs text-muted-foreground">{t('vMRestoreWizard.hypervSpecsHint')}</p>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <label htmlFor="rebuild-hyperv-vm-name" className="text-xs font-medium text-muted-foreground">
                            {t('vMRestoreWizard.hypervVmName')}
                          </label>
                          <input
                            id="rebuild-hyperv-vm-name"
                            data-testid="vm-restore-hyperv-vm-name"
                            value={hypervVmName}
                            maxLength={100}
                            onChange={(e) => setHypervVmName(e.target.value)}
                            placeholder={t('vMRestoreWizard.hypervVmNamePlaceholder')}
                            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                          />
                        </div>
                        <div className="space-y-1">
                          <label htmlFor="rebuild-hyperv-switch" className="text-xs font-medium text-muted-foreground">
                            {t('vMRestoreWizard.hypervSwitch')}
                          </label>
                          <input
                            id="rebuild-hyperv-switch"
                            data-testid="vm-restore-hyperv-switch"
                            value={hypervSwitchName}
                            maxLength={200}
                            onChange={(e) => setHypervSwitchName(e.target.value)}
                            placeholder={t('vMRestoreWizard.hypervSwitchPlaceholder')}
                            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                          />
                        </div>
                      </div>
                      {hypervVmName.trim() && !hypervSwitchName.trim() && (
                        <p data-testid="vm-restore-hyperv-no-nic-hint" className="text-xs text-muted-foreground">
                          {t('vMRestoreWizard.hypervNoNicHint')}
                        </p>
                      )}
                    </fieldset>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Target Host (full restore / instant boot only) */}
          {step === 'target' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('vMRestoreWizard.selectTargetHost')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('vMRestoreWizard.chooseAWindowsDeviceWithHyperVTo')} </p>
              </div>
              <DeviceOptionPicker
                result={deviceOptions}
                selectedIds={targetDeviceId ? [targetDeviceId] : []}
                onSelectedIdsChange={(ids) => setTargetDeviceId(ids[0] ?? '')}
                search={deviceSearch}
                onSearchChange={setDeviceSearch}
                selectionMode="single"
              />
            </div>
          )}

          {/* VM Specs */}
          {step === 'specs' && (
            <VMRestoreSpecsStep
              memoryMB={memoryMB}
              cpuCount={cpuCount}
              diskGB={diskGB}
              source={specsSource}
              rebuild={mode === 'rebuild' ? (hypervRequested ? 'with-vm' : 'disk-only') : undefined}
              mayCreateVm={rebuildHostOs === 'windows'}
              onMemoryChange={setMemoryMB}
              onCpuChange={setCpuCount}
              onDiskChange={setDiskGB}
            />
          )}

          {/* VM Name (full restore / instant boot only) */}
          {step === 'name' && (
            <div className="space-y-4">
              <div>
                <h3 className="text-base font-semibold text-foreground">{t('vMRestoreWizard.vmIdentity')}</h3>
                <p className="text-sm text-muted-foreground">
                  {t('vMRestoreWizard.nameTheVirtualMachineAndOptionallySpecifyA')} </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <label htmlFor="vm-name" className="block text-xs font-medium text-muted-foreground">{t('vMRestoreWizard.vmName')}</label>
                  <input
                    id="vm-name"
                    value={vmName}
                    onChange={(e) => setVmName(e.target.value)}
                    placeholder={t('vMRestoreWizard.eGRestoredDbServer')}
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  />
                  {vmNameMissing ? (
                    <p className="text-xs text-muted-foreground">{t('vMRestoreWizard.enterAVmNameToContinue')}</p>
                  ) : null}
                </div>
                <div className="space-y-2">
                  <label htmlFor="vm-switch" className="block text-xs font-medium text-muted-foreground">
                    {t('vMRestoreWizard.virtualSwitch')} <span className="text-muted-foreground/60">{t('vMRestoreWizard.optional')}</span>
                  </label>
                  <input
                    id="vm-switch"
                    value={virtualSwitch}
                    onChange={(e) => setVirtualSwitch(e.target.value)}
                    placeholder={t('vMRestoreWizard.defaultSwitch')}
                    className="w-full rounded-md border bg-background px-3 py-2 text-sm"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Review */}
          {step === 'review' && mode !== null && (
            <VMRestoreConfirmStep
              snapshotLabel={selectedSnapshot && [
                snapshotTitle(selectedSnapshot),
                selectedSnapshot.label && selectedSnapshot.createdAt ? formatTime(selectedSnapshot.createdAt) : null,
                selectedSnapshot.deviceName,
              ].filter(Boolean).join(' · ')}
              hostname={mode === 'rebuild' ? selectedRebuildHost?.hostname : selectedDevice?.hostname}
              cpuCount={cpuCount}
              memoryMB={memoryMB}
              diskGB={diskGB}
              specsSuggested={specsSource === 'suggested'}
              mode={mode}
              vmName={vmName}
              outputPath={outputPath.trim()}
              hypervVmName={hypervRequested ? hypervVmName.trim() : undefined}
            />
          )}
        </div>

        {/* Navigation */}
        <div className="mt-6 flex items-center justify-between gap-3 border-t pt-4">
          <button
            type="button"
            onClick={prevStep}
            disabled={stepIndex === 0}
            className="inline-flex items-center gap-2 rounded-md border bg-card px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
          >
            <ArrowLeft className="h-4 w-4" /> {t('vMRestoreWizard.back')} </button>
          <div className="flex items-center gap-2">
            {isLastStep && permissions && !mayStart ? (
              <p data-testid="vm-restore-not-allowed" className="text-xs text-muted-foreground">{t('restoreWizard.startNotAllowed')}</p>
            ) : missing ? (
              <p data-testid="vm-restore-missing" className="text-xs text-muted-foreground">{missing}</p>
            ) : null}
            {isLastStep && vmNameMissing ? (
              <p className="text-xs text-muted-foreground">{t('vMRestoreWizard.enterAVmNameOnTheVmNameStep')}</p>
            ) : null}
            {isLastStep && !vmNameMissing && waitingForEstimate ? (
              <p role="status" data-testid="vm-restore-waiting-estimate" className="text-xs text-muted-foreground">
                {t('vMRestoreWizard.waitingForEstimate')}
              </p>
            ) : null}
            {!isLastStep ? (
              <button
                type="button"
                onClick={nextStep}
                disabled={missing !== null || (step === 'name' && vmNameMissing)}
                className="disabled:opacity-50 inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                {t('vMRestoreWizard.continue')} <ArrowRight className="h-4 w-4" />
              </button>
            ) : mode !== null && mayStart ? (
              <button
                type="button"
                onClick={handleRestore}
                // The button keeps the focus: Enter that is held down would start the next restore as soon as the first was answered.
                onKeyDown={(event) => { if (event.repeat && event.key === 'Enter') event.preventDefault(); }}
                disabled={!waitsForStart && (!canSubmit || missing !== null || waitingForEstimate)}
                aria-disabled={waitsForStart || undefined}
                aria-busy={restoring || undefined}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              >
                {restoring ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> {t('vMRestoreWizard.starting')} </>
                ) : (
                  <>
                    {mode === 'full'
                      ? t('vMRestoreWizard.startFullRestore')
                      : mode === 'instant'
                        ? t('vMRestoreWizard.startInstantBoot')
                        : t('vMRestoreWizard.startRebuild')}
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
