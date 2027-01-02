import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  CheckCircle,
  XCircle,
  Clock,
  Eye,
  Download,
  Loader2,
  CheckSquare,
  Square,
  Minus,
  AlertTriangle
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromThrown } from '../shared/states';
import { formatDateOnly } from '../../lib/dateOnly';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import type { FilterBarState } from '../shared/filter/types';
import { ListPager } from '../shared/list/ListPager';
import { useListFocus } from '../shared/list/useListFocus';
import { shownPage } from '../shared/list/usePagedRead';
import PatchFilterBar from './PatchFilterBar';
import { sourceLabel } from './patchListFilterCatalog';
import { isApprovedByRing, listedStatus } from './patchListFilterQuery';
import { DEFAULT_PATCH_PAGE_SIZE, PATCH_PAGE_SIZES, type PatchCatalog, type PatchListView, type PatchPageSize, type PatchSortKey, type TickedPatch } from './usePatchCatalog';
import { showToast } from '../shared/Toast';
import { usePatchSelection } from './usePatchSelection';
import { tellApart, titlesApart } from './patchTellApart';
import { PatchBulkApproveDialog } from './PatchBulkApproveDialog';
import { PatchBulkDeclineDialog, type DeclineScope } from './PatchBulkDeclineDialog';
import { PatchDevicesPopover, type LoadPatchDevices } from './PatchDevicesPopover';
import { PATCH_CHIP, PATCH_SEVERITY_CHIP } from './patchChips';

export type PatchSeverity = 'critical' | 'important' | 'moderate' | 'low' | 'unrated';
export type PatchApprovalStatus = 'pending' | 'approved' | 'declined' | 'deferred';

/**
 * Deployment axis (#4223): the latest install attempt failed on `deviceCount`
 * devices that still need the patch — e.g. the agent's battery preflight.
 * Independent of approval, which only says whether the patch MAY install.
 */
export type PatchInstallFailure = {
  deviceCount: number;
  error: string | null;
  failedAt: string;
};

export type Patch = {
  id: string;
  title: string;
  severity: PatchSeverity;
  source: string;
  os: string;
  releaseDate: string;
  approvalStatus: PatchApprovalStatus;
  /** When a deferral ends (ISO); null on a deferred patch: it waits until somebody decides. */
  deferUntil?: string | null;
  /** Pending only in the sense that nobody decided: the listed ring's own rules approve it. */
  approvedByRing?: boolean;
  description?: string;
  vendor?: string | null;
  cveIds?: string[];
  installFailure?: PatchInstallFailure;
  /** Devices in the caller's scope that still need the patch (#8728). */
  outstandingDeviceCount?: number;
  /**
   * Where a device-reported severity came from (#9387): 'derived' when the
   * agent inferred it from the update's classification because the vendor
   * published no rating. Undefined for the trusted catalog value or unknown.
   */
  severitySource?: 'vendor' | 'derived';
  /** Catalog identity (source + externalId is unique) — shown when titles collide (#9533). */
  externalId?: string;
  version?: string | null;
  /** Package / KB identifier from the catalog (patches.package_id). */
  packageId?: string | null;
  /** When the catalog first imported the patch (patches.created_at). */
  firstSeenAt?: string;
  /**
   * Patch category ('security', 'feature', ...). Both list endpoints send
   * the effective category: the shared value, else a device report. The
   * catalog list reads the caller's devices and returns 'feature' if any of
   * them reported it (#13576); the ring patches list reads the ring's devices
   * and returns the most recent report.
   */
  category?: string | null;
};

type PatchListProps = {
  /** The page of rows on screen, and what is known of the rest of the list. */
  catalog: PatchCatalog;
  /** The search, filter, order and page, as the address has them. */
  view: PatchListView;
  onReview?: (patch: Patch) => void;
  /** “Choose devices to patch” on one approved row, or once for all ticked approved rows. Left out for a viewer who may not install. */
  onDeploy?: (patches: TickedPatch[]) => void;
  onView?: (patch: Patch) => void;
  /** Unapprove/decline a single already-approved row (#5585) — opens the
   * approval modal preselected on 'decline', distinct from onReview (which
   * opens on 'approve' and is only offered for non-approved rows). */
  onUnapprove?: (patch: Patch) => void;
  /** Runs after the confirmation, which names the ring or the partner it counts for. */
  onBulkApprove?: (patchIds: string[]) => Promise<void>;
  /** Runs after the confirmation; `allRings` is the choice made there. */
  onBulkDecline?: (patchIds: string[], scope: DeclineScope) => Promise<void>;
  /** Name of the selected update ring, for the approve and decline confirmations. */
  ring?: { id: string; name: string | null } | null;
  /** Set when the viewer may read patches but not approve, decline or defer
   *  them (#14047, #14309): bulk approve/decline and row Unapprove render disabled,
   *  with this as the reason in their title. */
  approvalDisabledReason?: string;
  /** A filter that is part of which list is read; the bar shows it as a chip, and Clear ends it too. */
  hostFilter?: { label: string; testId: string; clear(): void };
  /** The next step while there are no patches at all. */
  onScan?: () => void;
  scanning?: boolean;
  /** Loads the devices behind a row's outstanding count (#8728). The Devices
   * column only renders when this is given. */
  loadPatchDevices?: LoadPatchDevices;
};

