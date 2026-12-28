import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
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
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion, type LoadError } from '../shared/states';
import { formatDateOnly } from '../../lib/dateOnly';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import type { FilterBarState } from '../shared/filter/types';
import { useListFocus } from '../shared/list/useListFocus';
import { useListHashState } from '../shared/list/useListHashState';
import PatchFilterBar from './PatchFilterBar';
import { sourceLabel } from './patchListFilterCatalog';
import { isApprovedByRing, listedStatus, matchesPatchFilter, patchListFilterSupports, patchSearch } from './patchListFilterQuery';
import { PATCHES_TABS, PATCH_LIST_HASH_PREFIX } from './patchesHash';
import { showToast } from '../shared/Toast';
import { usePatchSelection } from './usePatchSelection';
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
  patches: Patch[];
  onReview?: (patch: Patch) => void;
  /** Deploy on one approved row, or once for all ticked approved rows. Left out for a viewer who may not install. */
  onDeploy?: (patches: Patch[]) => void;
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
  /** Initial rows-per-page; user can change it via the page-size selector. */
  initialPageSize?: number;
  loading?: boolean;
  /** Why the patches could not be read. */
  error?: LoadError | null;
  onRetry?: () => unknown;
  /** Which patches were asked for (the ring, and whether only its held ones): with another one the list starts again. */
  listKey?: string;
  /** A filter the page applied before passing `patches`; the bar shows it as a chip, and Clear ends it too. */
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

const SORT_KEYS = ['title', 'severity', 'source', 'os', 'releaseDate', 'approvalStatus'] as const;
type SortKey = (typeof SORT_KEYS)[number];
const isSortKey = (key: string): key is SortKey => (SORT_KEYS as readonly string[]).includes(key);

// The name column takes the flexible width; secondary columns drop out below
// the breakpoint where they would squeeze it to a few characters (#14316).
// Severity, release and devices stay columns from 1400px (laptop width) up;
// source and OS only from 1800px. Hidden fields repeat under the name.
const WIDE_COLUMN = 'hidden min-[1400px]:table-cell';
const COLUMN_CLASS: Partial<Record<SortKey, string>> = {
  title: 'min-w-[16rem] min-[1800px]:w-full',
  severity: WIDE_COLUMN,
  source: 'hidden min-[1800px]:table-cell',
  os: 'hidden min-[1800px]:table-cell',
  releaseDate: WIDE_COLUMN,
};

const PAGE_SIZE_OPTIONS = [25, 50, 100, 200] as const;
const DEFAULT_PAGE_SIZE = 25;

// Semantic ordering for severity / approval so a sort reflects priority rather
// than raw alphabetical order of the enum value.
//
// Server-side sort: the API's sortBy=severity orders the resolved
// `patch_severity` enum (routes/patches/list.ts), and Postgres sorts enums in
// declaration order (critical, important, moderate, low, unknown) — the same
// priority as this client-side rank. The web still sorts/paginates 100%
// client-side and never sends sortBy/sortDir. Note that `os` and
// `approvalStatus` are SortKeys here with no matching column in the API's
// PATCH_SORT_COLUMNS — they can't be pushed down without server-side support.
//
// The "never disagree" claim has one limit: PatchesPage walks at most
// PATCH_FETCH_MAX_PAGES x 200 = 5,000 patches. Past that the client holds only
// the newest 5,000 by createdAt (and renders a truncation notice saying so), so
// a server-side severity sort would rank a DIFFERENT subset than this one does.
const severityRank: Record<PatchSeverity, number> = {
  critical: 0,
  important: 1,
  moderate: 2,
  low: 3,
  unrated: 4
};

const approvalRank: Record<PatchApprovalStatus, number> = {
  pending: 0,
  deferred: 1,
  approved: 2,
  declined: 3
};

function compareBySort(a: Patch, b: Patch, key: SortKey): number {
  switch (key) {
    case 'severity':
      return severityRank[a.severity] - severityRank[b.severity];
    case 'approvalStatus':
      return approvalRank[listedStatus(a)] - approvalRank[listedStatus(b)];
    case 'releaseDate': {
      const at = new Date(a.releaseDate).getTime();
      const bt = new Date(b.releaseDate).getTime();
      const aValid = Number.isNaN(at) ? -Infinity : at;
      const bValid = Number.isNaN(bt) ? -Infinity : bt;
      return aValid - bValid;
    }
    default:
      return String(a[key] ?? '').localeCompare(String(b[key] ?? ''), undefined, {
        sensitivity: 'base'
      });
  }
}

/** What a bulk question asks about: the ticked rows it counts, and the ring it was asked in. */
interface BulkQuestion {
  kind: 'approve' | 'decline';
  ids: string[];
  approvedCount: number;
  deferredUntil: Array<string | null>;
  ring: NonNullable<PatchListProps['ring']> | null;
}

