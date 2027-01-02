import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle,
  AlertTriangle,
  Apple,
  Package,
  ExternalLink,
  Monitor,
  Server,
  Loader2,
  RefreshCw,
  CloudDownload,
  Download,
  type LucideIcon
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  compliancePercentWithImageTerm,
  type ContainerImageComplianceTerms,
  type DevicePatchApprovalEvaluation,
  type DevicePatchEffectiveApproval,
} from '@breeze/shared';
import { useRecordFetch, useRecordOrgId } from '@/hooks/useRecordOrg';
import { useOrgStore } from '@/stores/orgStore';
import { useSwitchToOrgFirst } from '../organizations/record/useSwitchToOrgFirst';
import { usePermissions } from '@/lib/permissions';
import type { OSType } from './deviceTypes';
import PatchInstallHistory from '../patches/PatchInstallHistory';
import DeviceVendorUpdatesSection from './DeviceVendorUpdatesSection';
import BrokenInstallBanner from './BrokenInstallBanner';
import { widthPercentClass } from '@/lib/utils';
import { isDateOnly, parseDateOnly } from '@/lib/dateOnly';
import { formatDate as formatDateCentral, formatDateTime as formatDateTimeCentral } from '@/lib/dateTimeFormat';
import { runAction, ActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { agentTooOldItems, confirmHeldFor, parseHeldInstallRefusal, type HeldInstallRefusal, type HeldInstallRefusalItem } from '@/lib/api/heldVersions';
import HeldVersionDialog from './HeldVersionDialog';
import type { PatchInstallFailure } from '../patches/PatchList';
import { useDevicePatchApproval } from './useDevicePatchApproval';
import { readInstallFailure } from '../patches/patchHelpers';
import {
  INSTALL_POLL_INTERVAL_MS,
  INSTALL_POLL_MAX_DURATION_MS,
  decideInstallPoll,
  isTerminalCommandStatus,
  readAwaitingRestart,
  snapshotInstallOutcomes,
  type InstallPollDecision,
  type InstallPollState,
} from './patchInstallPolling';
import { STICKY_TABLE_HEAD } from '@/components/shared/stickyTableHead';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';

type PatchItem = {
  id?: string;
  name?: string;
  title?: string;
  kb?: string;
  kbNumber?: string;
  version?: string;
  externalId?: string;
  packageId?: string;
  description?: string;
  severity?: string;
  status?: string;
  category?: string;
  source?: string;
  releaseDate?: string;
  releasedAt?: string;
  installedAt?: string;
  requiresReboot?: boolean;
  isDownloaded?: boolean;
  approvalStatus?: string;
  // #7625: the ring-aware verdict the scheduled patch job would reach. Install
  // takes a patch it auto-approves as well as one approved by hand.
  effectiveApproval?: DevicePatchEffectiveApproval | null;
  scope?: 'machine' | 'user' | null;
  // #4223 deployment axis: the latest install attempt on this device failed.
  installFailure?: PatchInstallFailure | null;
  // #7680: the latest install attempt succeeded but needs a restart to finish;
  // the OS keeps offering the update until then, so it is still in `pending`.
  awaitingRestart?: { installedAt: string } | null;
};

type PatchPayload = {
  /** Null: the device was never scanned. */
  compliancePercent?: number | null;
  compliance?: number;
  lastPatchScanAt?: string | null;
  lastPatchScanStatus?: string | null;
  lastPatchScanUserScopeScanned?: boolean | null;
  lastPatchScanUserScopeSkipReason?: string | null;
  /** #12835: why the last scan's SYSTEM machine-scope third-party pass failed. */
  lastPatchScanThirdPartyFailure?: string | null;
  approvalEvaluation?: DevicePatchApprovalEvaluation | null;
  pending?: PatchItem[];
  pendingPatches?: PatchItem[];
  missing?: PatchItem[];
  missingPatches?: PatchItem[];
  available?: PatchItem[];
  installed?: PatchItem[];
  installedPatches?: PatchItem[];
  applied?: PatchItem[];
  patches?: PatchItem[];
  /** W06: distinct container images on the device, present only when it has any. */
  containerImages?: ContainerImageComplianceTerms;
};

function readContainerImages(value: unknown): ContainerImageComplianceTerms | null {
  if (!value || typeof value !== 'object') return null;
  const { stale, current, unknown } = value as Record<string, unknown>;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  return count(stale) && count(current) && count(unknown) ? { stale, current, unknown } : null;
}

type PatchScanResponse = {
  jobId?: string;
  queuedCommandIds?: string[];
  dispatchedCommandIds?: string[];
  pendingCommandIds?: string[];
};

type PatchInstallResponse = {
  commandId?: string;
  commandStatus?: string;
  patchCount?: number;
};

type PatchHistoryResultItem = {
  id?: string;
  installId?: string;
  name?: string;
  title?: string;
  version?: string;
  source?: string;
  externalId?: string;
  packageId?: string;
  status?: string;
  rebootRequired?: boolean;
};

type PatchHistoryEntry = {
  type?: string;
  status?: string;
  completedAt?: string;
  result?: {
    results?: PatchHistoryResultItem[];
  };
};

type PatchHistoryResponse = {
  history?: PatchHistoryEntry[];
};

type DevicePatchStatusTabProps = {
  deviceId: string;
  timezone?: string;
  osType?: OSType;
  /** The device is offline: an installation waits until it reports again. */
  offline?: boolean;
};

// Minimal shape of the resolved `patch` feature from
// GET /configuration-policies/effective/:deviceId — only the fields this tab
// needs to link to the device's assigned patch policy (#4671). See
// DeviceEffectiveConfigTab.tsx for the full effective-configuration shape.
type ResolvedPatchFeature = {
  sourceLevel?: string;
  sourcePolicyId?: string;
  sourcePolicyName?: string;
};

type EffectiveConfigPatchResponse = {
  features?: {
    patch?: ResolvedPatchFeature;
  };
};

type WordBadge = { word: string; className: string };

const categoryBadges: Record<string, WordBadge> = {
  system: { word: 'system', className: 'bg-purple-100 text-purple-700 dark:bg-purple-900/30 dark:text-purple-300' },
  security: { word: 'security', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
  application: { word: 'application', className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  homebrew: { word: 'homebrew', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  definitions: { word: 'definitions', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  driver: { word: 'driver', className: 'bg-cyan-100 text-cyan-700 dark:bg-cyan-900/30 dark:text-cyan-300' },
  feature: { word: 'feature', className: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300' }
};

const severityBadges: Record<string, WordBadge> = {
  critical: { word: 'critical', className: 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300' },
  important: { word: 'important', className: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300' },
  high: { word: 'high', className: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300' },
  moderate: { word: 'moderate', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  medium: { word: 'medium', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' },
  low: { word: 'low', className: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  unknown: { word: 'unknown', className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/30 dark:text-slate-300' }
};

const sourceBadges: Record<string, WordBadge> = {
  microsoft: { word: 'microsoft', className: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  apple: { word: 'apple', className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/30 dark:text-slate-300' },
  linux: { word: 'linux', className: 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300' },
  third_party: { word: 'third_party', className: 'bg-violet-100 text-violet-700 dark:bg-violet-900/30 dark:text-violet-300' },
  custom: { word: 'custom', className: 'bg-slate-100 text-slate-600 dark:bg-slate-900/30 dark:text-slate-400' }
};

type PatchDisplayCopy = {
  nativeIcon: LucideIcon;
  pendingNativeTitle: string;
  pendingNativeEmpty: string;
  pendingNativePrimaryColumn: string;
  pendingThirdPartyTitle: string;
  pendingThirdPartyEmpty: string;
  pendingThirdPartyPrimaryColumn: string;
  pendingThirdPartySecondaryColumn: string;
  installedNativeTitle: string;
  installedNativeEmpty: string;
  installedNativePrimaryColumn: string;
  installedThirdPartyTitle: string;
};

function getPatchDisplayCopy(osType: OSType): PatchDisplayCopy {
  switch (osType) {
    case 'windows':
      return {
        nativeIcon: Monitor,
        pendingNativeTitle: 'copy.windows.pendingNativeTitle',
        pendingNativeEmpty: 'copy.windows.pendingNativeEmpty',
        pendingNativePrimaryColumn: 'copy.windows.pendingNativePrimaryColumn',
        pendingThirdPartyTitle: 'copy.shared.pendingThirdPartyTitle',
        pendingThirdPartyEmpty: 'copy.shared.pendingThirdPartyEmpty',
        pendingThirdPartyPrimaryColumn: 'copy.shared.pendingThirdPartyPrimaryColumn',
        pendingThirdPartySecondaryColumn: 'copy.shared.pendingThirdPartySecondaryColumn',
        installedNativeTitle: 'copy.windows.installedNativeTitle',
        installedNativeEmpty: 'copy.windows.installedNativeEmpty',
        installedNativePrimaryColumn: 'copy.windows.installedNativePrimaryColumn',
        installedThirdPartyTitle: 'copy.shared.installedThirdPartyTitle'
      };
    case 'linux':
      return {
        nativeIcon: Server,
        pendingNativeTitle: 'copy.linux.pendingNativeTitle',
        pendingNativeEmpty: 'copy.linux.pendingNativeEmpty',
        pendingNativePrimaryColumn: 'copy.linux.pendingNativePrimaryColumn',
        pendingThirdPartyTitle: 'copy.shared.pendingThirdPartyTitle',
        pendingThirdPartyEmpty: 'copy.shared.pendingThirdPartyEmpty',
        pendingThirdPartyPrimaryColumn: 'copy.shared.pendingThirdPartyPrimaryColumn',
        pendingThirdPartySecondaryColumn: 'copy.shared.pendingThirdPartySecondaryColumn',
        installedNativeTitle: 'copy.linux.installedNativeTitle',
        installedNativeEmpty: 'copy.linux.installedNativeEmpty',
        installedNativePrimaryColumn: 'copy.linux.installedNativePrimaryColumn',
        installedThirdPartyTitle: 'copy.shared.installedThirdPartyTitle'
      };
    case 'macos':
    default:
      return {
        nativeIcon: Apple,
        pendingNativeTitle: 'copy.macos.pendingNativeTitle',
        pendingNativeEmpty: 'copy.macos.pendingNativeEmpty',
        pendingNativePrimaryColumn: 'copy.macos.pendingNativePrimaryColumn',
        pendingThirdPartyTitle: 'copy.macos.pendingThirdPartyTitle',
        pendingThirdPartyEmpty: 'copy.macos.pendingThirdPartyEmpty',
        pendingThirdPartyPrimaryColumn: 'copy.macos.pendingThirdPartyPrimaryColumn',
        pendingThirdPartySecondaryColumn: 'copy.macos.pendingThirdPartySecondaryColumn',
        installedNativeTitle: 'copy.macos.installedNativeTitle',
        installedNativeEmpty: 'copy.macos.installedNativeEmpty',
        installedNativePrimaryColumn: 'copy.macos.installedNativePrimaryColumn',
        installedThirdPartyTitle: 'copy.shared.installedThirdPartyTitle'
      };
  }
}

function getNativePatchSource(osType: OSType): 'microsoft' | 'apple' | 'linux' {
  if (osType === 'windows') return 'microsoft';
  if (osType === 'linux') return 'linux';
  return 'apple';
}

const PATCH_LIST_KEYS = ['pending', 'pendingPatches', 'missing', 'missingPatches', 'available', 'installed', 'installedPatches', 'applied', 'patches'] as const;

// #7637: the install poll asks the API to skip the ring-aware evaluation
// (`approvalView=0`), which comes back as null verdicts. Carry the last known
// verdicts (by patch id) and ring context forward so the badges don't flash
// the manual-only fallback mid-install. A patch first seen during the poll
// has no prior verdict and shows the fallback until the next full load.
function carryApprovalView(previous: PatchPayload | null, next: PatchPayload): PatchPayload {
  if (!previous) return next;
  const known = new Map<string, DevicePatchEffectiveApproval>();
  for (const key of PATCH_LIST_KEYS) {
    for (const patch of previous[key] ?? []) {
      if (patch.id && patch.effectiveApproval) known.set(patch.id, patch.effectiveApproval);
    }
  }
  const merged: PatchPayload = { ...next, approvalEvaluation: previous.approvalEvaluation ?? null };
  for (const key of PATCH_LIST_KEYS) {
    const list = next[key];
    if (!list) continue;
    merged[key] = list.map((patch) =>
      patch.effectiveApproval == null && patch.id && known.has(patch.id)
        ? { ...patch, effectiveApproval: known.get(patch.id) }
        : patch
    );
  }
  return merged;
}

function getNativePatchProviderLabel(osType: OSType): string {
  if (osType === 'windows') return 'Windows';
  if (osType === 'linux') return 'Linux';
  return 'Apple';
}

function readPatchIds(patches: PatchItem[]): string[] {
  const unique = new Set<string>();
  for (const patch of patches) {
    if (typeof patch.id === 'string' && patch.id.length > 0) {
      unique.add(patch.id);
    }
  }
  return [...unique];
}

// The device-patches endpoint sends approvalStatus for current payloads. Any
// explicit non-approved status blocks install controls; an absent value (older
// payloads / tests) is treated as installable.
//
// #7214 (paper cut #24): a patch whose latest install attempt failed is no
// longer meaningfully "awaiting approval" — PatchApprovalCell below already
// suppresses the "Pending Approval" badge for exactly this case (#4223), so
// the "Patch Controls" count must agree with what the row actually shows.
//
// #7625: when the ring-aware verdict is present, only a patch NOTHING will
// approve is awaiting approval — a ring auto-approved, deferred or
// policy-excluded patch is not waiting on anyone.
function isAwaitingApproval(patch: PatchItem): boolean {
  if (readInstallFailure(patch.installFailure)) return false;
  // #7680: already installed, only the restart is outstanding.
  if (readAwaitingRestart(patch.awaitingRestart)) return false;
  if (patch.effectiveApproval) return patch.effectiveApproval.state === 'needs_approval';
  return !isPatchApprovedForInstall(patch);
}

// #15995: a patch the policy leaves out is not pending work. A failed install or
// an outstanding restart is, so such a row stays in the total whatever the
// verdict says. Without a verdict every row counts.
function isExcludedFromPending(patch: PatchItem): boolean {
  if (readInstallFailure(patch.installFailure)) return false;
  if (readAwaitingRestart(patch.awaitingRestart)) return false;
  return patch.effectiveApproval?.state === 'excluded';
}

// #2727 — per-user installs are detected but not yet remediable. The agent runs
// as SYSTEM and cannot install into a logged-in user's profile, so it refuses
// these outright; queueing one would only produce a guaranteed-failed job.
function isUserScopedPatch(patch: PatchItem): boolean {
  return patch.scope === 'user';
}

// A patch is installable only if it is both approved and remediable from the
// system context. Used by every install path so the row control and the bulk
// action cannot disagree.
function isPatchInstallable(patch: PatchItem): boolean {
  return isPatchApprovedForInstall(patch) && !isUserScopedPatch(patch);
}

// Only approved pending patches may be sent to the install endpoint. Mixing in
// an unapproved id makes the server reject the whole batch with 409.
function readApprovedPatchIds(patches: PatchItem[]): string[] {
  return readPatchIds(patches.filter(isPatchInstallable));
}

function isPatchApprovedForInstall(patch: PatchItem): boolean {
  // The API sends approvalStatus for current device-patch payloads. Older or
  // test-only payloads without the field are treated as installable to preserve
  // existing behavior.
  // A patch the device's update ring approves now needs no approval by hand (#15180).
  return patch.approvalStatus == null || patch.approvalStatus === 'approved' || patch.effectiveApproval?.state === 'auto_approved';
}

const APPROVAL_BADGE_CLASS = {
  approved: 'bg-success/15 text-success border-success/30',
  pending: 'bg-warning/15 text-warning border-warning/30',
  info: 'bg-blue-500/20 text-blue-700 border-blue-500/40',
  muted: 'bg-muted text-muted-foreground border-border',
} as const;

/** `detail` is a line shown under the badge. */
type ApprovalBadge = { label: string; className: string; title?: string; detail?: string };

/** Why a version is held, for the line under the badge. */
function heldDetail(hold: NonNullable<DevicePatchEffectiveApproval['hold']>, t: TFunction): string {
  if (hold.origin === 'advisory') {
    return hold.reasonCode === 'removes_app'
      ? t('devicePatchStatusTab.approval.heldWhy.advisoryRemovesApp')
      : t('devicePatchStatusTab.approval.heldWhy.advisoryFailsToInstall');
  }
  if (hold.reasonCode === 'removes_app') return t('devicePatchStatusTab.approval.heldWhy.removesApp');
  if (hold.reasonCode === 'fails_to_install') return t('devicePatchStatusTab.approval.heldWhy.failsToInstall');
  return t('devicePatchStatusTab.approval.heldWhy.manual');
}

// #7625: badge for the ring-aware verdict. Null when the API sent none (older
// payloads, or the evaluation failed) so the caller falls back to the
// manual-only approvalStatus badge.
function getEffectiveApprovalBadge(
  patch: PatchItem,
  ringName: string | null,
  t: TFunction,
  timezone?: string
): ApprovalBadge | null {
  const effective = patch.effectiveApproval;
  if (!effective) return null;
  const ring = ringName || t('devicePatchStatusTab.approval.unnamedRing');
  switch (effective.state) {
    case 'approved':
      return { label: t('devicePatchStatusTab.approval.approved'), className: APPROVAL_BADGE_CLASS.approved, title: t('devicePatchStatusTab.approval.approvedTitle') };
    case 'auto_approved':
      return {
        label: t('devicePatchStatusTab.approval.autoApproved'),
        className: APPROVAL_BADGE_CLASS.approved,
        // Since #10249 the evaluator excludes per-user rows itself
        // (`unsupported_user_scope`), so this only fires for an older API that
        // still approves them — never promise that the run installs one.
        title: isUserScopedPatch(patch)
          ? t('devicePatchStatusTab.approval.autoApprovedUserScopeTitle', { ring })
          : t('devicePatchStatusTab.approval.autoApprovedTitle', { ring }),
      };
    case 'deferred': {
      // A person's deferral, not the ring's window: the date promises no approval.
      if (effective.reason === 'deferred_by_decision') {
        const until = effective.holdUntil ? formatDate(effective.holdUntil, timezone, '') : null;
        return until
          ? { label: t('devicePatchStatusTab.approval.decisionDeferredUntil', { date: until }), className: APPROVAL_BADGE_CLASS.info, title: t('devicePatchStatusTab.approval.decisionDeferredUntilTitle', { date: until }) }
          : { label: t('devicePatchStatusTab.approval.decisionDeferredNoDate'), className: APPROVAL_BADGE_CLASS.info, title: t('devicePatchStatusTab.approval.decisionDeferredNoDateTitle') };
      }
      if (!effective.holdUntil) {
        return { label: t('devicePatchStatusTab.approval.deferred'), className: APPROVAL_BADGE_CLASS.info, title: t('devicePatchStatusTab.approval.deferredNoDateTitle', { ring }) };
      }
      const date = formatDate(effective.holdUntil, timezone, t('recordWords.notReported'));
      return { label: t('devicePatchStatusTab.approval.deferredUntil', { date }), className: APPROVAL_BADGE_CLASS.info, title: t('devicePatchStatusTab.approval.deferredUntilTitle', { ring, date }) };
    }
    case 'excluded': {
      // A vendor lane owns this class here (spec 4.6): no policy blocked it.
      if (effective.reason === 'managed_by_vendor_updates') {
        return {
          label: t('devicePatchStatusTab.approval.managedByVendorUpdates'),
          className: APPROVAL_BADGE_CLASS.muted,
          title: t('devicePatchStatusTab.approval.managedByVendorUpdatesTitle'),
        };
      }
      // A version held for the partner (#14134): name it, with the date the hold ends when it has one.
      if (effective.reason === 'held_version') {
        const date = effective.holdUntil ? formatDate(effective.holdUntil, timezone, t('recordWords.notReported')) : null;
        const detail = effective.hold ? heldDetail(effective.hold, t) : undefined;
        // An advisory's date is its own expiry, not the end of a hold somebody set (#14627).
        if (effective.hold?.origin === 'advisory') {
          return {
            label: date
              ? t('devicePatchStatusTab.approval.advisoryUntil', { date })
              : t('devicePatchStatusTab.approval.advisory'),
            className: APPROVAL_BADGE_CLASS.muted,
            title: t('devicePatchStatusTab.approval.excludedAdvisoryTitle'),
            detail,
          };
        }
        return {
          label: date
            ? t('devicePatchStatusTab.approval.heldUntil', { date })
            : t('devicePatchStatusTab.approval.held'),
          className: APPROVAL_BADGE_CLASS.muted,
          title: t('devicePatchStatusTab.approval.excludedHeldVersionTitle'),
          detail,
        };
      }
      const title = effective.reason === 'blocked_by_source'
        ? t('devicePatchStatusTab.approval.excludedSourceTitle')
        : effective.reason === 'blocked_by_app_rule'
          ? t('devicePatchStatusTab.approval.excludedAppRuleTitle')
        : effective.reason === 'blocked_by_feature_update_policy'
          ? t('devicePatchStatusTab.approval.excludedFeatureUpdateTitle', { ring })
          : effective.reason === 'ring_reference_invalid'
            ? t('devicePatchStatusTab.approval.excludedRingReferenceTitle')
          : effective.reason === 'unsupported_user_scope'
            ? t('devicePatchStatusTab.approval.excludedUserScopeTitle')
            : effective.reason === 'explicitly_declined'
              ? t('devicePatchStatusTab.approval.excludedDeclinedTitle')
              : t('devicePatchStatusTab.approval.excludedCategoryTitle', { ring });
      return { label: t('devicePatchStatusTab.approval.excluded'), className: APPROVAL_BADGE_CLASS.muted, title };
    }
    case 'needs_approval':
    default:
      return {
        label: t('devicePatchStatusTab.approval.pending'),
        className: APPROVAL_BADGE_CLASS.pending,
        // The Install gate counts a manual approval for ANY ring (tracked
        // follow-up), the evaluator only this device's ring — so the row's
        // Install button can be enabled under this badge. Explain why.
        // A row waiting for its device's next scan says so even with a manual
        // approval: scheduled installs may be waiting for that scan.
        title: effective.reason === 'awaiting_device_report'
          ? t('devicePatchStatusTab.approval.needsApprovalDeviceReportTitle')
          : patch.approvalStatus === 'approved'
            ? t('devicePatchStatusTab.approval.otherRingApprovalTitle', { ring })
            : effective.reason === 'no_ring_resolved'
              ? t('devicePatchStatusTab.approval.needsApprovalNoRingTitle')
              : t('devicePatchStatusTab.approval.needsApprovalRingTitle', { ring }),
      };
  }
}

function getApprovalBadge(patch: PatchItem, t: TFunction): ApprovalBadge {
  switch ((patch.approvalStatus ?? 'approved').toLowerCase()) {
    case 'approved':
      return { label: t('devicePatchStatusTab.approval.approved'), className: 'bg-success/15 text-success border-success/30' };
    case 'declined':
      return { label: t('recordWords.patchApproval.declined'), className: 'bg-destructive/15 text-destructive border-destructive/30' };
    case 'deferred':
      return { label: t('devicePatchStatusTab.approval.deferred'), className: 'bg-blue-500/20 text-blue-700 border-blue-500/40' };
    case 'pending':
    default:
      return { label: t('devicePatchStatusTab.approval.pending'), className: 'bg-warning/15 text-warning border-warning/30' };
  }
}

// #4223: approval and deployment are separate axes. When the latest install
// attempt on this device failed (e.g. the agent's battery preflight), show the
// failure and its reason; "Pending Approval" is provably stale at that point
// (ring auto-approval is evaluated at dispatch and never persisted), so it is
// suppressed while any real persisted approval state stays visible.
function PatchApprovalCell({ patch, timezone, ringName }: { patch: PatchItem; timezone?: string; ringName: string | null }) {
  const { t } = useTranslation('devices');
  const approvalBadge = getEffectiveApprovalBadge(patch, ringName, t, timezone) ?? getApprovalBadge(patch, t);
  const badgeEl = (
    <span
      data-testid={`device-patch-${patch.id}-approval`}
      title={approvalBadge.title}
      className={`inline-flex w-fit items-center whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${approvalBadge.className}`}
    >
      {approvalBadge.label}
    </span>
  );
  const approvalEl = approvalBadge.detail ? (
    <div className="flex max-w-xs flex-col gap-1">
      {badgeEl}
      <span className="text-xs text-muted-foreground" data-testid={`device-patch-${patch.id}-approval-detail`}>{approvalBadge.detail}</span>
    </div>
  ) : badgeEl;
  const isPendingApproval = patch.effectiveApproval
    ? patch.effectiveApproval.state === 'needs_approval'
    : (patch.approvalStatus ?? 'approved').toLowerCase() === 'pending';
  const failure = readInstallFailure(patch.installFailure);
  const awaitingRestart = failure ? undefined : readAwaitingRestart(patch.awaitingRestart);
  // #7680: installed, but the OS keeps offering it until the device restarts.
  if (awaitingRestart) {
    return (
      <div className="flex max-w-xs flex-col gap-1">
        <span
          data-testid={`device-patch-${patch.id}-awaiting-restart`}
          title={t('devicePatchStatusTab.awaitingRestart.installedAt', { when: formatDateTime(awaitingRestart.installedAt, timezone, t('recordWords.never')) })}
          className="inline-flex w-fit items-center gap-1 whitespace-nowrap rounded-full border border-success/30 bg-success/15 px-2.5 py-1 text-xs font-medium text-success"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('devicePatchStatusTab.awaitingRestart.badge')}
        </span>
        {!isPendingApproval && approvalEl}
      </div>
    );
  }
  if (!failure) return approvalEl;

  const reason = failure.error?.trim() || t('devicePatchStatusTab.installFailure.noReason');
  return (
    <div className="flex max-w-xs flex-col gap-1">
      <span
        data-testid={`device-patch-${patch.id}-install-failed`}
        title={t('devicePatchStatusTab.installFailure.failedAt', { when: formatDateTime(failure.failedAt, timezone, t('recordWords.never')) })}
        className="inline-flex w-fit items-center gap-1 whitespace-nowrap rounded-full border border-destructive/30 bg-destructive/15 px-2.5 py-1 text-xs font-medium text-destructive"
      >
        <AlertTriangle className="h-3.5 w-3.5" />
        {t('devicePatchStatusTab.installFailure.badge')}
      </span>
      <span className="break-words text-xs text-muted-foreground">{reason}</span>
      {!isPendingApproval && approvalEl}
    </div>
  );
}

function getCategoryBadge(patch: PatchItem, osType: OSType, t: TFunction): { label: string; className: string } | null {
  const badge = categoryBadgeOf(patch, osType);
  return badge && { label: badge.word === 'homebrew' ? 'Homebrew' : t(/* i18n-dynamic */ `recordWords.patchCategory.${badge.word}`), className: badge.className };
}

function categoryBadgeOf(patch: PatchItem, osType: OSType): WordBadge | null {
  const name = (patch.name || patch.title || '').toLowerCase();
  const category = (patch.category || '').toLowerCase();

  if (category === 'homebrew-cask') {
    return categoryBadges.homebrew;
  }

  if (categoryBadges[category]) {
    return categoryBadges[category];
  }

  if (osType === 'macos') {
    if (name.startsWith('macos') || name.startsWith('mac os')) {
      return categoryBadges.system;
    }
    if (name.includes('security') || name.includes('xprotect') || name.includes('gatekeeper') || name.includes('mrt')) {
      return categoryBadges.security;
    }
  }

  if (osType === 'windows') {
    if (name.includes('security intelligence')) {
      return categoryBadges.definitions;
    }
    if (name.includes('driver')) {
      return categoryBadges.driver;
    }
    if (name.includes('security update') || name.includes('cumulative update')) {
      return categoryBadges.security;
    }
  }

  return null;
}

function isApplePatch(patch: PatchItem) {
  const source = (patch.source || '').toLowerCase();
  const category = (patch.category || '').toLowerCase();
  const name = (patch.name || patch.title || '').toLowerCase();

  if (category === 'homebrew' || category === 'homebrew-cask') {
    return false;
  }

  if (source === 'apple') {
    return true;
  }
  if (source === 'microsoft' || source === 'linux' || source === 'third_party' || source === 'custom') {
    return false;
  }

  return category === 'system' ||
    category === 'security' ||
    category === 'application' ||
    name.startsWith('macos') ||
    name.startsWith('mac os') ||
    name.includes('xprotect') ||
    name.includes('gatekeeper') ||
    name.includes('rosetta');
}

function isWindowsPatch(patch: PatchItem) {
  const source = (patch.source || '').toLowerCase();
  const category = (patch.category || '').toLowerCase();
  const name = (patch.name || patch.title || '').toLowerCase();

  if (source === 'microsoft') {
    return true;
  }
  if (source === 'apple' || source === 'linux' || source === 'third_party' || source === 'custom') {
    return false;
  }

  if (category === 'security' || category === 'definitions' || category === 'driver' || category === 'feature' || category === 'system') {
    return true;
  }

  return name.includes('windows') ||
    name.includes('cumulative update') ||
    name.includes('security intelligence update') ||
    /kb\d{4,8}/i.test(name);
}

function isLinuxPatch(patch: PatchItem) {
  const source = (patch.source || '').toLowerCase();
  const category = (patch.category || '').toLowerCase();

  if (source === 'linux') {
    return true;
  }
  if (source === 'apple' || source === 'microsoft' || source === 'third_party' || source === 'custom') {
    return false;
  }

  return category === 'system' || category === 'security';
}

function isNativePatchForOs(patch: PatchItem, osType: OSType) {
  if (osType === 'windows') return isWindowsPatch(patch);
  if (osType === 'linux') return isLinuxPatch(patch);
  return isApplePatch(patch);
}

/** Repeats a refused install with the confirmed versions, without the patches no confirmation lets through. */
type HeldResend = (confirmHeld: Array<{ patchId: string; version: string }>, leaveOut: string[]) => void;

/** The 409 bodies the held-version confirm flow answers itself (so runAction does not toast them). */
function isHeldInstallRefusal(status: number, _code: string | undefined, body?: unknown): boolean {
  return status === 409 && parseHeldInstallRefusal(body) !== null;
}

function formatDate(value: string | undefined, timezone: string | undefined, fallback: string) {
  if (!value) return fallback;
  // A bare YYYY-MM-DD is a calendar date: no zone conversion (would shift it a day).
  return formatDateCentral(parseDateOnly(value), { timeZone: isDateOnly(value) ? undefined : timezone, fallback: value });
}

function formatDateTime(value: string | null | undefined, timezone: string | undefined, fallback: string) {
  if (!value) return fallback;
  return formatDateTimeCentral(value, {
    timeZone: timezone,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function normalizePatchName(patch: PatchItem, t: TFunction) {
  return patch.title || patch.name || patch.kb || patch.kbNumber || t('recordWords.patch.unnamed');
}

function isInstalledResultStatus(status?: string) {
  const normalized = (status || '').toLowerCase();
  return normalized === 'installed' || normalized === 'success' || normalized === 'completed';
}

function isLinuxInstallResult(patch: PatchHistoryResultItem) {
  const source = (patch.source || '').toLowerCase();
  const installId = (patch.installId || '').toLowerCase();
  const externalId = (patch.externalId || '').toLowerCase();
  const packageId = (patch.packageId || '').toLowerCase();

  return source === 'linux' ||
    installId.startsWith('apt:') ||
    installId.startsWith('yum:') ||
    externalId.startsWith('apt:') ||
    externalId.startsWith('yum:') ||
    packageId.startsWith('apt:') ||
    packageId.startsWith('yum:');
}

function sortPatchItemsByInstalledAtDesc(patches: PatchItem[]): PatchItem[] {
  return [...patches].sort((a, b) => {
    const aTime = a.installedAt ? new Date(a.installedAt).getTime() : 0;
    const bTime = b.installedAt ? new Date(b.installedAt).getTime() : 0;
    return (Number.isNaN(bTime) ? 0 : bTime) - (Number.isNaN(aTime) ? 0 : aTime);
  });
}

function recentLinuxInstallsFromHistory(history: PatchHistoryEntry[]): PatchItem[] {
  const installs: PatchItem[] = [];
  const seen = new Set<string>();

  for (const entry of history) {
    if ((entry.status || '').toLowerCase() !== 'completed') {
      continue;
    }
    const results = entry.result?.results ?? [];
    for (const patch of results) {
      if (!isInstalledResultStatus(patch.status) || !isLinuxInstallResult(patch)) {
        continue;
      }

      const installed: PatchItem = {
        id: patch.id ?? patch.installId ?? patch.externalId ?? patch.packageId,
        title: patch.title ?? patch.name ?? patch.packageId ?? patch.installId ?? patch.externalId,
        name: patch.name ?? patch.title ?? patch.packageId ?? patch.installId ?? patch.externalId,
        version: patch.version,
        source: 'linux',
        status: 'installed',
        externalId: patch.externalId,
        packageId: patch.packageId,
        category: 'system',
        installedAt: entry.completedAt,
        requiresReboot: patch.rebootRequired,
      };
      const key = [
        installed.id,
        installed.externalId,
        installed.packageId,
        installed.name,
        installed.installedAt,
      ].filter(Boolean).join('|');
      if (!seen.has(key)) {
        seen.add(key);
        installs.push(installed);
      }
    }
  }

  return sortPatchItemsByInstalledAtDesc(installs);
}

function getSeverityBadge(severity: string | undefined, t: TFunction) {
  const normalized = (severity || '').trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === 'unknown') return null;

  if (severityBadges[normalized]) {
    return { label: t(/* i18n-dynamic */ `recordWords.severity.${normalized}`), className: severityBadges[normalized].className };
  }

  return {
    label: normalized.charAt(0).toUpperCase() + normalized.slice(1),
    className: 'bg-slate-100 text-slate-700 dark:bg-slate-900/30 dark:text-slate-300'
  };
}

function getKbLabel(patch: PatchItem): string | null {
  // Check explicit kbNumber field first (agent sends this)
  const explicitKbNumber = (patch.kbNumber || '').trim();
  if (explicitKbNumber) {
    return explicitKbNumber.toUpperCase().startsWith('KB') ? explicitKbNumber.toUpperCase() : `KB${explicitKbNumber}`;
  }

  const explicitKb = (patch.kb || '').trim();
  if (explicitKb) {
    return explicitKb.toUpperCase().startsWith('KB') ? explicitKb.toUpperCase() : `KB${explicitKb}`;
  }

  // Try to extract from externalId (agent maps kbNumber to externalId)
  const extId = (patch.externalId || '').trim();
  if (extId && /^kb\d{4,8}$/i.test(extId)) {
    return extId.toUpperCase();
  }

  const name = patch.title || patch.name || '';
  const match = name.match(/kb\d{4,8}/i);
  return match ? match[0].toUpperCase() : null;
}

function getSourceBadge(patch: PatchItem, t: TFunction): { label: string; className: string } | null {
  const source = (patch.source || '').toLowerCase();
  const category = (patch.category || '').toLowerCase();
  const externalId = (patch.externalId || '').toLowerCase();

  // Detect winget from externalId pattern (e.g. "winget:Publisher.App:1.0")
  if (externalId.startsWith('winget:')) {
    return { label: 'winget', className: 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-300' };
  }

  // Detect chocolatey from externalId
  if (externalId.startsWith('chocolatey:')) {
    return { label: 'choco', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' };
  }

  // Homebrew categories
  if (category === 'homebrew' || category === 'homebrew-cask') {
    return { label: 'brew', className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300' };
  }

  if (sourceBadges[source]) {
    const { word, className } = sourceBadges[source];
    const product = ({ microsoft: 'WU', apple: 'Apple', linux: 'Pkg' } as Record<string, string>)[word];
    return { label: product ?? t(/* i18n-dynamic */ `recordWords.patchSource.${word}`), className };
  }

  return null;
}

function getReleaseLabel(patch: PatchItem, t: TFunction, timezone?: string): string | null {
  const value = patch.releaseDate || patch.releasedAt;
  if (!value) return null;
  const formatted = formatDate(value, timezone, '');
  return formatted ? t('devicePatchStatusTab.released', { date: formatted }) : null;
}

function getInstalledVersionFromDescription(description?: string): string | null {
  if (!description) return null;
  const match = description.match(/^installed:\s*(.+)$/i);
  if (!match || !match[1]) return null;
  return match[1].trim() || null;
}

function getAvailableVersionFromExternalId(externalId?: string): string | null {
  if (!externalId) return null;
  const parts = externalId.split(':');
  if (parts.length < 3) return null;
  const candidate = parts[parts.length - 1]?.trim();
  if (!candidate || candidate === 'latest') return null;
  if (!/[0-9]/.test(candidate)) return null;
  return candidate;
}

function getHomebrewPendingDetails(patch: PatchItem, osType: OSType, t: TFunction) {
  if (osType !== 'macos') return null;

  const category = (patch.category || '').toLowerCase();
  const source = (patch.source || '').toLowerCase();
  const installedVersion = getInstalledVersionFromDescription(patch.description);
  const availableVersion = getAvailableVersionFromExternalId(patch.externalId);
  const brewLike = category === 'homebrew' ||
    category === 'homebrew-cask' ||
    source === 'third_party' ||
    !!installedVersion;

  if (!brewLike) return null;

  const packageType = category === 'homebrew-cask'
    ? 'Cask'
    : category === 'homebrew'
      ? 'Formula'
      : 'Homebrew';

  const versionLabel = installedVersion && availableVersion
    ? t('recordWords.patch.installedTo', { from: installedVersion, to: availableVersion })
    : installedVersion
      ? t('recordWords.patch.installedVersion', { version: installedVersion })
      : availableVersion
        ? t('recordWords.patch.availableVersion', { version: availableVersion })
        : null;

  return { packageType, versionLabel };
}

function getHomebrewUrl(patch: PatchItem, osType: OSType): string | null {
  const category = (patch.category || '').toLowerCase();
  const source = (patch.source || '').toLowerCase();
  const brewLikeCategory = category === 'homebrew' || category === 'homebrew-cask';
  const brewLikeSource = osType === 'macos' && source === 'third_party';

  if (!brewLikeCategory && !brewLikeSource) {
    return null;
  }

  const name = patch.name || patch.title || '';
  if (!name) return null;

  // Handle tap packages like "mongodb/brew/mongodb-community@7.0"
  // Extract just the package name after the last slash
  const packageName = name.includes('/') ? name.split('/').pop() : name;
  if (!packageName) return null;

  // Remove version suffix like "@7.0" for the URL
  const baseName = packageName.split('@')[0];

  const baseUrl = category === 'homebrew-cask'
    ? 'https://formulae.brew.sh/cask/'
    : 'https://formulae.brew.sh/formula/';

  return `${baseUrl}${baseName}`;
}

// Post-install poll timing and stop rules live in ./patchInstallPolling (#10250).
// Consecutive failed patch-status reads (one per 5 s tick) before the poll
// gives up and says so, instead of spinning to the 30-minute cap.
const INSTALL_POLL_MAX_FETCH_FAILURES = 6;
const RECENT_LINUX_INSTALL_DAYS = 7;

function readPendingList(data: PatchPayload | null): PatchItem[] | null {
  if (!data) return null;
  for (const list of [data.pending, data.pendingPatches, data.available]) {
    if (Array.isArray(list)) return list;
  }
  return null;
}
const RECENT_LINUX_INSTALL_HISTORY_LIMIT = 100;
const RECENT_LINUX_INSTALL_WINDOW_MS = RECENT_LINUX_INSTALL_DAYS * 24 * 60 * 60 * 1000;

export default function DevicePatchStatusTab({ deviceId, timezone, osType, offline = false }: DevicePatchStatusTabProps) {
  const fetchWithAuth = useRecordFetch();
  // The Patches page follows the header, which can stand on another organization than this device.
  const recordOrgId = useRecordOrgId();
  const recordOrgName = useOrgStore((state) => state.organizations.find((org) => org.id === recordOrgId)?.name);
  const switchToOrgFirst = useSwitchToOrgFirst(recordOrgId ?? '', recordOrgName);
  const { can, permissions } = usePermissions();
  const { t } = useTranslation('devices');
  const [payload, setPayload] = useState<PatchPayload | null>(null);
  const [recentLinuxInstalls, setRecentLinuxInstalls] = useState<PatchItem[]>([]);
  const [hideExcluded, setHideExcluded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [siteTimezone, setSiteTimezone] = useState<string | undefined>(timezone);
  const [controlAction, setControlAction] = useState<
    'install-native' | 'scan-native' | 'scan-third-party' | 'install-third-party' | null
  >(null);
  const [controlNotice, setControlNotice] = useState<{ kind: 'success' | 'error' | 'info'; message: string; testId?: string } | null>(null);
  // #14134: an install the server refused because a version of the package is held. Confirming
  // repeats the same request with `confirmHeld`; the refusal names exactly what to confirm.
  const [heldPrompt, setHeldPrompt] = useState<{ refusal: HeldInstallRefusal; resend: HeldResend } | null>(null);

  // The device's assigned patch policy (if any), for the "Managed by policy"
  // deep link (#4671) — resolved separately from `/devices/:id/patches`
  // because that endpoint carries no policy/job reference at all.
  const [patchPolicyLink, setPatchPolicyLink] = useState<{ policyId: string; policyName: string } | null>(null);

  // Track per-patch install in progress: patchId -> true
  const [installingPatchIds, setInstallingPatchIds] = useState<Set<string>>(new Set());

  // Pending confirmation for the destructive batch-install controls. Installing
  // patches is destructive (queues installs that may reboot the device), so it
  // must be confirmed before firing rather than firing on a single click.
  const [pendingInstall, setPendingInstall] = useState<
    | { action: 'install-native' | 'install-third-party'; patchIds: string[]; label: string }
    | { action: 'one'; patchId: string; patchName: string }
    | null
  >(null);

  // Where the focus goes when a question closes: the button that asked, else its table's heading.
  const notePressedButton = useDialogReturnFocus(pendingInstall !== null, pendingInstall !== null || heldPrompt !== null);

  // Track polling state after install
  const [isPolling, setIsPolling] = useState(false);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Which patches the running poll is waiting on, and its settle window.
  const pollStateRef = useRef<InstallPollState | null>(null);
  // Bumped on every new poll so a tick still awaiting a response from an
  // earlier poll cannot stop (or report on) the one that replaced it.
  const pollGenerationRef = useRef(0);
  const pollTickInFlightRef = useRef(false);
  const recentLinuxInstallsRequestRef = useRef(0);

  // Use provided timezone, fetched siteTimezone, or browser default
  const effectiveTimezone = timezone ?? siteTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const normalizedOsType: OSType = osType ?? 'macos';

  // `skipApprovalView` is for the install poller only (#7637): the API skips
  // the ring-aware evaluation, and the last known badges are carried forward.
  const fetchPatchStatus = useCallback(async (silent = false, skipApprovalView = false) => {
    if (!silent) {
      setLoading(true);
    }
    setError(undefined);
    try {
      const url = skipApprovalView ? `/devices/${deviceId}/patches?approvalView=0` : `/devices/${deviceId}/patches`;
      const response = await fetchWithAuth(url);
      if (!response.ok) throw new Error('Failed to fetch patch status');
      const json = await response.json();
      const data = json?.data ?? json;
      if (skipApprovalView) {
        setPayload((previous) => carryApprovalView(previous, data));
      } else {
        setPayload(data);
      }
      if (json?.timezone || json?.siteTimezone) {
        setSiteTimezone(json.timezone ?? json.siteTimezone);
      }
      return data as PatchPayload;
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : 'Failed to fetch patch status');
      }
      return null;
    } finally {
      if (!silent) {
        setLoading(false);
      }
    }
  }, [deviceId]);

  useEffect(() => {
    fetchPatchStatus();
  }, [fetchPatchStatus]);

  // Resolve the device's effective patch policy so the tab can link straight
  // to it instead of making a tech search for it (#4671, split from #4280).
  // Best-effort: a failure here should not block the patch status view, so
  // the link is just left absent -- but any absent-vs-not-yet-loaded state is
  // still reset (not left stale) and logged, matching the sibling
  // fetchRecentLinuxInstalls pattern in this file.
  const fetchPatchPolicyLink = useCallback(async () => {
    try {
      const response = await fetchWithAuth(`/configuration-policies/effective/${deviceId}`);
      if (!response.ok) {
        console.error(`[DevicePatchStatusTab] Failed to fetch effective patch policy: ${response.status} ${response.statusText}`);
        setPatchPolicyLink(null);
        return;
      }
      const json: EffectiveConfigPatchResponse = await response.json();
      const patchFeature = json?.features?.patch;
      if (patchFeature && patchFeature.sourceLevel !== 'default' && patchFeature.sourcePolicyId) {
        setPatchPolicyLink({
          policyId: patchFeature.sourcePolicyId,
          policyName: patchFeature.sourcePolicyName ?? patchFeature.sourcePolicyId
        });
      } else {
        setPatchPolicyLink(null);
      }
    } catch (err) {
      console.error('[DevicePatchStatusTab] Failed to fetch patch policy link:', err);
      setPatchPolicyLink(null);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchPatchPolicyLink();
  }, [fetchPatchPolicyLink]);

  const fetchRecentLinuxInstalls = useCallback(async (clear = false) => {
    if (normalizedOsType !== 'linux') {
      recentLinuxInstallsRequestRef.current += 1;
      setRecentLinuxInstalls([]);
      return [];
    }

    const requestId = recentLinuxInstallsRequestRef.current + 1;
    recentLinuxInstallsRequestRef.current = requestId;

    if (clear) {
      setRecentLinuxInstalls([]);
    }

    try {
      const completedAfter = new Date(Date.now() - RECENT_LINUX_INSTALL_WINDOW_MS).toISOString();
      const params = new URLSearchParams({
        limit: String(RECENT_LINUX_INSTALL_HISTORY_LIMIT),
        offset: '0',
        type: 'install',
        status: 'completed',
        completedAfter,
      });
      const response = await fetchWithAuth(`/devices/${deviceId}/patches/history?${params.toString()}`);
      if (!response.ok) {
        if (recentLinuxInstallsRequestRef.current === requestId) {
          setRecentLinuxInstalls([]);
        }
        return [];
      }
      const json = await response.json() as PatchHistoryResponse;
      const installs = recentLinuxInstallsFromHistory(json.history ?? []);
      if (recentLinuxInstallsRequestRef.current === requestId) {
        setRecentLinuxInstalls(installs);
      }
      return installs;
    } catch {
      if (recentLinuxInstallsRequestRef.current === requestId) {
        setRecentLinuxInstalls([]);
      }
      return [];
    }
  }, [deviceId, normalizedOsType]);

  useEffect(() => {
    void fetchRecentLinuxInstalls(true);
  }, [fetchRecentLinuxInstalls]);

  const refreshPatchView = useCallback(async (silent = false) => {
    const data = await fetchPatchStatus(silent);
    await fetchRecentLinuxInstalls(false);
    return data;
  }, [fetchPatchStatus, fetchRecentLinuxInstalls]);

  const { approveAction, approvalDialog } = useDevicePatchApproval({
    evaluation: payload?.approvalEvaluation ?? null,
    canRun: permissions === undefined || can('devices', 'execute'),
    onDecided: () => refreshPatchView(true),
  });

  // Clean up polling on unmount
  useEffect(() => {
    return () => {
      pollGenerationRef.current += 1;
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const displayCopy = useMemo(() => getPatchDisplayCopy(normalizedOsType), [normalizedOsType]);
  const NativeIcon = displayCopy.nativeIcon;
  const nativeSource = useMemo(() => getNativePatchSource(normalizedOsType), [normalizedOsType]);
  const nativeProviderLabel = useMemo(() => getNativePatchProviderLabel(normalizedOsType), [normalizedOsType]);

  const { pendingNative, pendingOther, installedNative, installedThirdParty, compliancePercent, containerImages } = useMemo(() => {
    const data = payload ?? {};
    const pendingList = data.pending ?? data.pendingPatches ?? data.available ?? [];
    const installedList = data.installed ?? data.installedPatches ?? data.applied ?? [];
    const patches = data.patches ?? [];

    const inferredPending = pendingList.length > 0
      ? pendingList
      : patches.filter(patch => (patch.status || '').toLowerCase() === 'pending' || (patch.status || '').toLowerCase() === 'available');
    const inferredInstalled = installedList.length > 0
      ? installedList
      : patches.filter(patch => (patch.status || '').toLowerCase() === 'installed');

    const nativePending = inferredPending.filter(patch => isNativePatchForOs(patch, normalizedOsType));
    const otherPending = inferredPending.filter(patch => !isNativePatchForOs(patch, normalizedOsType));

    const effectiveInstalled = normalizedOsType === 'linux'
      ? inferredInstalled.filter(patch => !isLinuxPatch(patch))
      : inferredInstalled;
    const nativeInstalled = normalizedOsType === 'linux'
      ? []
      : effectiveInstalled.filter(patch => isNativePatchForOs(patch, normalizedOsType));
    const thirdPartyInstalled = effectiveInstalled.filter(patch => !isNativePatchForOs(patch, normalizedOsType));

    // W06: the same shared arithmetic as the API — a stale image is one more
    // pending item, a current image one more installed item; unknowns are only
    // shown as coverage. No `containerImages` → exactly the old number.
    const images = readContainerImages(data.containerImages);
    const total = inferredPending.length + effectiveInstalled.length;
    const computedCompliance = compliancePercentWithImageTerm(effectiveInstalled.length, total, images);
    const compliance = data.compliancePercent === null ? null : normalizedOsType === 'linux'
      ? computedCompliance
      : data.compliancePercent ?? data.compliance ?? computedCompliance;

    return {
      pendingNative: nativePending,
      pendingOther: otherPending,
      installedNative: nativeInstalled,
      installedThirdParty: thirdPartyInstalled,
      compliancePercent: compliance,
      containerImages: images
    };
  }, [payload, normalizedOsType]);

  // Only approved pending patches are eligible for the batch install buttons;
  // sending an unapproved id would make the server 409 the entire batch.
  const nativePendingIds = useMemo(() => readApprovedPatchIds(pendingNative), [pendingNative]);
  const thirdPartyPendingIds = useMemo(() => readApprovedPatchIds(pendingOther), [pendingOther]);
  const nativeAwaitingApproval = useMemo(() => pendingNative.filter(isAwaitingApproval).length, [pendingNative]);
  const thirdPartyAwaitingApproval = useMemo(() => pendingOther.filter(isAwaitingApproval).length, [pendingOther]);
  const nativeExcluded = useMemo(() => pendingNative.filter(isExcludedFromPending).length, [pendingNative]);
  const thirdPartyExcluded = useMemo(() => pendingOther.filter(isExcludedFromPending).length, [pendingOther]);
  const excludedCount = nativeExcluded + thirdPartyExcluded;
  const listedNative = hideExcluded ? pendingNative.filter(patch => !isExcludedFromPending(patch)) : pendingNative;
  const listedOther = hideExcluded ? pendingOther.filter(patch => !isExcludedFromPending(patch)) : pendingOther;
  const excludedLabel = (count: number): string => (hideExcluded
    ? t('devicePatchStatusTab.compliance.excludedHidden', { count })
    : t('devicePatchStatusTab.compliance.excluded', { count }));
  const displayedInstalledNative = normalizedOsType === 'linux' ? recentLinuxInstalls : installedNative;
  const lastPatchScanLabel = formatDateTime(payload?.lastPatchScanAt, effectiveTimezone, t('recordWords.never'));
  /** In words what the server says of the last scan: the state of its command (`device_commands.status`). */
  const scanStateText = (status: string | null | undefined): string | null => {
    switch (status) {
      case 'pending': return t('devicePatchStatusTab.controls.scanState.waiting');
      case 'sent': return t('devicePatchStatusTab.controls.scanState.running');
      case 'completed': return t('devicePatchStatusTab.controls.scanState.completed');
      case 'failed': return t('devicePatchStatusTab.controls.scanState.failed');
      case 'cancelled': return t('devicePatchStatusTab.controls.scanState.cancelled');
      case 'timeout': return t('devicePatchStatusTab.controls.scanState.timeout');
      default: return null;
    }
  };
  const lastPatchScanStatus = scanStateText(payload?.lastPatchScanStatus);
  // Only surface the "not scanned" note when the agent explicitly reported false —
  // null/undefined means the field isn't present (older agent, non-Windows device,
  // or no winget provider), which is not the same as "we tried and failed".
  // #12835: when the machine-scope third-party pass itself failed, the per-user
  // pass never ran for that reason, so the "no interactive user session" note
  // would name the wrong cause. The scan-failure warning replaces it.
  const thirdPartyScanFailure = payload?.lastPatchScanThirdPartyFailure?.trim() || null;
  const userScopeNotScanned = payload?.lastPatchScanUserScopeScanned === false && !thirdPartyScanFailure;
  const thirdPartyScanFailureNotice = thirdPartyScanFailure ? (
    <p data-testid="device-patch-third-party-scan-failed" className="text-sm text-amber-700 dark:text-amber-400">
      {t('devicePatchStatusTab.thirdPartyScanFailed', { reason: thirdPartyScanFailure })}
    </p>
  ) : null;
  // #7625: which update ring the per-patch approval states were evaluated against.
  const approvalEvaluation = payload?.approvalEvaluation ?? null;
  // UX only; the scan and install routes re-check. An unknown list is left to them.
  const canRunPatches = permissions === undefined || can('devices', 'execute');
  const approvalRingName = approvalEvaluation?.ring
    ? approvalEvaluation.ring.name || t('devicePatchStatusTab.approval.unnamedRing')
    : null;
  const installTitleFor = (patch: PatchItem, patchName: string, isApproved: boolean): string => {
    if (isUserScopedPatch(patch)) return t('devicePatchStatusTab.installPatchUserScopeTitle', { name: patchName });
    if (isApproved) return t('devicePatchStatusTab.installPatchTitle', { name: patchName });
    // The ring approves it when its deferral window ends; installing it before
    // that needs a manual approval.
    if (patch.effectiveApproval?.state === 'deferred' && patch.effectiveApproval.reason !== 'deferred_by_decision') {
      return t('devicePatchStatusTab.installPatchRingManagedTitle', {
        name: patchName,
        ring: approvalRingName ?? t('devicePatchStatusTab.approval.unnamedRing'),
      });
    }
    return t('devicePatchStatusTab.installPatchNotApprovedTitle', { name: patchName });
  };

  // -------------------------------------------------------------------------
  // Post-install polling (#10250): poll every 5 s until every targeted patch
  // has an outcome (left the pending list, or gained a new failure / restart
  // marker), the install command is abandoned, or the settle window after the
  // command finished runs out. Stop rules: ./patchInstallPolling.
  // -------------------------------------------------------------------------
  const startInstallPolling = useCallback((target: {
    patchIds: string[];
    commandId?: string;
    pending: PatchItem[];
  }) => {
    // Stop any existing poll
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
    }

    const generation = ++pollGenerationRef.current;
    const isCurrent = () => generation === pollGenerationRef.current;
    const commandId = target.commandId;
    let commandStatus: string | null = null;
    let commandStatusWarned = false;
    let consecutiveFetchFailures = 0;

    pollStateRef.current = {
      startedAt: Date.now(),
      patchIds: target.patchIds,
      baseline: snapshotInstallOutcomes(target.pending, target.patchIds),
      settleFrom: null,
    };
    setIsPolling(true);
    setControlNotice({ kind: 'info', message: t('devicePatchStatusTab.notices.installingPolling') });

    const stopPolling = () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      pollStateRef.current = null;
      setIsPolling(false);
      setInstallingPatchIds(new Set());
    };

    // The command status only tells the poll when to stop waiting; the patch
    // list stays the source of truth. A failed read is not fatal: the poll
    // still resolves on the patch list and stops at the outer cap.
    const readCommandStatus = async (id: string): Promise<string | null> => {
      try {
        const response = await fetchWithAuth(`/devices/${deviceId}/commands/${id}`);
        if (response.ok) {
          const json = await response.json();
          const status = json?.data?.status;
          if (typeof status === 'string') return status;
        }
        if (!commandStatusWarned) {
          commandStatusWarned = true;
          console.warn(`[DevicePatchStatusTab] Could not read install command ${id} status (HTTP ${response.status}); waiting on the patch list only.`);
        }
      } catch (err) {
        if (!commandStatusWarned) {
          commandStatusWarned = true;
          console.warn(`[DevicePatchStatusTab] Could not read install command ${id} status; waiting on the patch list only.`, err);
        }
      }
      return null;
    };

    pollTimerRef.current = setInterval(async () => {
      if (pollTickInFlightRef.current) return;
      pollTickInFlightRef.current = true;
      try {
        // Skip the ring-aware evaluation on every tick (#7637): it costs a second
        // pooled connection per request, and approval can't change mid-install.
        const freshData = await fetchPatchStatus(true, true);
        if (commandId && !isTerminalCommandStatus(commandStatus)) {
          commandStatus = (await readCommandStatus(commandId)) ?? commandStatus;
        }
        const state = pollStateRef.current;
        if (!isCurrent() || !state) return;

        const now = Date.now();
        // A response with no pending list at all is a failed read, not "every
        // targeted patch left the list" — never report success off it.
        const freshPending = readPendingList(freshData);
        let decision: InstallPollDecision;
        if (freshPending) {
          consecutiveFetchFailures = 0;
          decision = decideInstallPoll(state, { now, pending: freshPending, commandStatus });
        } else if (now - state.startedAt >= INSTALL_POLL_MAX_DURATION_MS) {
          decision = { kind: 'timed_out' };
        } else if (++consecutiveFetchFailures >= INSTALL_POLL_MAX_FETCH_FAILURES) {
          console.warn(`[DevicePatchStatusTab] Install poll stopped after ${consecutiveFetchFailures} failed patch-status reads.`);
          stopPolling();
          setControlNotice({ kind: 'error', message: t('devicePatchStatusTab.notices.installStatusUnavailable') });
          return;
        } else {
          return; // transient fetch failure: try again next tick
        }

        if (decision.kind === 'continue') {
          state.settleFrom = decision.settleFrom;
          return;
        }

        stopPolling();
        // One full load at the end so every row's badges are current.
        await refreshPatchView(true);
        if (!isCurrent()) return;

        if (decision.kind === 'timed_out') {
          setControlNotice({ kind: 'info', message: t('devicePatchStatusTab.notices.installLongerThanExpected') });
        } else if (decision.kind === 'command_ended') {
          setControlNotice({
            kind: 'error',
            message: t('devicePatchStatusTab.notices.installCommandEnded', { status: decision.status })
          });
        } else {
          const { installed, failed, awaitingRestart, unresolved, pending } = decision.summary;
          setControlNotice(failed + awaitingRestart + unresolved === 0
            ? { kind: 'success', message: t('devicePatchStatusTab.notices.installedSuccessfully', { count: installed, pending }) }
            : {
                // A failed command with no per-patch marker is still a failure.
                kind: failed > 0 || commandStatus === 'failed' ? 'error' : 'info',
                message: t('devicePatchStatusTab.notices.installFinishedWithIssues', { installed, failed, awaitingRestart, unresolved })
              });
        }
      } finally {
        pollTickInFlightRef.current = false;
      }
    }, INSTALL_POLL_INTERVAL_MS);
  }, [deviceId, fetchPatchStatus, refreshPatchView]);

  const queuePatchScan = useCallback(async (
    action: 'scan-native' | 'scan-third-party',
    source: string,
    label: string
  ) => {
    setControlAction(action);
    setControlNotice(null);
    try {
      // runAction gives the toast feedback (and HTTP-200 {success:false}
      // handling); we keep the detailed inline notice with the queued/dispatched
      // breakdown the toast can't carry.
      const body = await runAction<PatchScanResponse & { error?: string }>({
        request: () =>
          fetchWithAuth('/patches/scan', {
            method: 'POST',
            body: JSON.stringify({ deviceIds: [deviceId], source }),
          }),
        errorFallback: t('devicePatchStatusTab.notices.queueFailed', { label: label.toLowerCase() }),
        successMessage: t('devicePatchStatusTab.notices.queued', { label }),
      });

      const queuedCount = Array.isArray(body.queuedCommandIds) ? body.queuedCommandIds.length : 0;
      const dispatchedCount = Array.isArray(body.dispatchedCommandIds) ? body.dispatchedCommandIds.length : 0;
      const jobSuffix = body.jobId ? ` (job ${body.jobId})` : '';
      const commandSuffix = queuedCount > 0 ? ` - ${queuedCount} command queued` : '';
      const dispatchSuffix = dispatchedCount > 0 ? ` - ${dispatchedCount} dispatched now` : '';
      setControlNotice({
        kind: 'success',
        message: t('devicePatchStatusTab.notices.queuedDetail', { label, commandSuffix, dispatchSuffix, jobSuffix })
      });
    } catch (err) {
      // runAction already toasted the failure; mirror it inline. (No 401 redirect
      // wired here — the device page resolves auth before mounting this tab.)
      setControlNotice({
        kind: 'error',
        message: err instanceof ActionError ? err.message : err instanceof Error ? err.message : t('devicePatchStatusTab.notices.queueFailed', { label: label.toLowerCase() })
      });
    } finally {
      setControlAction(null);
    }
  }, [deviceId]);

  // #14134: a 409 for a held version opens the confirm dialog; a 409 for an agent too old to
  // check holds shows a notice with no override. Returns true when it handled the error.
  const handleHeldRefusal = useCallback((
    err: unknown,
    resend: HeldResend,
  ): boolean => {
    if (!(err instanceof ActionError) || err.status !== 409) return false;
    const refusal = parseHeldInstallRefusal(err.body);
    if (!refusal) return false;
    if (refusal.code === 'agent_too_old_for_held_package') {
      setControlNotice({ kind: 'error', message: t('devicePatchStatusTab.heldInstall.agentTooOld'), testId: 'held-install-agent-too-old' });
      return true;
    }
    // Only held versions can be confirmed. A refusal that names none (or only entries with no version)
    // would reopen this dialog forever, so say what the server said instead.
    const confirmable = confirmHeldFor(refusal);
    if (confirmable.length === 0) {
      setControlNotice({ kind: 'error', message: err.message });
      return true;
    }
    setHeldPrompt({ refusal, resend });
    return true;
  }, [t]);

  const queuePatchInstall = useCallback(async (
    action: 'install-native' | 'install-third-party',
    patchIds: string[],
    label: string,
    confirmHeld?: Array<{ patchId: string; version: string }>
  ) => {
    if (patchIds.length === 0) {
      setControlNotice({
        kind: 'error',
        message: t('devicePatchStatusTab.notices.noPendingForLabel', { label: label.toLowerCase() })
      });
      return;
    }

    const currentPending = [...pendingNative, ...pendingOther];
    setControlAction(action);
    setControlNotice(null);
    try {
      const body = await runAction<PatchInstallResponse & {
        error?: string;
        unapprovedPatchIds?: string[];
        missingPatchIds?: string[];
      }>({
        request: () =>
          fetchWithAuth(`/devices/${deviceId}/patches/install`, {
            method: 'POST',
            body: JSON.stringify(confirmHeld?.length ? { patchIds, confirmHeld } : { patchIds }),
          }),
        errorFallback: t('devicePatchStatusTab.notices.queueFailed', { label: label.toLowerCase() }),
        successMessage: t('devicePatchStatusTab.notices.queued', { label }),
        // A held-version refusal is answered by the confirm dialog (or its notice), not a toast.
        suppressErrorToast: isHeldInstallRefusal,
      });

      const commandSuffix = body.commandId ? ` (command ${body.commandId})` : '';
      const patchCount = typeof body.patchCount === 'number' ? body.patchCount : patchIds.length;
      const dispatchSuffix = body.commandStatus === 'sent' ? ' and dispatched now' : '';
      setControlNotice({
        kind: 'success',
        message: t('devicePatchStatusTab.notices.installQueuedForPatches', { label, count: patchCount, commandSuffix, dispatchSuffix })
      });

      // Start polling for completion
      startInstallPolling({ patchIds, commandId: body.commandId, pending: currentPending });
    } catch (err) {
      // runAction already toasted; the 409 "pending approval" detail in the JSON
      // body can't ride the toast, so add it to the inline notice when present.
      if (handleHeldRefusal(err, (confirm, leaveOut) => void queuePatchInstall(action, patchIds.filter((id) => !leaveOut.includes(id)), label, confirm))) return;
      let message = err instanceof ActionError ? err.message : err instanceof Error ? err.message : t('devicePatchStatusTab.notices.queueFailed', { label: label.toLowerCase() });
      if (err instanceof ActionError && err.status === 409 && !/pending approval/i.test(message)) {
        message += t('devicePatchStatusTab.notices.pendingApprovalSuffix');
      }
      setControlNotice({ kind: 'error', message });
    } finally {
      setControlAction(null);
    }
  }, [deviceId, pendingNative, pendingOther, startInstallPolling, handleHeldRefusal]);

  // The batch-install buttons request confirmation first; the ConfirmDialog's
  // onConfirm runs the queuePatchInstall above. Destructive action ⇒ never fire
  // on a single click.
  const requestInstall = useCallback((
    action: 'install-native' | 'install-third-party',
    patchIds: string[],
    label: string
  ) => {
    if (patchIds.length === 0) {
      setControlNotice({ kind: 'error', message: t('devicePatchStatusTab.notices.noPendingForLabel', { label: label.toLowerCase() }) });
      return;
    }
    setPendingInstall({ action, patchIds, label });
  }, []);

  // Single-patch install handler
  const queueSinglePatchInstall = useCallback(async (patchId: string, patchName: string, confirmHeld?: Array<{ patchId: string; version: string }>) => {
    if (!patchId) return;

    const currentPending = [...pendingNative, ...pendingOther];
    setInstallingPatchIds(prev => new Set(prev).add(patchId));
    setControlNotice(null);
    try {
      const body = await runAction<PatchInstallResponse & { error?: string }>({
        request: () =>
          fetchWithAuth(`/devices/${deviceId}/patches/install`, {
            method: 'POST',
            body: JSON.stringify(confirmHeld?.length ? { patchIds: [patchId], confirmHeld } : { patchIds: [patchId] }),
          }),
        errorFallback: t('devicePatchStatusTab.notices.installPatchFailed', { name: patchName }),
        successMessage: t('devicePatchStatusTab.notices.installPatchQueued', { name: patchName }),
        suppressErrorToast: isHeldInstallRefusal,
      });

      const dispatchSuffix = body.commandStatus === 'sent' ? ' and dispatched' : '';
      setControlNotice({
        kind: 'success',
        message: t('devicePatchStatusTab.notices.installPatchQueuedDetail', { name: patchName, dispatchSuffix })
      });

      // Start polling for completion
      startInstallPolling({ patchIds: [patchId], commandId: body.commandId, pending: currentPending });
    } catch (err) {
      setInstallingPatchIds(prev => {
        const next = new Set(prev);
        next.delete(patchId);
        return next;
      });
      if (handleHeldRefusal(err, (confirm) => void queueSinglePatchInstall(patchId, patchName, confirm))) return;
      // runAction already toasted; mirror inline.
      setControlNotice({
        kind: 'error',
        message: err instanceof ActionError ? err.message : err instanceof Error ? err.message : t('devicePatchStatusTab.notices.installPatchFailed', { name: patchName })
      });
    }
  }, [deviceId, pendingNative, pendingOther, startInstallPolling, handleHeldRefusal]);

  // What the dialog asks about: exactly the items confirming lets through.
  const confirmableKeys = new Set((heldPrompt ? confirmHeldFor(heldPrompt.refusal) : []).map((c) => `${c.patchId}|${c.version}`));
  const heldPromptItems = (heldPrompt?.refusal.held ?? []).filter((h) => confirmableKeys.has(`${h.patchId}|${h.version}`));
  const patchTitle = (item: HeldInstallRefusalItem) =>
    [...pendingNative, ...pendingOther].find((p) => p.id === item.patchId)?.title ?? item.packageId;

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">{t('devicePatchStatusTab.loading')}</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={() => refreshPatchView()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  // A row install counts from the click, not from when its POST returns, so a
  // second install cannot start (and replace this one's poll) in that window.
  const isBusy = controlAction !== null || isPolling || installingPatchIds.size > 0;

  return (
    <div className="space-y-6" onClickCapture={notePressedButton}>
      {/* An app a winget update left missing (#14129) */}
      <BrokenInstallBanner deviceId={deviceId} />

      {/* ================================================================ */}
      {/* Patch Controls                                                   */}
      {/* ================================================================ */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h3 className="text-lg font-semibold">{t('devicePatchStatusTab.controls.title')}</h3>
            <p className="text-sm text-muted-foreground">
              {t('devicePatchStatusTab.controls.description')}
              <span className="mx-2 hidden sm:inline">|</span>
              <span className="block sm:inline">
                {t('devicePatchStatusTab.controls.lastScan', { label: lastPatchScanLabel })}
                {lastPatchScanStatus && <span> ({lastPatchScanStatus})</span>}
              </span>
            </p>
            {userScopeNotScanned && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('devicePatchStatusTab.perUserNotScanned')}
              </p>
            )}
            {patchPolicyLink && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t('devicePatchStatusTab.controls.managedByPolicy')}{' '}
                <a
                  href={`/configuration-policies/${patchPolicyLink.policyId}`}
                  className="font-medium text-primary hover:underline"
                >
                  {patchPolicyLink.policyName}
                </a>
              </p>
            )}
            {approvalEvaluation?.available === false && (
              <p data-testid="device-patch-approval-unavailable" className="mt-1 text-xs text-muted-foreground">
                {t('devicePatchStatusTab.approval.unavailable')}
              </p>
            )}
            {approvalEvaluation?.available && (
              <p data-testid="device-patch-approval-ring" className="mt-1 [overflow-wrap:anywhere] text-xs text-muted-foreground">
                {approvalRingName
                  ? t('devicePatchStatusTab.approval.ringLine', { ring: approvalRingName })
                  : t('devicePatchStatusTab.approval.noRingLine')}
              </p>
            )}
          </div>
          <div className="flex flex-col items-end gap-2">
            <button
              type="button"
              onClick={() => refreshPatchView()}
              disabled={isBusy}
              className="inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isPolling ? 'animate-spin' : ''}`} />
              {isPolling ? t('devicePatchStatusTab.controls.polling') : t('devicePatchStatusTab.controls.refreshPatchData')}
            </button>
            <a
              href="/patches"
              onClick={recordOrgId ? (event) => switchToOrgFirst(event) : undefined}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t('devicePatchStatusTab.controls.managePatches')}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>

        {canRunPatches && (
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => requestInstall('install-native', nativePendingIds, t('recordWords.patch.installOs', { provider: nativeProviderLabel }))}
            disabled={isBusy || nativePendingIds.length === 0}
            className="inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {controlAction === 'install-native' ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle className="h-4 w-4 text-green-500" />}
            {t('devicePatchStatusTab.controls.installOsPatches', { count: nativePendingIds.length })}
            {nativeAwaitingApproval > 0 && (
              <span className="text-xs font-normal text-muted-foreground">
                {t('devicePatchStatusTab.controls.pendingApprovalCount', { count: nativeAwaitingApproval })}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => queuePatchScan('scan-native', nativeSource, t('recordWords.patch.scanOs', { provider: nativeProviderLabel }))}
            disabled={isBusy}
            className="inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {controlAction === 'scan-native' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4 text-muted-foreground" />}
            {t('devicePatchStatusTab.controls.runOsPatchScan')}
          </button>

          <button
            type="button"
            onClick={() => queuePatchScan('scan-third-party', 'third_party', t('recordWords.patch.scanThirdParty'))}
            disabled={isBusy}
            className="inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {controlAction === 'scan-third-party' ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4 text-muted-foreground" />}
            {t('devicePatchStatusTab.controls.runThirdPartyScan')}
          </button>

          <button
            type="button"
            onClick={() => requestInstall('install-third-party', thirdPartyPendingIds, t('recordWords.patch.installThirdParty'))}
            disabled={isBusy || thirdPartyPendingIds.length === 0}
            className="inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {controlAction === 'install-third-party' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Package className="h-4 w-4 text-blue-500" />}
            {t('devicePatchStatusTab.controls.installThirdPartyPatches', { count: thirdPartyPendingIds.length })}
            {thirdPartyAwaitingApproval > 0 && (
              <span className="text-xs font-normal text-muted-foreground">
                {t('devicePatchStatusTab.controls.pendingApprovalCount', { count: thirdPartyAwaitingApproval })}
              </span>
            )}
          </button>
        </div>
        )}

        {controlNotice && (
          <div data-testid={controlNotice.testId} className={`mt-4 rounded-md border px-3 py-2 text-sm ${
            controlNotice.kind === 'success'
              ? 'border-green-400/50 bg-green-500/10 text-green-700 dark:text-green-400'
              : controlNotice.kind === 'info'
                ? 'border-blue-400/50 bg-blue-500/10 text-blue-700 dark:text-blue-400'
                : 'border-destructive/40 bg-destructive/10 text-destructive'
          }`}>
            <span className="inline-flex items-center gap-1.5">
              {isPolling && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {controlNotice.message}
            </span>
          </div>
        )}

      </div>

      {/* ================================================================ */}
      {/* Patch Compliance                                                 */}
      {/* ================================================================ */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h3 className="text-lg font-semibold">{t('devicePatchStatusTab.compliance.title')}</h3>
            <p className="text-sm text-muted-foreground">{t('devicePatchStatusTab.compliance.description')}</p>
          </div>
          {compliancePercent === null ? (
            <span className="text-sm text-muted-foreground" data-testid="patch-compliance-not-scanned">{t('devicePatchStatusTab.compliance.notScanned')}</span>
          ) : (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            {/* A green check says "all done": only then. */}
            {compliancePercent >= 100
              ? <CheckCircle className="h-4 w-4 text-green-500" data-testid="device-patch-compliant-check" />
              : <AlertTriangle className="h-4 w-4 text-warning-strong" />}
            {t('devicePatchStatusTab.compliance.compliant', { percent: compliancePercent })}
          </div>
          )}
        </div>
        <div className="mt-4">
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div className={`h-full rounded-full bg-primary ${widthPercentClass(compliancePercent ?? 0)}`} />
          </div>
          <div className="mt-2 flex items-center justify-between text-xs text-muted-foreground">
            <span data-testid="device-patch-pending-total">
              {t('devicePatchStatusTab.compliance.pending', { count: pendingNative.length + pendingOther.length - excludedCount })}
              {excludedCount > 0 && `, ${excludedLabel(excludedCount)}`}
            </span>
            <span>{t('devicePatchStatusTab.compliance.installed', { count: displayedInstalledNative.length + installedThirdParty.length })}</span>
          </div>
          {containerImages && (containerImages.stale > 0 || containerImages.unknown > 0) && (
            <div className="mt-1 flex flex-wrap items-center gap-x-4 text-xs text-muted-foreground">
              {containerImages.stale > 0 && (
                <span data-testid="patch-compliance-images-behind">
                  {t('devicePatchStatusTab.compliance.imagesBehind', { count: containerImages.stale })}
                </span>
              )}
              {containerImages.unknown > 0 && (
                <span data-testid="patch-compliance-images-not-checked">
                  {t('devicePatchStatusTab.compliance.imagesNotChecked', { count: containerImages.unknown })}
                </span>
              )}
            </div>
          )}
        </div>
      </div>

      {excludedCount > 0 && (
        <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={hideExcluded}
            onChange={(event) => setHideExcluded(event.target.checked)}
            data-testid="device-patch-hide-excluded"
            className="h-4 w-4 rounded border"
          />
          {t('devicePatchStatusTab.controls.hideExcluded')}
        </label>
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* ============================================================== */}
        {/* Pending Native OS Updates                                       */}
        {/* ============================================================== */}
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <NativeIcon className="h-4 w-4 text-gray-600" />
            <h3 className="text-sm font-semibold">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingNativeTitle}`)}</h3>
            {pendingNative.length > nativeExcluded && (
              <span data-testid="device-patch-native-pending-count" className="inline-flex items-center rounded-full bg-yellow-100 px-2 py-0.5 text-xs font-medium text-yellow-700">
                {pendingNative.length - nativeExcluded}
              </span>
            )}
            {nativeExcluded > 0 && (
              <span data-testid="device-patch-native-excluded-count" className="inline-flex items-center whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {excludedLabel(nativeExcluded)}
              </span>
            )}
          </div>
          <div className="mt-4 overflow-hidden rounded-md border">
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <table className="min-w-full divide-y">
                <thead className={STICKY_TABLE_HEAD}>
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingNativePrimaryColumn}`)}</th>
                    {normalizedOsType === 'windows' && <th className="px-4 py-3">{t('devicePatchStatusTab.table.kb')}</th>}
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.source')}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.category')}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.approval')}</th>
                    <th className="w-16 px-2 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {listedNative.length === 0 ? (
                    <tr>
                      <td colSpan={normalizedOsType === 'windows' ? 6 : 5} className="px-4 py-6 text-center text-sm text-muted-foreground">
                        {pendingNative.length > 0
                          ? excludedLabel(nativeExcluded)
                          : t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingNativeEmpty}`)}
                      </td>
                    </tr>
                  ) : (
                    listedNative.map((patch, index) => {
                      const badge = getCategoryBadge(patch, normalizedOsType, t);
                      const severityBadge = getSeverityBadge(patch.severity, t);
                      const kbLabel = getKbLabel(patch);
                      const releaseLabel = getReleaseLabel(patch, t, effectiveTimezone);
                      const srcBadge = getSourceBadge(patch, t);
                      const patchId = patch.id;
                      const isInstalling = patchId ? installingPatchIds.has(patchId) : false;
                      const notDownloaded = patch.isDownloaded === false;
                      const isApproved = isPatchApprovedForInstall(patch);
                      const canInstall = isPatchInstallable(patch);
                      const patchName = normalizePatchName(patch, t);
                      const installTitle = installTitleFor(patch, patchName, isApproved);

                      return (
                        <tr key={patch.id ?? `${patch.name ?? patch.title ?? 'pending-native'}-${index}`} className="text-sm">
                          <td className="px-4 py-3">
                            <div className="space-y-1">
                              <div className="flex items-center gap-1.5">
                                <p className="font-medium">{patchName}</p>
                                {notDownloaded && (
                                  <span title={t('devicePatchStatusTab.notDownloadedTitle')} className="inline-flex items-center text-muted-foreground">
                                    <CloudDownload className="h-3.5 w-3.5" />
                                  </span>
                                )}
                              </div>
                              {(severityBadge || (normalizedOsType !== 'windows' && kbLabel) || releaseLabel || patch.requiresReboot || isUserScopedPatch(patch)) && (
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                  {severityBadge && (
                                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 font-medium ${severityBadge.className}`}>
                                      {severityBadge.label}
                                    </span>
                                  )}
                                  {/* Show KB inline badge only when there is no dedicated KB column */}
                                  {normalizedOsType !== 'windows' && kbLabel && (
                                    <span className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground">
                                      {kbLabel}
                                    </span>
                                  )}
                                  {releaseLabel && <span>{releaseLabel}</span>}
                                  {patch.requiresReboot && (
                                    <span className="inline-flex items-center rounded-full bg-yellow-100 px-2 py-0.5 chart-legend-xs font-medium text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-200">
                                      {t('devicePatchStatusTab.rebootRequired')}
                                    </span>
                                  )}
                                  {isUserScopedPatch(patch) && (
                                    <span
                                      title={t('devicePatchStatusTab.perUserBadgeTitle')}
                                      className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground"
                                    >
                                      {t('devicePatchStatusTab.perUserBadge')}
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>
                          </td>
                          {normalizedOsType === 'windows' && (
                            <td className="px-4 py-3">
                              {kbLabel ? (
                                <span className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground">
                                  {kbLabel}
                                </span>
                              ) : (
                                <span className="text-xs text-muted-foreground">--</span>
                              )}
                            </td>
                          )}
                          <td className="px-4 py-3">
                            {srcBadge ? (
                              <span className={`inline-flex items-center rounded-full px-2 py-0.5 chart-legend-xs font-medium ${srcBadge.className}`}>
                                {srcBadge.label}
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground">--</span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            {badge ? (
                              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}>
                                {badge.label}
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground capitalize">
                                {patch.category || t('devicePatchStatusTab.uncategorized')}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <PatchApprovalCell patch={patch} timezone={effectiveTimezone} ringName={approvalRingName} />
                            {approveAction(patch, patchName)}
                          </td>
                          <td className="px-2 py-3">
                            {patchId && canRunPatches && (
                              <span title={installTitle} className="inline-flex">
                                <button
                                  type="button"
                                  aria-label={installTitle}
                                  disabled={isBusy || isInstalling || !canInstall}
                                  onClick={() => setPendingInstall({ action: 'one', patchId, patchName })}
                                  className="inline-flex items-center justify-center rounded-md border p-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  {isInstalling ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />
                                  ) : (
                                    <Download className={`h-3.5 w-3.5 ${canInstall ? 'text-green-600' : 'text-muted-foreground'}`} />
                                  )}
                                </button>
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* ============================================================== */}
        {/* Pending Third-Party Updates                                     */}
        {/* ============================================================== */}
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex flex-wrap items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-yellow-500" />
            <h3 className="text-sm font-semibold">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingThirdPartyTitle}`)}</h3>
            {pendingOther.length > thirdPartyExcluded && (
              <span data-testid="device-patch-third-party-pending-count" className="inline-flex items-center rounded-full bg-yellow-100 px-2 py-0.5 text-xs font-medium text-yellow-700">
                {pendingOther.length - thirdPartyExcluded}
              </span>
            )}
            {thirdPartyExcluded > 0 && (
              <span data-testid="device-patch-third-party-excluded-count" className="inline-flex items-center whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {excludedLabel(thirdPartyExcluded)}
              </span>
            )}
          </div>
          {thirdPartyScanFailureNotice && pendingOther.length > 0 && (
            <div className="mt-3">{thirdPartyScanFailureNotice}</div>
          )}
          <div className="mt-4 overflow-hidden rounded-md border">
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <table className="min-w-full divide-y">
                <thead className={STICKY_TABLE_HEAD}>
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingThirdPartyPrimaryColumn}`)}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.source')}</th>
                    <th className="px-4 py-3">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingThirdPartySecondaryColumn}`)}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.approval')}</th>
                    <th className="w-16 px-2 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {listedOther.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-sm text-muted-foreground">
                        {pendingOther.length > 0
                          ? excludedLabel(thirdPartyExcluded)
                          : thirdPartyScanFailureNotice ?? t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.pendingThirdPartyEmpty}`)}
                      </td>
                    </tr>
                  ) : (
                    listedOther.map((patch, index) => {
                      const badge = getCategoryBadge(patch, normalizedOsType, t);
                      const brewUrl = normalizedOsType === 'macos' ? getHomebrewUrl(patch, normalizedOsType) : null;
                      const brewDetails = getHomebrewPendingDetails(patch, normalizedOsType, t);
                      const severityBadge = getSeverityBadge(patch.severity, t);
                      const kbLabel = getKbLabel(patch);
                      const releaseLabel = getReleaseLabel(patch, t, effectiveTimezone);
                      const srcBadge = getSourceBadge(patch, t);
                      const patchId = patch.id;
                      const isInstalling = patchId ? installingPatchIds.has(patchId) : false;
                      const notDownloaded = patch.isDownloaded === false;
                      const isApproved = isPatchApprovedForInstall(patch);
                      const canInstall = isPatchInstallable(patch);
                      const patchName = normalizePatchName(patch, t);
                      const installTitle = installTitleFor(patch, patchName, isApproved);

                      return (
                        <tr key={patch.id ?? `${patch.name ?? patch.title ?? 'pending-other'}-${index}`} className="text-sm">
                          <td className="px-4 py-3">
                            <div className="min-w-32 space-y-1">
                              <div className="flex items-center gap-1.5">
                                <div className="min-w-0 font-medium [overflow-wrap:anywhere]">
                                  {brewUrl ? (
                                    <a
                                      href={brewUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 hover:underline dark:text-blue-400 dark:hover:text-blue-300"
                                    >
                                      {patchName}
                                      <ExternalLink className="h-3 w-3" />
                                    </a>
                                  ) : (
                                    patchName
                                  )}
                                </div>
                                {notDownloaded && (
                                  <span title={t('devicePatchStatusTab.notDownloadedTitle')} className="inline-flex items-center text-muted-foreground">
                                    <CloudDownload className="h-3.5 w-3.5" />
                                  </span>
                                )}
                              </div>
                              {(severityBadge || kbLabel || releaseLabel || patch.requiresReboot || isUserScopedPatch(patch)) && (
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                  {severityBadge && (
                                    <span className={`inline-flex items-center rounded-full px-2 py-0.5 font-medium ${severityBadge.className}`}>
                                      {severityBadge.label}
                                    </span>
                                  )}
                                  {kbLabel && (
                                    <span className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground">
                                      {kbLabel}
                                    </span>
                                  )}
                                  {releaseLabel && <span>{releaseLabel}</span>}
                                  {patch.requiresReboot && (
                                    <span className="inline-flex items-center rounded-full bg-yellow-100 px-2 py-0.5 chart-legend-xs font-medium text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-200">
                                      {t('devicePatchStatusTab.rebootRequired')}
                                    </span>
                                  )}
                                  {/* This is the table per-user winget packages
                                      actually land in — they are third_party,
                                      not native OS updates (#2727). */}
                                  {isUserScopedPatch(patch) && (
                                    <span
                                      title={t('devicePatchStatusTab.perUserBadgeTitle')}
                                      className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground"
                                    >
                                      {t('devicePatchStatusTab.perUserBadge')}
                                    </span>
                                  )}
                                </div>
                              )}
                              {brewDetails?.versionLabel && (
                                <div className="text-xs text-muted-foreground">
                                  {brewDetails.versionLabel}
                                </div>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            {srcBadge ? (
                              <span className={`inline-flex items-center rounded-full px-2 py-0.5 chart-legend-xs font-medium ${srcBadge.className}`}>
                                {srcBadge.label}
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground">--</span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            {brewDetails ? (
                              <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">
                                {brewDetails.packageType}
                              </span>
                            ) : badge ? (
                              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}>
                                {badge.label}
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground capitalize">
                                {patch.category || t('devicePatchStatusTab.thirdParty')}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <PatchApprovalCell patch={patch} timezone={effectiveTimezone} ringName={approvalRingName} />
                            {approveAction(patch, patchName)}
                          </td>
                          <td className="px-2 py-3">
                            {patchId && canRunPatches && (
                              <span title={installTitle} className="inline-flex">
                                <button
                                  type="button"
                                  aria-label={installTitle}
                                  disabled={isBusy || isInstalling || !canInstall}
                                  onClick={() => setPendingInstall({ action: 'one', patchId, patchName })}
                                  className="inline-flex items-center justify-center rounded-md border p-1.5 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  {isInstalling ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />
                                  ) : (
                                    <Download className={`h-3.5 w-3.5 ${canInstall ? 'text-green-600' : 'text-muted-foreground'}`} />
                                  )}
                                </button>
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* ============================================================== */}
        {/* Installed Native OS Updates                                     */}
        {/* ============================================================== */}
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2">
            <CheckCircle className="h-4 w-4 text-green-500" />
            <NativeIcon className="h-4 w-4 text-gray-600" />
            <h3 className="text-sm font-semibold">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.installedNativeTitle}`)}</h3>
            <span className="text-xs text-muted-foreground">({displayedInstalledNative.length})</span>
          </div>
          <div className="mt-4 overflow-hidden rounded-md border">
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <table className="min-w-full divide-y">
                <thead className={STICKY_TABLE_HEAD}>
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.installedNativePrimaryColumn}`)}</th>
                    {normalizedOsType === 'windows' && <th className="px-4 py-3">{t('devicePatchStatusTab.table.kb')}</th>}
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.category')}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.installed')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {displayedInstalledNative.length === 0 ? (
                    <tr>
                      <td colSpan={normalizedOsType === 'windows' ? 4 : 3} className="px-4 py-6 text-center text-sm text-muted-foreground">
                        {t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.installedNativeEmpty}`)}
                      </td>
                    </tr>
                  ) : (
                    displayedInstalledNative.map((patch, index) => {
                      const badge = getCategoryBadge(patch, normalizedOsType, t);
                      const kbLabel = getKbLabel(patch);
                      return (
                        <tr key={patch.id ?? `${patch.name ?? patch.title ?? 'apple'}-${index}`} className="text-sm">
                          <td className="px-4 py-3 font-medium">{normalizePatchName(patch, t)}</td>
                          {normalizedOsType === 'windows' && (
                            <td className="px-4 py-3">
                              {kbLabel ? (
                                <span className="inline-flex items-center rounded-full border px-2 py-0.5 chart-legend-xs font-semibold tracking-wide text-muted-foreground">
                                  {kbLabel}
                                </span>
                              ) : (
                                <span className="text-xs text-muted-foreground">--</span>
                              )}
                            </td>
                          )}
                          <td className="px-4 py-3">
                            {badge ? (
                              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}>
                                {badge.label}
                              </span>
                            ) : (
                              <span className="text-xs text-muted-foreground capitalize">
                                {patch.category || t('devicePatchStatusTab.uncategorized')}
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-xs text-muted-foreground">{formatDate(patch.installedAt, effectiveTimezone, t('recordWords.patch.installedNoDate'))}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {/* ================================================================ */}
      {/* Installed Third-Party Updates                                     */}
      {/* ================================================================ */}
      {installedThirdParty.length > 0 && (
        <div className="min-w-0 rounded-lg border bg-card p-6 shadow-xs">
          <div className="flex items-center gap-2">
            <CheckCircle className="h-4 w-4 text-green-500" />
            <Package className="h-4 w-4 text-blue-500" />
            <h3 className="text-sm font-semibold">{t(/* i18n-dynamic */ `devicePatchStatusTab.${displayCopy.installedThirdPartyTitle}`)}</h3>
            <span className="text-xs text-muted-foreground">({installedThirdParty.length})</span>
          </div>
          <div className="mt-4 overflow-hidden rounded-md border">
            <div className="max-h-64 overflow-x-auto overflow-y-auto">
              <table className="min-w-full divide-y">
                <thead className={STICKY_TABLE_HEAD}>
                  <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.software')}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.source')}</th>
                    <th className="px-4 py-3">{t('devicePatchStatusTab.table.installed')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {installedThirdParty.map((patch, index) => {
                    const brewUrl = normalizedOsType === 'macos' ? getHomebrewUrl(patch, normalizedOsType) : null;
                    const srcBadge = getSourceBadge(patch, t);
                    return (
                      <tr key={patch.id ?? `${patch.name ?? patch.title ?? 'thirdparty'}-${index}`} className="text-sm">
                        <td className="px-4 py-3 font-medium">
                          {brewUrl ? (
                            <a
                              href={brewUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 hover:underline dark:text-blue-400 dark:hover:text-blue-300"
                            >
                              {normalizePatchName(patch, t)}
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          ) : (
                            normalizePatchName(patch, t)
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {srcBadge ? (
                            <span className={`inline-flex items-center rounded-full px-2 py-0.5 chart-legend-xs font-medium ${srcBadge.className}`}>
                              {srcBadge.label}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">--</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">{formatDate(patch.installedAt, effectiveTimezone, t('recordWords.patch.installedNoDate'))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* #11065: the maker's own update tool. Windows only in v1. */}
      {osType === 'windows' && <DeviceVendorUpdatesSection deviceId={deviceId} />}

      <PatchInstallHistory deviceId={deviceId} />

      {/* One question for one patch and for all of them (#14905). Installing pending patches may
          reboot the device, so it must be confirmed before firing. */}
      <ConfirmDialog
        open={pendingInstall !== null}
        onClose={() => setPendingInstall(null)}
        onConfirm={() => {
          if (!pendingInstall) return;
          const asked = pendingInstall;
          setPendingInstall(null);
          if (asked.action === 'one') void queueSinglePatchInstall(asked.patchId, asked.patchName);
          else void queuePatchInstall(asked.action, asked.patchIds, asked.label);
        }}
        title={pendingInstall?.action === 'one' ? t('devicePatchStatusTab.confirm.titleOne') : t('devicePatchStatusTab.confirm.title')}
        variant="warning"
        confirmLabel={t('devicePatchStatusTab.confirm.install')}
        confirmTestId="confirm-install-patches"
        isLoading={controlAction !== null}
        message={
          pendingInstall ? (
            <>
              {pendingInstall.action === 'one'
                ? t('devicePatchStatusTab.confirm.messageOne', { name: pendingInstall.patchName })
                : t('devicePatchStatusTab.confirm.message', { count: pendingInstall.patchIds.length })}
              {offline && <> {t('recordWords.waitsWhileOffline')}</>}
            </>
          ) : ''
        }
      />
      {approvalDialog}
      {/* #14134: the server refused an install because a version is held. Confirming repeats it with
          `confirmHeld`, which names exactly the versions the refusal listed. */}
      <HeldVersionDialog
        open={heldPrompt !== null}
        onClose={() => setHeldPrompt(null)}
        onConfirm={() => {
          const prompt = heldPrompt;
          setHeldPrompt(null);
          if (prompt) prompt.resend(confirmHeldFor(prompt.refusal), agentTooOldItems(prompt.refusal).map((h) => h.patchId));
        }}
        title={t('devicePatchStatusTab.heldInstall.title')}
        confirmLabel={t('devicePatchStatusTab.heldInstall.confirm')}
        question={t('devicePatchStatusTab.heldInstall.question', { count: heldPromptItems.length })}
        held={heldPromptItems.map((h) => ({ ...h, name: patchTitle(h) }))}
        leftOut={heldPrompt ? agentTooOldItems(heldPrompt.refusal).map(patchTitle) : []}
      />
    </div>
  );
}