const severityConfig: Record<PatchSeverity, { labelKey: string; color: string }> = {
  critical: { labelKey: 'patchList.severity.critical', color: PATCH_SEVERITY_CHIP.critical },
  important: { labelKey: 'patchList.severity.important', color: PATCH_SEVERITY_CHIP.important },
  moderate: { labelKey: 'patchList.severity.moderate', color: PATCH_SEVERITY_CHIP.moderate },
  low: { labelKey: 'patchList.severity.low', color: PATCH_SEVERITY_CHIP.low },
  unrated: { labelKey: 'patchList.severity.unrated', color: PATCH_SEVERITY_CHIP.unrated }
};

const approvalConfig: Record<PatchApprovalStatus, { labelKey: string; color: string; icon: typeof CheckCircle }> = {
  pending: { labelKey: 'patchList.approval.pending', color: PATCH_CHIP.warn, icon: Clock },
  approved: { labelKey: 'patchList.approval.approved', color: PATCH_CHIP.good, icon: CheckCircle },
  declined: { labelKey: 'patchList.approval.declined', color: PATCH_CHIP.bad, icon: XCircle },
  deferred: { labelKey: 'patchList.approval.deferred', color: PATCH_CHIP.info, icon: Clock }
};

const formatDate = formatDateOnly;

/** What `normalizePatch` gives for an operating system that is not known; a value to filter and sort by, not a text to show. */
const UNKNOWN_OS = 'Unknown';

// The name column takes the flexible width; secondary columns drop out below
// the breakpoint where they would squeeze it to a few characters (#14316).
// Severity, release and devices stay columns from 1400px (laptop width) up;
// source and OS only from 1800px. Hidden fields repeat under the name.
const WIDE_COLUMN = 'hidden min-[1400px]:table-cell';
const COLUMN_CLASS: Partial<Record<PatchSortKey, string>> = {
  title: 'min-w-[16rem] min-[1800px]:w-full',
  severity: WIDE_COLUMN,
  source: 'hidden min-[1800px]:table-cell',
  os: 'hidden min-[1800px]:table-cell',
  releaseDate: WIDE_COLUMN,
};

type BulkAction = 'approve' | 'decline' | 'deploy';
/**
 * Which ticked patches each bulk button is about. Approving one that is decided
 * already changes nothing. A decline is also the way to take an approval back
 * (#5585). An approval ends a deferral, as the newer decision.
 */
const TAKES: Record<BulkAction, (patch: TickedPatch) => boolean> = {
  approve: (patch) => patch.approvalStatus !== 'approved' && patch.approvalStatus !== 'declined',
  decline: (patch) => patch.approvalStatus !== 'declined',
  deploy: (patch) => patch.approvalStatus === 'approved',
};

/** What a bulk question asks about, as it was when the button was pressed: the ticked patches it counts, and the ring it was asked in. */
interface BulkQuestion {
  kind: 'approve' | 'decline';
  ids: string[];
  /** The status of each patch that the check found and the question counts on. */
  statuses: ReadonlyMap<string, ReturnType<typeof listedStatus>>;
  /** Named in the question: a ticked patch can be on another page. */
  titles: string[];
  /** How many ticks were lost, because their patch was decided or removed since. */
  lost: number;
  approvedCount: number;
  deferredUntil: Array<string | null>;
  ring: NonNullable<PatchListProps['ring']> | null;
}