export default function PatchList({
  patches,
  onReview,
  onDeploy,
  onView,
  onUnapprove,
  onBulkApprove,
  onBulkDecline,
  ring = null,
  approvalDisabledReason,
  initialPageSize = DEFAULT_PAGE_SIZE,
  loading,
  error,
  onRetry,
  listKey,
  hostFilter,
  onScan,
  scanning,
  loadPatchDevices
}: PatchListProps) {
  const { t } = useTranslation('patches');
  // The filter, search, sort, page and rows per page live in the address (`patches.*`).
  const { state: hash, update, setFilter } = useListHashState({ hashPrefix: PATCH_LIST_HASH_PREFIX, knownTabs: PATCHES_TABS });
  const { filter, unreadableFilter, search } = hash;
  const supports = useMemo(() => patchListFilterSupports(t), [t]);
  const unreadable = unreadableFilter !== undefined;
  // One that cannot be applied shows no rows, and never the rows of the rest of it.
  const held = unreadable || (filter !== null && !supports(filter).ok);
  const sortKey = hash.sort && isSortKey(hash.sort.key) ? hash.sort.key : null;
  const sortDir = hash.sort?.dir ?? 'asc';
  const pageSize = hash.pageSize !== null && (PAGE_SIZE_OPTIONS as readonly number[]).includes(hash.pageSize) ? hash.pageSize : initialPageSize;

  // The page wrote the address of the other list; its page of rows is not this one's.
  const lastListKey = useRef(listKey);
  useEffect(() => {
    if (lastListKey.current === listKey) return;
    lastListKey.current = listKey;
    update({});
  }, [listKey, update]);

  // Clicking a header toggles direction when it's already the active sort,
  // otherwise selects that column ascending. Resetting to page 1 keeps the
  // user from landing on an out-of-range page after a re-sort.
  const handleSort = (key: SortKey) =>
    update({ sort: { key, dir: sortKey === key && sortDir === 'asc' ? 'desc' : 'asc' }, page: 1 });

  const searchIn = useMemo(() => patchSearch(patches), [patches]);
  const found = useMemo(() => searchIn(search), [searchIn, search]);
  const filteredPatches = useMemo(() => (held ? [] : found.filter((patch) => matchesPatchFilter(patch, filter))), [found, filter, held]);

  const filtered = search !== '' || filter !== null || hostFilter !== undefined;
  const clearFilters = () => {
    update({ filter: null, search: '' });
    hostFilter?.clear();
  };
  // Whether the rows are known to be those of the list asked for.
  const rowsKnown = !loading && !(error && patches.length === 0);
  const barState: FilterBarState = {
    filter,
    setFilter,
    search,
    setSearch: (next) => update({ search: next }),
    clearFilters,
    unreadable,
    unreadableFilter,
    listKey,
  };

  const sortedPatches = useMemo(() => {
    if (!sortKey) return filteredPatches;
    const dirFactor = sortDir === 'asc' ? 1 : -1;
    // Copy before sort so we don't mutate the memoized filtered array.
    return [...filteredPatches].sort((a, b) => compareBySort(a, b, sortKey) * dirFactor);
  }, [filteredPatches, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sortedPatches.length / pageSize));
  const currentPage = Math.min(hash.page, totalPages);
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedPatches = sortedPatches.slice(startIndex, startIndex + pageSize);

  const paginatedIds = useMemo(() => paginatedPatches.map(p => p.id), [paginatedPatches]);
  // Every patch matching the active filters, across all pages PatchesPage
  // managed to load — backs the "select all N matching" action so approving a
  // >1-page result set doesn't require a select-all click per page (#3157). If
  // the catalog was truncated at the fetch cap this is a subset of what truly
  // matches; PatchesPage renders its truncation notice for exactly that case.
  const matchingIds = useMemo(() => sortedPatches.map(p => p.id), [sortedPatches]);
  const {
    selectedIds,
    allPageSelected,
    somePageSelected,
    allMatchingSelected,
    selectAllMatching,
    toggleSelect,
    toggleSelectAll,
    clearSelection,
  } = usePatchSelection(paginatedIds, matchingIds);

  const selectedPatches = useMemo(
    () => patches.filter(p => selectedIds.has(p.id)),
    [patches, selectedIds]
  );

  // Approve only makes sense for a not-yet-decided row (approving an already
  // approved/declined row is a no-op the API doesn't need a bulk path for).
  const selectedApprovableIds = useMemo(
    () => selectedPatches.filter(p => p.approvalStatus !== 'approved' && p.approvalStatus !== 'declined').map(p => p.id),
    [selectedPatches]
  );
  // Deferred rows are among them, and an approval is the newer decision: it ends the deferral.
  const selectedDeferredUntil = useMemo(
    () => selectedPatches.filter(p => p.approvalStatus === 'deferred').map(p => p.deferUntil ?? null),
    [selectedPatches]
  );

  // Decline is meaningful for anything not already declined — INCLUDING
  // approved rows (#5585: bulk decline used to exclude them entirely, which
  // was the whole bug: there was no way to unapprove more than one patch at
  // a time from the UI).
  const selectedDeclinableIds = useMemo(
    () => selectedPatches.filter(p => p.approvalStatus !== 'declined').map(p => p.id),
    [selectedPatches]
  );

  const selectedApprovedIds = useMemo(
    () => selectedPatches.filter(p => p.approvalStatus === 'approved').map(p => p.id),
    [selectedPatches]
  );

  const [bulkError, setBulkError] = useState<string>();

  const [asked, setAsked] = useState<'approve' | 'decline' | null>(null);
  /** The run that goes on, with what its question said: the list under it can be another one by now. */
  const [running, setRunning] = useState<BulkQuestion | null>(null);
  const bulkLoading = running !== null;
  const question: BulkQuestion | null = running ?? (
    asked === 'approve' && selectedApprovableIds.length > 0
      ? { kind: 'approve', ids: selectedApprovableIds, approvedCount: 0, deferredUntil: selectedDeferredUntil, ring }
      : asked === 'decline' && selectedDeclinableIds.length > 0
        ? { kind: 'decline', ids: selectedDeclinableIds, approvedCount: selectedApprovedIds.length, deferredUntil: [], ring }
        : null
  );
  // A question whose patches are gone is over: it must not come back by itself
  // about others that are ticked later.
  useEffect(() => {
    if (question === null) setAsked(null);
  }, [question === null]);

  // The ticks and an open question belong to the rows that the filter and the search showed.
  const view = JSON.stringify([listKey, filter, unreadableFilter, search]);
  const [lastView, setLastView] = useState(view);
  if (lastView !== view) {
    setLastView(view);
    clearSelection();
    setAsked(null);
    setBulkError(undefined);
  }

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

  // #9533: distinct catalog entries can share a title (one update id per OS
  // build, or the same app from two feeds). Side by side with identical Review
  // buttons they read as one patch listed twice, so rows whose title repeats in
  // the current view say what tells them apart.
  const repeatedTitles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of filteredPatches) {
      const key = p.title.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts].filter(([, n]) => n > 1).map(([key]) => key));
  }, [filteredPatches]);

  const disambiguator = (patch: Patch): string | null => {
    if (!repeatedTitles.has(patch.title.trim().toLowerCase())) return null;
    const parts = [
      patch.version ? t('patchList.disambiguator.version', { version: patch.version }) : null,
      patch.externalId ? t('patchList.disambiguator.id', { id: patch.externalId }) : null,
    ].filter((p): p is string => p !== null);
    return parts.length > 0 ? parts.join(' · ') : null;
  };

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
          {t('patchList.installFailure.badgeDevices', { count: failure.deviceCount })}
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
              className="inline-flex h-8 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" />
              {t('patchList.actions.deploy')}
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

  const focusRoot = useRef<HTMLDivElement>(null);
  useListFocus(focusRoot, t('patchList.title'));

  return (
    <div ref={focusRoot} className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-start gap-4">
        <div>
          <h2 className="text-lg font-semibold">{t('patchList.title')}</h2>
          {/* The line keeps its place while its numbers are those of other rows. */}
          <p className="min-h-5 text-sm text-muted-foreground">
            {rowsKnown && !held && t('patchList.summary', { shown: filteredPatches.length, total: patches.length })}
          </p>
        </div>
        <PatchFilterBar
          state={barState}
          supports={supports}
          found={rowsKnown && !held ? found : null}
          presetChip={hostFilter && { label: hostFilter.label, testId: hostFilter.testId, onRemove: hostFilter.clear, clearedWithFilters: true }}
        />
      </div>

      {/* Bulk action toolbar */}
      {selectedIds.size > 0 && (
        <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border bg-muted/50 px-4 py-3">
          <span className="text-sm font-medium">
            {t('patchList.selection.selected', { count: selectedIds.size })}
          </span>
          {/* The header checkbox only ever covers the visible page, so once the
              filtered set spans more than one page offer a one-click way to
              take the whole thing (#3157). This lives inside the bulk toolbar,
              so it only appears after at least one row is selected. */}
          {!allMatchingSelected && matchingIds.length > paginatedIds.length && (
            <button
              type="button"
              onClick={selectAllMatching}
              disabled={loading || bulkLoading}
              data-testid="patch-select-all-matching"
              className="text-sm font-medium text-primary underline-offset-2 hover:underline disabled:opacity-50"
            >
              {t('patchList.selection.selectAllMatching', { count: matchingIds.length })}
            </button>
          )}
          <div className="h-4 w-px bg-border" />
          {onBulkApprove && selectedApprovableIds.length > 0 && (
            <button
              type="button"
              onClick={() => setAsked('approve')}
              // While another ring is read, the ticked rows are still the ring's before.
              disabled={loading || bulkLoading || approvalDisabledReason !== undefined}
              title={approvalDisabledReason}
              data-testid="patch-bulk-approve"
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle className="h-3.5 w-3.5" />}
              {t('patchList.actions.approveCount', { count: selectedApprovableIds.length })}
            </button>
          )}
          {onBulkDecline && selectedDeclinableIds.length > 0 && (
            <button
              type="button"
              onClick={() => setAsked('decline')}
              disabled={loading || bulkLoading || approvalDisabledReason !== undefined}
              title={approvalDisabledReason}
              data-testid="patch-bulk-decline"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 text-xs font-medium text-destructive-ink hover:bg-destructive/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {bulkLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
              {t('patchList.actions.declineCount', { count: selectedDeclinableIds.length })}
            </button>
          )}
          {onDeploy && selectedApprovedIds.length > 0 && (
            <button
              type="button"
              onClick={() => onDeploy(selectedPatches.filter(p => p.approvalStatus === 'approved'))}
              disabled={loading || bulkLoading}
              data-testid="patch-bulk-deploy"
              className="inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" />
              {t('patchList.actions.deployCount', { count: selectedApprovedIds.length })}
            </button>
          )}
          <button
            type="button"
            onClick={clearSelection}
            className="ml-auto h-8 rounded-md px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {t('patchList.actions.clearSelection')}
          </button>
        </div>
      )}

      {question?.kind === 'approve' && (
        <PatchBulkApproveDialog
          count={question.ids.length}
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
      {!loading && !held && error && patches.length > 0 && (
        <div className="mt-4">
          <ReadFailed
            variant="warning"
            message={t('patchList.errors.staleList', { message: t('patchList.errors.loadFailed') })}
            onRetry={() => onRetry?.()}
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
          <LoadErrorState error={error} onRetry={() => onRetry?.()} title={t('patchList.errors.loadFailed')} testId="patch-list-failed" />
        </div>
      ) : sortedPatches.length === 0 && filtered ? (
        <div className="mt-6"><NoMatchState object={t('patchList.object')} onClearFilters={clearFilters} testId="patch-list-no-match" /></div>
      ) : sortedPatches.length === 0 ? (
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
        <ResponsiveTable
          className="mt-6"
          table={
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="w-10 px-3 py-3">
                  <button
                    type="button"
                    onClick={toggleSelectAll}
                    className="flex items-center justify-center text-muted-foreground hover:text-foreground"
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
                ] as Array<[SortKey, string]>).map(([key, label]) => {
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
              {paginatedPatches.map(patch => {
                  const isSelected = selectedIds.has(patch.id);

                  return (
                    <tr key={patch.id} data-focus-row={patch.id} className={cn('text-sm', isSelected && 'bg-primary/5')}>
                      <td className="w-10 px-3 py-3">
                        <button
                          type="button"
                          onClick={() => toggleSelect(patch.id)}
                          className="flex items-center justify-center text-muted-foreground hover:text-foreground"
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
            paginatedPatches.map(patch => {
                const isSelected = selectedIds.has(patch.id);
                return (
                  <DataCard key={patch.id} rowId={patch.id} className={isSelected ? 'bg-primary/5' : undefined}>
                    <div className="flex items-start gap-3">
                      <button
                        type="button"
                        onClick={() => toggleSelect(patch.id)}
                        className="mt-0.5 flex shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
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
      )}
      </StateRegion>

      {rowsKnown && !held && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
          <div className="flex items-center gap-2">
            <label htmlFor="patch-page-size" className="whitespace-nowrap">
              {t('patchList.pagination.rowsPerPage')}
            </label>
            <select
              id="patch-page-size"
              data-testid="patch-page-size"
              value={pageSize}
              onChange={event => {
                const size = Number(event.target.value) as (typeof PAGE_SIZE_OPTIONS)[number];
                update({ pageSize: size === initialPageSize ? null : size, page: 1 });
              }}
              className="h-8 rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              {PAGE_SIZE_OPTIONS.map(size => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </div>
          {totalPages > 1 && (
            <div className="flex items-center gap-3">
              <span>
                {t('patchList.pagination.pageStatus', { current: currentPage, total: totalPages })}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => update({ page: currentPage - 1 })}
                  data-testid="patch-page-previous"
                  disabled={currentPage === 1}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => update({ page: currentPage + 1 })}
                  data-testid="patch-page-next"
                  disabled={currentPage === totalPages}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
