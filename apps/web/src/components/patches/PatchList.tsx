import { useEffect, useMemo, useState, useCallback } from 'react';
import {
  Search,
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
import { FilterSelect } from '../shared/FilterSelect';
import ReadFailed from '../shared/ReadFailed';
import { EmptyState, LoadErrorState, LoadingState, NoMatchState, StateRegion, type LoadError } from '../shared/states';
import { formatDateOnly } from '../../lib/dateOnly';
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
  /** Deploy on one approved row, or once for all ticked approved rows. */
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
  /** The search text, when the page keeps it (in the address). Without it the list keeps its own. */
  search?: string;
  onSearchChange?: (search: string) => void;
  /** A filter the page applied before passing `patches`. */
  hostFilter?: { clear(): void };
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

type SortKey = 'title' | 'severity' | 'source' | 'os' | 'releaseDate' | 'approvalStatus';

// The name column takes the flexible width; secondary columns drop out below
// the breakpoint where they would squeeze it to a few characters (#14316).
// Severity, release and devices stay columns from 1400px (laptop width) up;
// source and OS only from 2xl. Hidden fields repeat under the name.
const WIDE_COLUMN = 'hidden min-[1400px]:table-cell';
const COLUMN_CLASS: Partial<Record<SortKey, string>> = {
  title: 'min-w-[16rem] w-full',
  severity: WIDE_COLUMN,
  source: 'hidden 2xl:table-cell',
  os: 'hidden 2xl:table-cell',
  releaseDate: WIDE_COLUMN,
};
type SortDir = 'asc' | 'desc';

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

/**
 * The listed ring's own rules approve it. Not the same as an approval: Deploy
 * takes only patches a person approved, the ring's go with the scheduled run.
 */
const isApprovedByRing = (patch: Patch): boolean => patch.approvalStatus === 'pending' && patch.approvedByRing === true;
/** The status a row stands for in the filter and the sort. */
const listedStatus = (patch: Patch): PatchApprovalStatus => (isApprovedByRing(patch) ? 'approved' : patch.approvalStatus);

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
  search,
  onSearchChange,
  hostFilter,
  onScan,
  scanning,
  loadPatchDevices
}: PatchListProps) {
  const { t } = useTranslation('patches');
  const [ownQuery, setOwnQuery] = useState('');
  const query = search ?? ownQuery;
  const setQuery = onSearchChange ?? setOwnQuery;
  const [severityFilter, setSeverityFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [osFilter, setOsFilter] = useState<string>('all');
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(initialPageSize);
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [bulkLoading, setBulkLoading] = useState(false);

  // Clicking a header toggles direction when it's already the active sort,
  // otherwise selects that column ascending. Resetting to page 1 keeps the
  // user from landing on an out-of-range page after a re-sort.
  const handleSort = useCallback((key: SortKey) => {
    setSortKey(prevKey => {
      if (prevKey === key) {
        setSortDir(prevDir => (prevDir === 'asc' ? 'desc' : 'asc'));
        return key;
      }
      setSortDir('asc');
      return key;
    });
    setCurrentPage(1);
  }, []);

  const availableSources = useMemo(() => {
    const sources = new Set(patches.map(patch => patch.source));
    return Array.from(sources).sort();
  }, [patches]);

  const availableOs = useMemo(() => {
    const osList = new Set(patches.map(patch => patch.os));
    return Array.from(osList).sort();
  }, [patches]);

  const filteredPatches = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return patches.filter(patch => {
      const matchesQuery =
        normalizedQuery.length === 0
          ? true
          : patch.title.toLowerCase().includes(normalizedQuery) ||
            patch.description?.toLowerCase().includes(normalizedQuery);
      const matchesSeverity = severityFilter === 'all' ? true : patch.severity === severityFilter;
      const matchesStatus = statusFilter === 'all' ? true : listedStatus(patch) === statusFilter;
      const matchesOs = osFilter === 'all' ? true : patch.os === osFilter;
      const matchesSource = sourceFilter === 'all' ? true : patch.source === sourceFilter;

      return matchesQuery && matchesSeverity && matchesStatus && matchesOs && matchesSource;
    });
  }, [patches, query, severityFilter, statusFilter, osFilter, sourceFilter]);

  const filtered = query.trim() !== '' || hostFilter !== undefined
    || [severityFilter, statusFilter, osFilter, sourceFilter].some((value) => value !== 'all');
  const clearFilters = () => {
    setQuery('');
    for (const reset of [setSeverityFilter, setStatusFilter, setOsFilter, setSourceFilter]) reset('all');
    hostFilter?.clear();
    setCurrentPage(1);
  };

  const sortedPatches = useMemo(() => {
    if (!sortKey) return filteredPatches;
    const dirFactor = sortDir === 'asc' ? 1 : -1;
    // Copy before sort so we don't mutate the memoized filtered array.
    return [...filteredPatches].sort((a, b) => compareBySort(a, b, sortKey) * dirFactor);
  }, [filteredPatches, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sortedPatches.length / pageSize));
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

  const [approveOpen, setApproveOpen] = useState(false);
  // A question whose patches are gone is over: it must not come back by itself
  // about others that are ticked later.
  useEffect(() => {
    if (selectedApprovableIds.length === 0) setApproveOpen(false);
  }, [selectedApprovableIds.length]);

  const handleBulkApprove = useCallback(async () => {
    if (!onBulkApprove || selectedApprovableIds.length === 0) return;
    setBulkLoading(true);
    setBulkError(undefined);
    try {
      await onBulkApprove(selectedApprovableIds);
      clearSelection();
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : t('patchList.errors.approvePatches'));
    } finally {
      setBulkLoading(false);
      setApproveOpen(false);
    }
  }, [onBulkApprove, selectedApprovableIds, clearSelection, t]);

  const [declineOpen, setDeclineOpen] = useState(false);
  useEffect(() => {
    if (selectedDeclinableIds.length === 0) setDeclineOpen(false);
  }, [selectedDeclinableIds.length]);

  const handleBulkDecline = useCallback(async (scope: DeclineScope) => {
    if (!onBulkDecline || selectedDeclinableIds.length === 0) return;
    setBulkLoading(true);
    setBulkError(undefined);
    try {
      await onBulkDecline(selectedDeclinableIds, scope);
      clearSelection();
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : t('patchList.errors.declinePatches'));
    } finally {
      setBulkLoading(false);
      setDeclineOpen(false);
    }
  }, [onBulkDecline, selectedDeclinableIds, clearSelection, t]);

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

  const renderRowActions = (patch: Patch) => (
    <div className="flex items-center justify-end gap-2">
      {patch.approvalStatus === 'approved' ? (
        <>
          <button
            type="button"
            onClick={() => onDeploy?.([patch])}
            data-testid={`patch-row-${patch.id}-deploy`}
            className="inline-flex h-8 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            <Download className="h-3.5 w-3.5" />
            {t('patchList.actions.deploy')}
          </button>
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
        data-testid={`patch-row-${patch.id}-details`}
        className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        {t('patchList.actions.details')}
      </button>
    </div>
  );

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-lg font-semibold">{t('patchList.title')}</h2>
          {!(patches.length === 0 && (loading || error)) && (
            <p className="text-sm text-muted-foreground">
              {t('patchList.summary', { shown: filteredPatches.length, total: patches.length })}
            </p>
          )}
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center flex-wrap">
          <div className="relative">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              placeholder={t('patchList.searchPlaceholder')}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setCurrentPage(1);
              }}
              className="h-10 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring sm:w-48"
            />
          </div>
          <FilterSelect
            label={t('patchList.filters.severityLabel')}
            value={severityFilter}
            onChange={event => {
              setSeverityFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="w-full sm:w-36"
          >
            <option value="all">{t('patchList.filters.allSeverities')}</option>
            <option value="critical">{t('patchList.severity.critical')}</option>
            <option value="important">{t('patchList.severity.important')}</option>
            <option value="moderate">{t('patchList.severity.moderate')}</option>
            <option value="low">{t('patchList.severity.low')}</option>
            <option value="unrated">{t('patchList.severity.unrated')}</option>
          </FilterSelect>
          <FilterSelect
            label={t('patchList.filters.statusLabel')}
            value={statusFilter}
            onChange={event => {
              setStatusFilter(event.target.value);
              setCurrentPage(1);
            }}
            className="w-full sm:w-36"
          >
            <option value="all">{t('patchList.filters.allStatus')}</option>
            <option value="pending">{t('patchList.approval.pending')}</option>
            <option value="approved">{t('patchList.approval.approved')}</option>
            <option value="declined">{t('patchList.approval.declined')}</option>
            <option value="deferred">{t('patchList.approval.deferred')}</option>
          </FilterSelect>
          <button
            type="button"
            onClick={() => setShowMoreFilters(prev => !prev)}
            className={cn(
              'h-10 rounded-md px-3 text-sm font-medium',
              showMoreFilters || sourceFilter !== 'all' || osFilter !== 'all'
                ? 'text-foreground'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {showMoreFilters ? t('patchList.filters.lessFilters') : t('patchList.filters.moreFilters')}
            {(sourceFilter !== 'all' || osFilter !== 'all') && !showMoreFilters && (
              <span className="ml-1 inline-flex h-4 w-4 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground">
                {(sourceFilter !== 'all' ? 1 : 0) + (osFilter !== 'all' ? 1 : 0)}
              </span>
            )}
          </button>
          {showMoreFilters && (
            <>
              <FilterSelect
                label={t('patchList.filters.sourceLabel')}
                value={sourceFilter}
                onChange={event => {
                  setSourceFilter(event.target.value);
                  setCurrentPage(1);
                }}
                className="w-full sm:w-40"
              >
                <option value="all">{t('patchList.filters.allSources')}</option>
                {availableSources.map(source => (
                  <option key={source} value={source}>
                    {source}
                  </option>
                ))}
              </FilterSelect>
              <FilterSelect
                label={t('patchList.filters.osLabel')}
                value={osFilter}
                onChange={event => {
                  setOsFilter(event.target.value);
                  setCurrentPage(1);
                }}
                className="w-full sm:w-32"
              >
                <option value="all">{t('patchList.filters.allOs')}</option>
                {availableOs.map(os => (
                  <option key={os} value={os}>
                    {os}
                  </option>
                ))}
              </FilterSelect>
            </>
          )}
        </div>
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
              data-testid="patch-select-all-matching"
              className="text-sm font-medium text-primary underline-offset-2 hover:underline"
            >
              {t('patchList.selection.selectAllMatching', { count: matchingIds.length })}
            </button>
          )}
          <div className="h-4 w-px bg-border" />
          {onBulkApprove && selectedApprovableIds.length > 0 && (
            <button
              type="button"
              onClick={() => setApproveOpen(true)}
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
              onClick={() => setDeclineOpen(true)}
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
              disabled={bulkLoading}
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

      {approveOpen && selectedApprovableIds.length > 0 && (
        <PatchBulkApproveDialog
          count={selectedApprovableIds.length}
          deferredUntil={selectedDeferredUntil}
          ring={ring}
          isLoading={bulkLoading}
          // Escape does not end a run either; its result is said here.
          onClose={() => { if (!bulkLoading) setApproveOpen(false); }}
          onConfirm={() => void handleBulkApprove()}
        />
      )}

      {declineOpen && selectedDeclinableIds.length > 0 && (
        <PatchBulkDeclineDialog
          count={selectedDeclinableIds.length}
          approvedCount={selectedApprovedIds.length}
          ring={ring}
          isLoading={bulkLoading}
          onClose={() => { if (!bulkLoading) setDeclineOpen(false); }}
          onConfirm={(scope) => void handleBulkDecline(scope)}
        />
      )}

      {bulkError && (
        <div role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2 text-sm text-destructive-ink">
          {bulkError}
        </div>
      )}

      <StateRegion label={t('patchList.title')}>
      {/* A failed refresh leaves the previous rows of the same ring on screen, so it says so. */}
      {!loading && error && patches.length > 0 && (
        <div className="mt-4">
          <ReadFailed
            variant="warning"
            message={t('patchList.errors.staleList', { message: t('patchList.errors.loadFailed') })}
            onRetry={() => onRetry?.()}
            testId="patch-list-stale-error"
          />
        </div>
      )}

      {loading ? (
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
                <th className="w-10 px-4 py-3">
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
                    <th key={key} className={cn('px-4 py-3', COLUMN_CLASS[key])} aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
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
                {loadPatchDevices && <th className={cn('px-4 py-3', WIDE_COLUMN)}>{t('patchList.table.devices')}</th>}
                <th className="px-4 py-3 text-right">{t('patchList.table.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {paginatedPatches.map(patch => {
                  const isSelected = selectedIds.has(patch.id);

                  return (
                    <tr key={patch.id} className={cn('text-sm', isSelected && 'bg-primary/5')}>
                      <td className="w-10 px-4 py-3">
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
                      <td className={cn('px-4 py-3', COLUMN_CLASS.title)}>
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
                          <span className="2xl:hidden">{patch.source} · {patch.os}</span>
                          {loadPatchDevices && (patch.outstandingDeviceCount ?? 0) > 0 && (
                            <span className="min-[1400px]:hidden">
                              {renderDevicesCell(patch, `patch-row-${patch.id}-devices-compact`)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className={cn('px-4 py-3', COLUMN_CLASS.severity)}>{renderSeverityBadge(patch)}</td>
                      <td className={cn('px-4 py-3 text-muted-foreground', COLUMN_CLASS.source)}>{patch.source}</td>
                      <td className={cn('px-4 py-3 text-muted-foreground', COLUMN_CLASS.os)}>{patch.os}</td>
                      <td className={cn('px-4 py-3 text-muted-foreground', COLUMN_CLASS.releaseDate)}>{renderReleaseDate(patch)}</td>
                      <td className="px-4 py-3">{renderApprovalBadge(patch)}</td>
                      {loadPatchDevices && <td className={cn('px-4 py-3', WIDE_COLUMN)}>{renderDevicesCell(patch)}</td>}
                      <td className="px-4 py-3">{renderRowActions(patch)}</td>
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
                  <DataCard key={patch.id} className={isSelected ? 'bg-primary/5' : undefined}>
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
                        <span className="text-muted-foreground">{patch.source}</span>
                      </CardField>
                      <CardField label={t('patchList.table.os')}>
                        <span className="text-muted-foreground">{patch.os}</span>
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

      {!loading && !(error && patches.length === 0) && (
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
                setPageSize(Number(event.target.value));
                setCurrentPage(1);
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
                  onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                  disabled={currentPage === 1}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border disabled:opacity-50"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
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