export default function PatchList({
  catalog,
  view,
  onReview,
  onDeploy,
  onView,
  onUnapprove,
  onBulkApprove,
  onBulkDecline,
  ring = null,
  approvalDisabledReason,
  hostFilter,
  onScan,
  scanning,
  loadPatchDevices
}: PatchListProps) {
  const { t } = useTranslation('patches');
  const approvalReasonId = useId();
  const { filter, unreadableFilter, search, supports, held, neededOnly, setNeededOnly, sortKey, sortDir, update } = view;
  const { patches, total, busy, outdated, error, scope: listKey } = catalog;
  // A page after the last one has no rows: the pager is on its way to the last page.
  const pastEnd = !error && patches.length === 0 && (total ?? 0) > 0;
  const loading = catalog.loading || pastEnd || (outdated && patches.length === 0);

  // Clicking a header toggles direction when it's already the active sort,
  // otherwise selects that column ascending; another order starts at page 1.
  const handleSort = (key: PatchSortKey) =>
    update({ sort: { key, dir: sortKey === key && sortDir === 'asc' ? 'desc' : 'asc' }, page: 1 });

  const decisionDenied = approvalDisabledReason !== undefined;
  const filtered = search !== '' || filter !== null || hostFilter !== undefined;
  const clearFilters = () => {
    update({ filter: null, search: '' });
    hostFilter?.clear();
  };
  const barState: FilterBarState = {
    filter,
    setFilter: view.setFilter,
    search,
    setSearch: (next) => update({ search: next }),
    clearFilters,
    unreadable: unreadableFilter !== undefined,
    unreadableFilter,
    listKey,
  };

  const { selected, selectedPatches, allPageSelected, somePageSelected, replace, toggleSelect, togglePage, clearSelection } =
    usePatchSelection(patches, catalog.decision);
  const countFor = useMemo(() => ({
    approve: selectedPatches.filter(TAKES.approve).length,
    decline: selectedPatches.filter(TAKES.decline).length,
    deploy: selectedPatches.filter(TAKES.deploy).length,
  }), [selectedPatches]);

  const [bulkError, setBulkError] = useState<string>();
  const [asked, setAsked] = useState<BulkQuestion | null>(null);
  /** The run that goes on, with what its question said: the list under it can be another one by now. */
  const [running, setRunning] = useState<BulkQuestion | null>(null);
  const bulkLoading = running !== null;
  const question = running ?? asked;

  // The ticks and an open question belong to the rows that the filter and the search showed.
  const viewKey = JSON.stringify([listKey, filter, unreadableFilter, search, neededOnly]);
  const [lastView, setLastView] = useState(viewKey);
  if (lastView !== viewKey) {
    setLastView(viewKey);
    clearSelection();
    setAsked(null);
    setBulkError(undefined);
  }

  // The list can be read again under an open question. One that asks about a patch
  // with another status now is closed; the next press checks the ticks anew.
  if (asked !== null && running === null && patches.some((patch) => asked.statuses.has(patch.id) && asked.statuses.get(patch.id) !== listedStatus(patch))) {
    setAsked(null);
  }

  // What a press reads before it does anything: every matching patch, or the
  // ticked ones as they are now. It ends with the view it was pressed in, with
  // any other change of the ticks, and with a decision made meanwhile: it can
  // have been read before that.
  const reading = useRef<AbortController | null>(null);
  const [readingFor, setReadingFor] = useState<BulkAction | 'all' | null>(null);
  const stopReading = useCallback(() => {
    if (reading.current === null) return;
    reading.current.abort();
    reading.current = null;
    setReadingFor(null);
  }, []);
  useEffect(() => stopReading, [viewKey, catalog.decision, stopReading]);
  const readFor = async <T,>(what: BulkAction | 'all', read: (signal: AbortSignal) => Promise<T>, then: (answer: T) => void, failed: string) => {
    const controller = new AbortController();
    reading.current = controller;
    setReadingFor(what);
    setBulkError(undefined);
    try {
      const answer = await read(controller.signal);
      if (!controller.signal.aborted) then(answer);
    } catch (err) {
      // Null: the session ended and the auth redirect takes over.
      if (!controller.signal.aborted && loadErrorFromThrown(err)) setBulkError(failed);
    } finally {
      if (reading.current === controller) stopReading();
    }
  };
  const changeTicks = (change: () => void) => {
    stopReading();
    change();
  };

  const selectAllMatching = () => readFor('all', catalog.readMatching, (all) => {
    if (all === null) return setBulkError(t('patchList.errors.tooManyToSelect'));
    // A patch that was ticked or is on screen keeps its number of devices, which only a row has.
    const known = new Map<string, TickedPatch>([...selected, ...patches.map((patch) => [patch.id, patch] as const)]);
    replace(all.map((patch) => ({ ...known.get(patch.id), ...patch })));
  }, t('patchList.errors.selectAllMatching'));

  /** Checks the ticks, so that a decision somebody else made since is not overturned, and then asks (or goes on to the devices). */
  const press = (action: BulkAction) => readFor(action, (signal) => catalog.readTicked([...selected.keys()], signal), (now) => {
    if (now === null) return setBulkError(t('patchList.errors.tooManyToCheck'));
    const kept = selectedPatches.flatMap((patch) => {
      const current = now.get(patch.id);
      return current && listedStatus(current) === listedStatus(patch) ? [{ ...patch, ...current }] : [];
    });
    const lost = selectedPatches.length - kept.length;
    if (lost > 0) {
      replace(kept);
      // The rows on screen are as old as the ticks were.
      catalog.reload();
    }
    const taken = kept.filter(TAKES[action]);
    if (taken.length === 0) return setBulkError(t('patchList.ticksLost.nothingLeft'));
    if (action === 'deploy') {
      if (lost > 0) showToast({ type: 'warning', message: t('patchList.ticksLost.line', { count: lost }) });
      return onDeploy?.(taken);
    }
    setAsked({
      kind: action,
      ids: taken.map((patch) => patch.id),
      statuses: new Map(taken.map((patch) => [patch.id, listedStatus(patch)])),
      titles: titlesApart(t, taken),
      lost,
      approvedCount: taken.filter(TAKES.deploy).length,
      deferredUntil: taken.filter((patch) => patch.approvalStatus === 'deferred').map((patch) => patch.deferUntil ?? null),
      ring,
    });
  }, t('patchList.errors.checkFailed'));

  // The list on screen when a run ends can be another one than it was started in.
  const shownList = useRef(listKey);
  shownList.current = listKey;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const runBulk = async (next: BulkQuestion, run: () => Promise<void>, failed: string) => {
    setRunning(next);
    setBulkError(undefined);
    try {
      await run();
      clearSelection();
    } catch (err) {
      const message = err instanceof Error ? err.message : failed;
      if (mounted.current && shownList.current === listKey) {
        setBulkError(message);
        return;
      }
      const inItsRing = next.ring
        ? t('patchList.errors.bulkInRing', { ring: next.ring.name ?? t('patchApprovalModal.confirm.selectedRing'), message })
        : t('patchList.errors.bulkInAllRings', { message });
      if (mounted.current) setBulkError(inItsRing);
      // The tab was left: there is no list to say it in.
      else showToast({ type: 'error', message: inItsRing });
    } finally {
      setRunning(null);
      setAsked(null);
    }
  };
  const handleBulkApprove = () => {
    if (onBulkApprove && question && !running) void runBulk(question, () => onBulkApprove(question.ids), t('patchList.errors.approvePatches'));
  };
  const handleBulkDecline = (scope: DeclineScope) => {
    if (onBulkDecline && question && !running) void runBulk(question, () => onBulkDecline(question.ids, scope), t('patchList.errors.declinePatches'));
  };

  // Side by side with identical Review buttons, rows of one title read as one patch listed twice.
  const disambiguator = useMemo(() => tellApart(t, patches), [t, patches]);

  // Row pieces shared by the desktop table and the mobile cards so the two
  // surfaces can't drift.
  const renderTitleCell = (patch: Patch) => (
    <>
      <div className="font-medium text-foreground">
        {patch.title}
        {patch.source === 'third_party' && patch.vendor && (
          <span
            data-testid={`patch-row-${patch.id}-vendor`}
            className="ml-2 text-xs text-muted-foreground font-normal"
          >
            {t('patchList.vendorBy', { vendor: patch.vendor })}
          </span>
        )}
      </div>
      {disambiguator(patch) && (
        <div
          data-testid={`patch-row-${patch.id}-disambiguator`}
          title={t('patchList.disambiguator.title')}
          className="mt-0.5 break-all text-xs text-muted-foreground"
        >
          {disambiguator(patch)}
        </div>
      )}
      {patch.cveIds && patch.cveIds.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {patch.cveIds.slice(0, 3).map((cve) => (
            <a
              key={cve}
              data-testid={`patch-row-${patch.id}-cve-${cve}`}
              href={`https://nvd.nist.gov/vuln/detail/${cve}`}
              target="_blank"
              rel="noreferrer"
              className="inline-block px-1.5 py-0.5 rounded text-[10px] bg-destructive/15 text-destructive-ink hover:bg-destructive/25"
            >
              {cve}
            </a>
          ))}
          {patch.cveIds.length > 3 && (
            <span className="text-[10px] text-muted-foreground">
              {t('patchList.moreCves', { count: patch.cveIds.length - 3 })}
            </span>
          )}
        </div>
      )}
      {patch.description && (
        <div className="text-xs text-muted-foreground">{patch.description}</div>
      )}
    </>
  );

  // A missing release date (every Linux patch, #7800) reads "Unknown" — never a
  // stand-in date the vendor did not publish.
  const osLabel = (patch: Patch) => (patch.os === UNKNOWN_OS ? t('patchFilters.os.unknown') : patch.os);
  const renderReleaseDate = (patch: Patch) => (
    <span data-testid={`patch-row-${patch.id}-release`}>
      {patch.releaseDate ? formatDate(patch.releaseDate) : t('patchList.releaseUnknown')}
    </span>
  );

  const renderSeverityBadge = (patch: Patch) => {
    const severity = severityConfig[patch.severity];
    return (
      <span className="inline-flex flex-col gap-0.5">
        <span className={cn('inline-flex w-fit items-center rounded-full border px-2.5 py-1 text-xs font-medium', severity.color)}>
          {t(/* i18n-dynamic */ severity.labelKey)}
        </span>
        {patch.severity === 'unrated' && (
          <span className="text-[10px] text-muted-foreground">{t('patchList.severity.unratedNote')}</span>
        )}
        {patch.severity !== 'unrated' && patch.severitySource === 'derived' && (
          <span
            className="w-fit cursor-help text-[10px] text-muted-foreground underline decoration-dotted underline-offset-2"
            title={t('patchList.severity.derivedTooltip')}
            data-testid={`patch-row-${patch.id}-severity-derived`}
          >
            {t('patchList.severity.derivedNote')}
          </span>
        )}
      </span>
    );
  };

  const renderApprovalBadge = (patch: Patch) => {
    const byRing = isApprovedByRing(patch);
    const approval = approvalConfig[listedStatus(patch)];
    const ApprovalIcon = approval.icon;
    const label = byRing
      ? t('patchList.approval.approvedByRing')
      : patch.approvalStatus !== 'deferred'
        ? t(/* i18n-dynamic */ approval.labelKey)
        : patch.deferUntil
          ? t('patchList.approval.deferredUntil', { date: formatDateTime(patch.deferUntil) })
          : t('patchList.approval.deferredUndated');
    const failure = patch.installFailure;
    const approvalBadge = (
      <span
        data-testid={`patch-row-${patch.id}-approval`}
        title={byRing ? t('patchList.approval.approvedByRingHint') : undefined}
        className={cn('inline-flex w-fit items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium', approval.color)}
      >
        <ApprovalIcon className="h-3.5 w-3.5 shrink-0" />
        {label}
      </span>
    );
    if (!failure) return approvalBadge;

    // #4223: an install attempt ran, so "Pending" approval is provably stale
    // (ring auto-approval is evaluated at dispatch and never persisted). Show
    // the failure and its reason instead; a real persisted approval state
    // (approved / declined / deferred) stays visible alongside it.
    const reason = failure.error?.trim() || t('patchList.installFailure.noReason');
    return (
      <span className="inline-flex max-w-xs flex-col gap-1">
        <span
          data-testid={`patch-row-${patch.id}-install-failed`}
          title={t('patchList.installFailure.failedAt', { when: formatDateTime(failure.failedAt) })}
          className="inline-flex w-fit items-center gap-1 rounded-full border border-destructive/30 bg-destructive/15 px-2.5 py-1 text-xs font-medium text-destructive-ink"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
          {t('patchList.installFailure.badgeDevices', { count: failure.deviceCount, formatted: formatNumber(failure.deviceCount) })}
        </span>
        <span className="break-words text-xs text-muted-foreground">{reason}</span>
        {listedStatus(patch) !== 'pending' && approvalBadge}
      </span>
    );
  };

  const renderDevicesCell = (patch: Patch, testId?: string) => {
    const count = patch.outstandingDeviceCount ?? 0;
    if (!loadPatchDevices || count === 0) {
      return (
        <span
          data-testid={`patch-row-${patch.id}-devices-none`}
          title={t('patchList.outstandingDevices.none')}
          className="text-muted-foreground"
        >
          —
        </span>
      );
    }
    return (
      <PatchDevicesPopover
        patchId={patch.id}
        patchTitle={patch.title}
        count={count}
        loadDevices={loadPatchDevices}
        testId={testId}
      />
    );
  };

  // The title claims the width that is left only where every column is drawn. Below that the
  // buttons keep one line while they fit, and go on a second before the table outgrows its box.
  const renderRowActions = (patch: Patch) => (
    <div className="flex flex-wrap items-center justify-end gap-2 min-[1800px]:flex-nowrap">
      {patch.approvalStatus === 'approved' ? (
        <>
          {onDeploy && (
            <button
              type="button"
              onClick={() => onDeploy([patch])}
              data-testid={`patch-row-${patch.id}-deploy`}
              className="inline-flex min-h-8 items-center gap-1 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              {t('patchList.actions.chooseDevices')}
            </button>
          )}
          {onUnapprove && (
            <button
              type="button"
              onClick={() => onUnapprove(patch)}
              disabled={approvalDisabledReason !== undefined}
              title={approvalDisabledReason}
              data-testid={`patch-row-${patch.id}-unapprove`}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-destructive/40 px-3 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              {t('patchList.actions.unapprove')}
            </button>
          )}
        </>
      ) : (
        <button
          type="button"
          onClick={() => onReview?.(patch)}
          data-testid={`patch-row-${patch.id}-review`}
          className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium hover:bg-muted"
        >
          <Eye className="h-3.5 w-3.5" />
          {/* A ring's own approval waits for nobody; a person can still overrule it. */}
          {isApprovedByRing(patch) ? t('patchList.actions.change') : t('patchList.actions.review')}
        </button>
      )}
      <button
        type="button"
        onClick={() => onView?.(patch)}
        data-focus-first=""
        data-testid={`patch-row-${patch.id}-details`}
        className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {t('patchList.actions.details')}
      </button>
    </div>
  );

  // The list has patches that this view leaves out: a search or an empty list says how to see them.
  const showAll = neededOnly && (catalog.catalogTotal ?? 0) > 0 ? (
    <button
      type="button"
      onClick={() => setNeededOnly(false)}
      data-testid="patches-show-all"
      className="inline-flex items-center rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-muted"
    >
      {t('patchList.needed.showAll')}
    </button>
  ) : null;

  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('patchList.title'));

  return (
    <div ref={focusRoot} className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-start gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('patchList.title')}</h2>
          {/* The line keeps its place while its numbers are those of other rows. */}
          <p className="min-h-5 text-sm text-muted-foreground">
            {!held && !outdated && total !== null && catalog.catalogTotal !== null
              && t('patchList.summary', { shown: formatNumber(total), total: formatNumber(catalog.catalogTotal) })}
          </p>
        </div>
        <PatchFilterBar
          state={barState}
          supports={supports}
          counts={held ? null : catalog.counts}
          presetChip={hostFilter && { label: hostFilter.label, testId: hostFilter.testId, onRemove: hostFilter.clear, clearedWithFilters: true }}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={neededOnly}
            onChange={(e) => setNeededOnly(e.target.checked)}
            data-testid="patches-needed-only"
            className="h-4 w-4 rounded border"
          />
          {t('patchList.needed.only')}
        </label>
      </div>

      {/* Bulk action toolbar */}
      {selected.size > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border bg-muted/50 px-4 py-3">
          <span className="text-sm font-medium">
            {t('patchList.selection.selected', { count: selected.size, formatted: formatNumber(selected.size) })}
          </span>
          {/* The header checkbox only ever covers the visible page, so once the
              filtered set spans more than one page offer a one-click way to
              take the whole thing (#3157). They are read on the click, and are
              the selection then: nothing stays ticked beside them. */}
          {total !== null && selected.size < total && total > patches.length && (
            <button
              type="button"
              onClick={() => void selectAllMatching()}
              disabled={busy || bulkLoading || readingFor !== null}
              aria-busy={readingFor === 'all' || undefined}
              data-testid="patch-select-all-matching"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline-offset-2 hover:underline disabled:opacity-50"
            >
              {readingFor === 'all' && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {t('patchList.selection.selectAllMatching', { count: total, formatted: formatNumber(total) })}
            </button>
          )}
          <div className="h-4 w-px bg-border" />
          {/* The sentence above the list belongs to the page; this is the same one, for the two buttons. */}
          {decisionDenied && <span id={approvalReasonId} hidden>{approvalDisabledReason}</span>}
          {onBulkApprove && countFor.approve > 0 && (
            <button
              type="button"
              onClick={decisionDenied ? undefined : () => void press('approve')}
              // Until the rows are read, what is ticked is not known to be so still.
              disabled={!decisionDenied && (busy || bulkLoading || readingFor !== null)}
              // Not `disabled` for a person who may not decide: the keyboard gets here and hears why.
              aria-disabled={decisionDenied || undefined}
              aria-describedby={decisionDenied ? approvalReasonId : undefined}
              aria-busy={readingFor === 'approve' || undefined}
              title={approvalDisabledReason}
              data-testid="patch-bulk-approve"
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary aria-disabled:active:transform-none"
            >
              {running?.kind === 'approve' || readingFor === 'approve' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle className="h-3.5 w-3.5" />}
              {t('patchList.actions.approveCount', { count: countFor.approve, formatted: formatNumber(countFor.approve) })}
            </button>
          )}
          {onBulkDecline && countFor.decline > 0 && (
            <button
              type="button"
              onClick={decisionDenied ? undefined : () => void press('decline')}
              disabled={!decisionDenied && (busy || bulkLoading || readingFor !== null)}
              aria-disabled={decisionDenied || undefined}
              aria-describedby={decisionDenied ? approvalReasonId : undefined}
              aria-busy={readingFor === 'decline' || undefined}
              title={approvalDisabledReason}
              data-testid="patch-bulk-decline"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 text-xs font-medium text-destructive-ink hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-destructive/10 aria-disabled:active:transform-none"
            >
              {running?.kind === 'decline' || readingFor === 'decline' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
              {t('patchList.actions.declineCount', { count: countFor.decline, formatted: formatNumber(countFor.decline) })}
            </button>
          )}
          {onDeploy && countFor.deploy > 0 && (
            <button
              type="button"
              onClick={() => void press('deploy')}
              disabled={busy || bulkLoading || readingFor !== null}
              aria-busy={readingFor === 'deploy' || undefined}
              data-testid="patch-bulk-deploy"
              className="inline-flex min-h-8 items-center gap-1.5 rounded-md border px-3 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
            >
              {readingFor === 'deploy' ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <Download className="h-3.5 w-3.5 shrink-0" />}
              {t('patchList.actions.chooseDevices')}
            </button>
          )}
          <button
            type="button"
            onClick={() => changeTicks(clearSelection)}
            className="ml-auto h-8 rounded-md px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {t('patchList.actions.clearSelection')}
          </button>
        </div>
      )}

      {question?.kind === 'approve' && (
        <PatchBulkApproveDialog
          count={question.ids.length}
          titles={question.titles}
          lost={question.lost}
          deferredUntil={question.deferredUntil}
          ring={question.ring}
          isLoading={bulkLoading}
          // Escape does not end a run either; its result is said here.
          onClose={() => { if (!bulkLoading) setAsked(null); }}
          onConfirm={handleBulkApprove}
        />
      )}

      {question?.kind === 'decline' && (
        <PatchBulkDeclineDialog
          count={question.ids.length}
          titles={question.titles}
          lost={question.lost}
          approvedCount={question.approvedCount}
          ring={question.ring}
          isLoading={bulkLoading}
          onClose={() => { if (!bulkLoading) setAsked(null); }}
          onConfirm={handleBulkDecline}
        />
      )}

      {bulkError && (
        <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-ink">
          {bulkError}
        </div>
      )}

      <StateRegion label={t('patchList.title')}>
      {/* A failed refresh leaves the previous rows of the same ring on screen, so it says so. */}
      {!held && error && patches.length > 0 && (
        <div className="mt-4">
          <ReadFailed
            variant="warning"
            message={t('patchList.errors.staleList', { message: t('patchList.errors.loadFailed') })}
            onRetry={catalog.reload}
            retrying={busy}
            testId="patch-list-stale-error"
          />
        </div>
      )}

      {held ? (
        <div className="mt-6"><UnreadableFilterState onClear={clearFilters} testId="patch-list-filter-unreadable" /></div>
      ) : loading ? (
        <div className="mt-6"><LoadingState layout="rows" columns={6} label={t('patchList.loading')} testId="patch-list-loading" /></div>
      ) : error && patches.length === 0 ? (
        <div className="mt-6">
          <LoadErrorState error={error} onRetry={catalog.reload} title={t('patchList.errors.loadFailed')} testId="patch-list-failed" />
        </div>
      ) : patches.length === 0 && filtered ? (
        <div className="mt-6"><NoMatchState object={t('patchList.object')} onClearFilters={clearFilters} testId="patch-list-no-match" />{showAll && <div className="mt-3 text-center">{showAll}</div>}</div>
      ) : patches.length === 0 && showAll ? (
        <div className="mt-6"><EmptyState title={t('patchList.needed.emptyTitle')} description={t('patchList.needed.emptyDescription')} testId="patch-list-none-needed" action={showAll} /></div>
      ) : patches.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            title={t('patchList.emptyTitle')}
            description={t('patchList.emptyDescription')}
            testId="patch-list-empty"
            action={onScan && (
              <button
                type="button"
                onClick={onScan}
                disabled={scanning}
                data-testid="patch-list-empty-scan"
                className="inline-flex items-center rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                {scanning ? t('patchesPage.actions.scanning') : t('patchesPage.actions.runScan')}
              </button>
            )}
          />
        </div>
      ) : (
        <div data-testid="patch-list-rows" aria-busy={busy || undefined} className={cn(busy && !catalog.reloading && 'opacity-60')}>
        <ResponsiveTable
          className="mt-6"
          table={
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="w-10 px-3 py-3">
                  <button
                    type="button"
                    onClick={() => changeTicks(togglePage)}
                    disabled={outdated}
                    className="flex items-center justify-center text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                    title={allPageSelected ? t('patchList.selection.deselectAll') : t('patchList.selection.selectAll')}
                    aria-label={allPageSelected ? t('patchList.selection.deselectAllPatches') : t('patchList.selection.selectAllPatches')}
                  >
                    {allPageSelected ? (
                      <CheckSquare className="h-4 w-4" />
                    ) : somePageSelected ? (
                      <Minus className="h-4 w-4" />
                    ) : (
                      <Square className="h-4 w-4" />
                    )}
                  </button>
                </th>
                {([
                  ['title', 'patchList.table.patch'],
                  ['severity', 'patchList.table.severity'],
                  ['source', 'patchList.table.source'],
                  ['os', 'patchList.table.os'],
                  ['releaseDate', 'patchList.table.release'],
                  ['approvalStatus', 'patchList.table.approval']
                ] as Array<[PatchSortKey, string]>).map(([key, label]) => {
                  const active = sortKey === key;
                  const SortIcon = active
                    ? sortDir === 'asc'
                      ? ChevronUp
                      : ChevronDown
                    : ChevronsUpDown;
                  return (
                    <th key={key} className={cn('px-3 py-3', COLUMN_CLASS[key])} aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <button
                        type="button"
                        onClick={() => handleSort(key)}
                        data-testid={`patch-sort-${key}`}
                        className={cn(
                          'group flex items-center gap-1 uppercase tracking-wide hover:text-foreground',
                          active ? 'text-foreground' : 'text-muted-foreground'
                        )}
                        title={t('patchList.sortBy', { label: t(/* i18n-dynamic */ label) })}
                      >
                        {t(/* i18n-dynamic */ label)}
                        <SortIcon className={cn('h-3.5 w-3.5', active ? 'opacity-100' : 'opacity-40 group-hover:opacity-70')} />
                      </button>
                    </th>
                  );
                })}
                {loadPatchDevices && <th className={cn('px-3 py-3', WIDE_COLUMN)}>{t('patchList.table.devices')}</th>}
                <th className="px-3 py-3 text-right">{t('patchList.table.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {patches.map(patch => {
                  const isSelected = selected.has(patch.id);

                  return (
                    <tr key={patch.id} data-focus-row={patch.id} className={cn('text-sm', isSelected && 'bg-primary/5')}>
                      <td className="w-10 px-3 py-3">
                        <button
                          type="button"
                          onClick={() => changeTicks(() => toggleSelect(patch))}
                          // These rows are on their way out: the search or the filter is another one by now.
                          disabled={outdated}
                          className="flex items-center justify-center text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                          aria-label={
                            isSelected
                              ? t('patchList.selection.deselectPatch', { title: patch.title })
                              : t('patchList.selection.selectPatch', { title: patch.title })
                          }
                        >
                          {isSelected ? (
                            <CheckSquare className="h-4 w-4 text-primary" />
                          ) : (
                            <Square className="h-4 w-4" />
                          )}
                        </button>
                      </td>
                      <td className={cn('px-3 py-3', COLUMN_CLASS.title)}>
                        {/* Its text asks for no width of its own, so a long title takes none from the buttons. */}
                        <div className="w-0 min-w-full">
                        {renderTitleCell(patch)}
                        {/* Fields whose columns are hidden at this width repeat here. */}
                        <div
                          data-testid={`patch-row-${patch.id}-meta`}
                          className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
                        >
                          <span
                            title={patch.severitySource === 'derived' ? t('patchList.severity.derivedTooltip') : undefined}
                            data-testid={`patch-row-${patch.id}-severity-chip`}
                            className={cn(
                              'inline-flex w-fit items-center rounded-full border px-2 py-0.5 text-[10px] font-medium min-[1400px]:hidden',
                              severityConfig[patch.severity].color
                            )}
                          >
                            {t(/* i18n-dynamic */ severityConfig[patch.severity].labelKey)}
                          </span>
                          <span className="min-[1800px]:hidden">{sourceLabel(t, patch.source)} · {osLabel(patch)}</span>
                          {loadPatchDevices && (patch.outstandingDeviceCount ?? 0) > 0 && (
                            <span className="min-[1400px]:hidden">
                              {renderDevicesCell(patch, `patch-row-${patch.id}-devices-compact`)}
                            </span>
                          )}
                        </div>
                        </div>
                      </td>
                      <td className={cn('px-3 py-3', COLUMN_CLASS.severity)}>{renderSeverityBadge(patch)}</td>
                      <td className={cn('px-3 py-3 text-muted-foreground', COLUMN_CLASS.source)}>{sourceLabel(t, patch.source)}</td>
                      <td className={cn('px-3 py-3 text-muted-foreground', COLUMN_CLASS.os)}>{osLabel(patch)}</td>
                      <td className={cn('px-3 py-3 text-muted-foreground', COLUMN_CLASS.releaseDate)}>{renderReleaseDate(patch)}</td>
                      <td className="px-3 py-3">{renderApprovalBadge(patch)}</td>
                      {loadPatchDevices && <td className={cn('px-3 py-3', WIDE_COLUMN)}>{renderDevicesCell(patch)}</td>}
                      <td className="px-3 py-3">{renderRowActions(patch)}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
          }
          cards={
            patches.map(patch => {
                const isSelected = selected.has(patch.id);
                return (
                  <DataCard key={patch.id} rowId={patch.id} className={isSelected ? 'bg-primary/5' : undefined}>
                    <div className="flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() => changeTicks(() => toggleSelect(patch))}
                        // These rows are on their way out: the search or the filter is another one by now.
                        disabled={outdated}
                        className="mt-0.5 flex shrink-0 items-center justify-center text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                        aria-label={
                          isSelected
                            ? t('patchList.selection.deselectPatch', { title: patch.title })
                            : t('patchList.selection.selectPatch', { title: patch.title })
                        }
                      >
                        {isSelected ? (
                          <CheckSquare className="h-4 w-4 text-primary" />
                        ) : (
                          <Square className="h-4 w-4" />
                        )}
                      </button>
                      <div className="min-w-0 flex-1">{renderTitleCell(patch)}</div>
                    </div>
                    <div className="mt-3 space-y-2 border-t pt-3">
                      <CardField label={t('patchList.table.severity')}>{renderSeverityBadge(patch)}</CardField>
                      <CardField label={t('patchList.table.source')}>
                        <span className="text-muted-foreground">{sourceLabel(t, patch.source)}</span>
                      </CardField>
                      <CardField label={t('patchList.table.os')}>
                        <span className="text-muted-foreground">{osLabel(patch)}</span>
                      </CardField>
                      <CardField label={t('patchList.table.release')}>
                        <span className="text-muted-foreground">{renderReleaseDate(patch)}</span>
                      </CardField>
                      <CardField label={t('patchList.table.approval')}>{renderApprovalBadge(patch)}</CardField>
                      {loadPatchDevices && (
                        <CardField label={t('patchList.table.devices')}>{renderDevicesCell(patch)}</CardField>
                      )}
                    </div>
                    <CardActions>{renderRowActions(patch)}</CardActions>
                  </DataCard>
                );
              })
          }
        />
        </div>
      )}
      </StateRegion>

      {!held && total !== null && total > 0 && (
        <div className="mt-4">
          <ListPager
            page={shownPage(view.page, view.pageSize, total, busy)}
            pageSize={view.pageSize}
            pageSizes={PATCH_PAGE_SIZES}
            total={total}
            pageRowCount={patches.length}
            onPageChange={(page) => update({ page })}
            onPageSizeChange={(size) => update({ pageSize: size === DEFAULT_PATCH_PAGE_SIZE ? null : (size as PatchPageSize), page: 1 })}
            busy={busy}
            testId="patch-list-pager"
          />
        </div>
      )}
    </div>
  );
}
