import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Package,
  Search,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  X,
  Box,
  ArrowUpCircle,
  Trash2,
  Loader2,
  AlertTriangle,
  CheckCircle2
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '../../lib/runAction';
import { WINGET_PACKAGE_ID_RE } from '../../lib/packageIdValidation';
import { showToast } from '../shared/Toast';
import { parseHeldUpdateRefusal } from '@/lib/api/heldVersions';
import HeldVersionDialog from './HeldVersionDialog';
import { outcomeFromCommand, uninstallKey, unreadableOutcome, UNINSTALL_POLL_MAX_MS, type UninstallOutcome } from './softwareUninstallOutcome';

// Uninstalls can run for many minutes (server timeout is 30), so poll gently.
const UNINSTALL_POLL_MS = 5_000;
// Prefix of the winget ids the agent reports for third-party updates.
const WINGET_ID_PREFIX = 'winget:';

function isApplePublisher(publisher: string): boolean {
  const p = publisher.toLowerCase();
  return p === 'apple' || p === 'apple inc.' || p === 'apple inc' || p === 'com.apple' || p.startsWith('com.apple.');
}

function AppleIcon({ className }: { className?: string }) {
  const { t } = useTranslation('devices');
  return (
    <svg className={className} viewBox="0 0 384 512" fill="currentColor" aria-label={t('deviceSoftwareInventory.appleIcon')}>
      <path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-62.1 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z" />
    </svg>
  );
}

type SoftwareItem = {
  id?: string;
  name?: string;
  title?: string;
  version?: string;
  publisher?: string;
  vendor?: string;
  installDate?: string;
  installedAt?: string;
  install_date?: string;
  // Available-update correlation, populated server-side from the third-party
  // patch data the agent already reports (winget upgrade). Absent/false means
  // no managed update is known for this row.
  updateAvailable?: boolean;
  availableVersion?: string | null;
  updatePackageId?: string | null;
  updateSource?: string | null;
};

type DeviceSoftwareInventoryProps = {
  deviceId: string;
  timezone?: string;
  osType?: string;
};

type SoftwareAction = 'update' | 'uninstall';

// We block update/uninstall for Apple-published macOS apps because their
// package-manager identity (Apple-signed App Store / OS components) is not
// expressible to `brew upgrade`/`brew uninstall`. The agent would just
// return "no supported update command" — better to disable upfront and
// explain why than to queue a guaranteed-to-fail command.
//
// The Update button is *additionally* gated on `updateAvailable`: a row only
// gets an actionable Update when the server has correlated it to a real
// available update (from the third-party patch scan). This is what stops the
// old "click Update, winget finds nothing, silent no-op" behavior — if no
// update is known we disable with an explanatory tooltip instead.
function actionsAreSupported(
  osType: string | undefined,
  isApple: boolean,
  updateAvailable: boolean,
  labels: {
    noUpdateReason: string;
    appleReason: string;
    unsupportedOsReason: (os: string) => string;
  }
): {
  update: { allowed: boolean; reason?: string };
  uninstall: { allowed: boolean; reason?: string };
} {
  const os = (osType || '').toLowerCase();
  const noUpdateReason = labels.noUpdateReason;

  if (os === 'macos' || os === 'darwin') {
    if (isApple) {
      const reason = labels.appleReason;
      return { update: { allowed: false, reason }, uninstall: { allowed: false, reason } };
    }
    return {
      update: updateAvailable ? { allowed: true } : { allowed: false, reason: noUpdateReason },
      uninstall: { allowed: true },
    };
  }
  if (os === 'windows' || os === 'linux') {
    return {
      update: updateAvailable ? { allowed: true } : { allowed: false, reason: noUpdateReason },
      uninstall: { allowed: true },
    };
  }
  const reason = labels.unsupportedOsReason(osType || 'this OS');
  return { update: { allowed: false, reason }, uninstall: { allowed: false, reason } };
}

function formatDate(value?: string, timezone?: string) {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString([], timezone ? { timeZone: timezone } : undefined);
}

type ConfirmState = {
  action: SoftwareAction;
  name: string;
  version: string;
};

type SoftwareActionOptions = {
  packageId?: string | null;
  availableVersion?: string | null;
  /** Held versions the technician confirmed for this one update. */
  confirmHeld?: Array<{ version: string }>;
};

/** An update the server refused because a version of the package is held (#14627). */
type HeldUpdatePrompt = {
  held: NonNullable<ReturnType<typeof parseHeldUpdateRefusal>>;
  rowId: string;
  name: string;
  version: string;
  opts?: SoftwareActionOptions;
};

export default function DeviceSoftwareInventory({ deviceId, timezone, osType }: DeviceSoftwareInventoryProps) {
  const { t } = useTranslation('devices');
  const [software, setSoftware] = useState<SoftwareItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [siteTimezone, setSiteTimezone] = useState<string | undefined>(timezone);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [currentPage, setCurrentPage] = useState(1);
  const [, setTotal] = useState(0);
  const [publisherFilter, setPublisherFilter] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<'all' | 'apple' | 'third-party'>('all');
  // True when a patch policy with third_party in its sources governs this
  // device — i.e. these updates can be managed/auto-approved by policy. Drives
  // the "manage these automatically" nudge banner.
  const [thirdPartyManaged, setThirdPartyManaged] = useState(false);
  // Rows currently in-flight (keyed by row id) so the table can show a
  // per-row spinner and disable other actions on that row without disabling
  // the entire grid.
  const [pendingActions, setPendingActions] = useState<Record<string, SoftwareAction | undefined>>({});
  // null when no confirm dialog is open. Only Uninstall opens one — Update
  // queues directly, since the worst case is a silent no-op when the package
  // is already current.
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [heldPrompt, setHeldPrompt] = useState<HeldUpdatePrompt | null>(null);
  // Real outcome of device-page uninstalls, keyed by name+version. Seeded from
  // the stored command queue on mount so it survives a reload.
  const [uninstalls, setUninstalls] = useState<Record<string, UninstallOutcome>>({});
  const uninstallsRef = useRef(uninstalls);
  uninstallsRef.current = uninstalls;
  const pageSize = 25;

  // Use provided timezone, fetched siteTimezone, or browser default
  const effectiveTimezone = timezone ?? siteTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Debounce search input
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setCurrentPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const fetchSoftware = useCallback(async (silent?: boolean) => {
    if (silent !== true) setLoading(true);
    if (silent !== true) setError(undefined);
    try {
      // Fetch all software (use high limit since we're doing client-side filtering)
      const response = await fetchWithAuth(`/devices/${deviceId}/software?limit=1000`);
      if (!response.ok) throw new Error('Failed to fetch software inventory');
      const json = await response.json();
      const payload = json?.data ?? json;
      setSoftware(Array.isArray(payload) ? payload : []);
      setTotal(json?.pagination?.total ?? (Array.isArray(payload) ? payload.length : 0));
      setThirdPartyManaged(json?.thirdPartyUpdatesManaged === true);
      if (json?.timezone || json?.siteTimezone) {
        setSiteTimezone(json.timezone ?? json.siteTimezone);
      }
    } catch (err) {
      // A background refresh must not replace a table the user is looking at.
      if (silent !== true) setError(err instanceof Error ? err.message : 'Failed to fetch software inventory');
    } finally {
      setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    fetchSoftware();
  }, [fetchSoftware]);

  // Restore in-flight uninstalls after a reload from the stored command queue.
  const restored = useRef<string | null>(null);
  useEffect(() => {
    if (loading || restored.current === deviceId) return;
    restored.current = deviceId;
    void (async () => {
      const found: Record<string, UninstallOutcome> = {};
      for (const status of ['pending', 'sent']) {
        try {
          const res = await fetchWithAuth(`/devices/${deviceId}/commands?status=${status}&limit=50`);
          if (!res?.ok) continue;
          const json = await res.json();
          for (const cmd of Array.isArray(json?.data) ? json.data : []) {
            if (cmd?.type !== 'software_uninstall' || typeof cmd?.payload?.name !== 'string') continue;
            const outcome = outcomeFromCommand(cmd);
            if (outcome) found[uninstallKey(cmd.payload.name, cmd.payload.version ?? '')] = outcome;
          }
        } catch (err) {
          console.error('[DeviceSoftwareInventory] failed to restore running uninstalls', err);
        }
      }
      if (Object.keys(found).length > 0) setUninstalls((prev) => ({ ...found, ...prev }));
    })();
  }, [loading, deviceId]);

  // Poll each running uninstall via the existing single-command endpoint.
  const hasRunning = Object.values(uninstalls).some((u) => u.state === 'running');
  useEffect(() => {
    if (!hasRunning) return;
    let cancelled = false;
    let inFlight = false;
    const startedAt = Date.now();
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
      for (const [key, current] of Object.entries(uninstallsRef.current)) {
        if (current.state !== 'running') continue;
        try {
          const res = await fetchWithAuth(`/devices/${deviceId}/commands/${current.commandId}`);
          if (cancelled) return;
          let next = null;
          if (res?.ok) {
            next = outcomeFromCommand((await res.json())?.data);
          } else if (res && (res.status === 404 || res.status === 403)) {
            next = unreadableOutcome(current.commandId);
          }
          if (!next && Date.now() - startedAt > UNINSTALL_POLL_MAX_MS) next = unreadableOutcome(current.commandId);
          if (cancelled || !next || next.state === 'running') continue;
          setUninstalls((prev) => ({ ...prev, [key]: next }));
          const name = key.split('\u0001')[0];
          if (next.state === 'succeeded') {
            showToast({ message: t('deviceSoftwareInventory.toasts.uninstallSucceeded', { name }), type: 'success' });
            void fetchSoftware(true);
          } else {
            showToast({ message: t('deviceSoftwareInventory.toasts.uninstallFailed', { name }), type: 'error' });
          }
        } catch (err) {
          console.error('[DeviceSoftwareInventory] failed to read uninstall result', err);
        }
      }
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void tick(), UNINSTALL_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [hasRunning, deviceId, fetchSoftware, t]);

  const queueSoftwareAction = useCallback(
    async (
      rowId: string,
      action: SoftwareAction,
      name: string,
      version: string,
      opts?: SoftwareActionOptions
    ) => {
      setPendingActions((prev) => ({ ...prev, [rowId]: action }));
      const verb = action === 'update'
        ? t('deviceSoftwareInventory.actions.update')
        : t('deviceSoftwareInventory.actions.uninstall');
      // Updates send the winget packageId (when known) so the agent upgrades by
      // --id, and never pin a version — we always want the latest available.
      // The agent reports winget ids as "winget:<id>" (#14583); the prefix is
      // stripped first. Only a winget-shaped id is forwarded: the third_party patch bucket also
      // carries Homebrew ids like "homebrew:cask:foo" whose colons the API
      // rejects — those fall back to a name-based upgrade (which brew uses anyway).
      const body: { name: string; packageId?: string; version?: string; confirmHeld?: Array<{ version: string }> } = { name };
      if (action === 'update') {
        const packageId = opts?.packageId?.startsWith(WINGET_ID_PREFIX)
          ? opts.packageId.slice(WINGET_ID_PREFIX.length)
          : opts?.packageId;
        if (packageId && WINGET_PACKAGE_ID_RE.test(packageId)) {
          body.packageId = packageId;
        }
        if (opts?.confirmHeld?.length) body.confirmHeld = opts.confirmHeld;
      } else if (version) {
        body.version = version;
      }
      const successMessage =
        action === 'update' && opts?.availableVersion
          ? t('deviceSoftwareInventory.toasts.updateVersionQueued', { version: opts.availableVersion, name })
          : t('deviceSoftwareInventory.toasts.actionQueued', { action: verb, name });
      try {
        const queued = await runAction<{ commandId?: string }>({
          request: () =>
            fetchWithAuth(`/devices/${deviceId}/software/${action}`, {
              method: 'POST',
              body: JSON.stringify(body),
            }),
          errorFallback: t('deviceSoftwareInventory.toasts.couldNotQueue', { action: verb }),
          successMessage,
          // The dialog below answers a held version, not a toast.
          suppressErrorToast: (status, _code, refusal) => status === 409 && parseHeldUpdateRefusal(refusal) !== null,
        });
        if (action === 'uninstall' && typeof queued?.commandId === 'string') {
          setUninstalls((prev) => ({
            ...prev,
            [uninstallKey(name, version)]: { commandId: queued.commandId as string, state: 'running' },
          }));
        }
      } catch (err) {
        if (err instanceof ActionError && err.status === 401) {
          return;
        }
        const held = err instanceof ActionError && err.status === 409 ? parseHeldUpdateRefusal(err.body) : null;
        if (held) {
          setHeldPrompt({ held, rowId, name, version, opts });
          return;
        }
        if (!(err instanceof ActionError)) {
          showToast({ message: t('deviceSoftwareInventory.toasts.couldNotQueue', { action: verb }), type: 'error' });
        }
      } finally {
        setPendingActions((prev) => {
          const next = { ...prev };
          delete next[rowId];
          return next;
        });
      }
    },
    [deviceId, t]
  );

  // Get unique publishers for filter dropdown
  const publishers = useMemo(() => {
    const publisherSet = new Set<string>();
    for (const item of software) {
      const pub = item.publisher ?? item.vendor;
      if (pub) publisherSet.add(pub);
    }
    return Array.from(publisherSet).sort();
  }, [software]);

  const rows = useMemo(() => {
    return software.map((item, index) => {
      const publisher = item.publisher ?? item.vendor ?? '-';
      const isApple = isApplePublisher(publisher);
      const updateAvailable = item.updateAvailable === true;
      return {
        id: item.id ?? `${item.name ?? item.title ?? 'software'}-${index}`,
        name: item.name ?? item.title ?? t('deviceSoftwareInventory.unknownSoftware'),
        version: item.version || '-',
        rawVersion: item.version || '',
        publisher,
        isApple,
        updateAvailable,
        availableVersion: item.availableVersion ?? null,
        updatePackageId: item.updatePackageId ?? null,
        installDate: formatDate(item.installDate ?? item.installedAt ?? item.install_date, effectiveTimezone),
        capabilities: actionsAreSupported(osType, isApple, updateAvailable, {
          noUpdateReason: t('deviceSoftwareInventory.reasons.noUpdate'),
          appleReason: t('deviceSoftwareInventory.reasons.appleManaged'),
          unsupportedOsReason: (os) => t('deviceSoftwareInventory.reasons.unsupportedOs', { os }),
        }),
      };
    });
  }, [software, effectiveTimezone, osType, t]);

  const filteredRows = useMemo(() => {
    return rows.filter(item => {
      // Type filter (Apple vs Third Party)
      if (typeFilter === 'apple' && !item.isApple) return false;
      if (typeFilter === 'third-party' && item.isApple) return false;

      // Publisher filter
      if (publisherFilter !== 'all' && item.publisher !== publisherFilter) {
        return false;
      }

      // Search filter
      if (debouncedSearch) {
        const searchLower = debouncedSearch.toLowerCase();
        return (
          item.name.toLowerCase().includes(searchLower) ||
          item.publisher.toLowerCase().includes(searchLower) ||
          item.version.toLowerCase().includes(searchLower)
        );
      }

      return true;
    });
  }, [rows, debouncedSearch, publisherFilter, typeFilter]);

  const totalPages = Math.ceil(filteredRows.length / pageSize);
  const startIndex = (currentPage - 1) * pageSize;
  const paginatedRows = filteredRows.slice(startIndex, startIndex + pageSize);

  const clearFilters = () => {
    setSearch('');
    setDebouncedSearch('');
    setPublisherFilter('all');
    setTypeFilter('all');
    setCurrentPage(1);
  };

  const isMac = osType?.toLowerCase() === 'macos' || osType?.toLowerCase() === 'darwin';
  const hasActiveFilters = search || publisherFilter !== 'all' || typeFilter !== 'all';
  const updatesAvailableCount = useMemo(
    () => rows.filter((r) => r.updateAvailable).length,
    [rows]
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card py-12 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-3 text-sm text-muted-foreground">{t('deviceSoftwareInventory.loading')}</p>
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
          onClick={() => fetchSoftware()}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Package className="h-4 w-4 text-muted-foreground" />
          <h3 className="text-lg font-semibold">{t('deviceSoftwareInventory.title')}</h3>
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {filteredRows.length === rows.length
              ? rows.length
              : `${filteredRows.length} / ${rows.length}`}
          </span>
        </div>
        <button
          type="button"
          onClick={() => fetchSoftware()}
          className="flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('common:actions.refresh')}
        </button>
      </div>

      {/* Filters */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {/* Search */}
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            placeholder={t('deviceSoftwareInventory.searchPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full rounded-md border bg-background py-2 pl-9 pr-3 text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/20"
          />
        </div>

        {/* Type filter (Apple vs Third Party) — only on macOS */}
        {isMac && (
          <div className="flex items-center rounded-md border bg-background text-sm">
            {(['all', 'apple', 'third-party'] as const).map(type => (
              <button
                key={type}
                type="button"
                onClick={() => { setTypeFilter(type); setCurrentPage(1); }}
                className={`flex items-center gap-1.5 px-3 py-2 transition-colors first:rounded-l-md last:rounded-r-md ${
                  typeFilter === type
                    ? 'bg-primary text-primary-foreground'
                    : 'hover:bg-muted'
                }`}
              >
                {type === 'apple' && <AppleIcon className="h-3.5 w-3.5" />}
                {type === 'third-party' && <Box className="h-3.5 w-3.5" />}
                {type === 'all'
                  ? t('common:labels.all')
                  : type === 'apple'
                    ? t('deviceSoftwareInventory.filters.apple')
                    : t('deviceSoftwareInventory.filters.thirdParty')}
              </button>
            ))}
          </div>
        )}

        {/* Publisher filter */}
        <select
          value={publisherFilter}
          onChange={(e) => {
            setPublisherFilter(e.target.value);
            setCurrentPage(1);
          }}
          className="rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-primary/20 max-w-[200px]"
        >
          <option value="all">{t('deviceSoftwareInventory.filters.allPublishers', { count: publishers.length })}</option>
          {publishers.map(pub => (
            <option key={pub} value={pub}>{pub}</option>
          ))}
        </select>

        {/* Clear filters */}
        {hasActiveFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="flex items-center gap-1.5 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
            {t('deviceSoftwareInventory.clear')}
          </button>
        )}
      </div>

      {/* Available-updates summary + policy nudge */}
      {updatesAvailableCount > 0 && (
        <div className="mt-4 flex items-start gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-sm">
          <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
          <div className="text-foreground">
            <span className="font-medium">
              {t('deviceSoftwareInventory.updatesAvailable', { count: updatesAvailableCount })}
            </span>
            {thirdPartyManaged ? (
              <span className="text-muted-foreground">
                {' '}
                {t('deviceSoftwareInventory.policyManagedNudge')}
              </span>
            ) : (
              <span className="text-muted-foreground">
                {' '}
                {t('deviceSoftwareInventory.policyEnableNudge')}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Table */}
      <div className="mt-4 overflow-hidden rounded-md border">
        <div className="max-h-[500px] overflow-auto">
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40 sticky top-0">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                <th className="px-4 py-3">{t('deviceSoftwareInventory.table.name')}</th>
                <th className="px-4 py-3">{t('deviceSoftwareInventory.table.version')}</th>
                <th className="px-4 py-3">{t('deviceSoftwareInventory.table.publisher')}</th>
                <th className="px-4 py-3">{t('deviceSoftwareInventory.table.installed')}</th>
                <th className="px-4 py-3 text-right">{t('deviceSoftwareInventory.table.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {paginatedRows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-sm text-muted-foreground">
                    {hasActiveFilters
                      ? t('deviceSoftwareInventory.emptyFiltered')
                      : t('deviceSoftwareInventory.empty')}
                  </td>
                </tr>
              ) : (
                paginatedRows.map(item => {
                  const pendingAction = pendingActions[item.id];
                  const isUpdatePending = pendingAction === 'update';
                  const isUninstallPending = pendingAction === 'uninstall';
                  const outcome = uninstalls[uninstallKey(item.name, item.rawVersion)];
                  const uninstallRunning = outcome?.state === 'running';
                  const anyPending = pendingAction !== undefined || uninstallRunning;
                  return (
                    <tr key={item.id} className="text-sm hover:bg-muted/30">
                      <td className="px-4 py-3 font-medium">
                        <span className="flex items-center gap-2">
                          {item.isApple ? (
                            <AppleIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                          ) : (
                            <Box className="h-4 w-4 shrink-0 text-muted-foreground" />
                          )}
                          {item.name}
                        </span>
                        {outcome && (
                          <div className="mt-1 text-xs font-normal">
                            <span
                              data-testid={`software-uninstall-status-${item.id}`}
                              className={`inline-flex items-center gap-1 ${
                                outcome.state === 'failed'
                                  ? 'text-destructive'
                                  : outcome.state === 'succeeded'
                                    ? 'text-emerald-600'
                                    : 'text-muted-foreground'
                              }`}
                            >
                              {outcome.state === 'running' && <Loader2 className="h-3 w-3 animate-spin" />}
                              {outcome.state === 'succeeded' && <CheckCircle2 className="h-3 w-3" />}
                              {outcome.state === 'failed' && <AlertTriangle className="h-3 w-3" />}
                              {t(/* i18n-dynamic */ `deviceSoftwareInventory.uninstallState.${outcome.state}`)}
                            </span>
                            {outcome.state === 'failed' && (
                              <div className="mt-0.5 text-muted-foreground">
                                {outcome.hintKey && (
                                  <p>{t(/* i18n-dynamic */ `deviceSoftwareInventory.failureHints.${outcome.hintKey}`)}</p>
                                )}
                                <p data-testid={`software-uninstall-error-${item.id}`} className="break-words whitespace-pre-wrap font-mono">
                                  {outcome.error ?? t('deviceSoftwareInventory.uninstallState.noReason')}
                                </p>
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        {item.updateAvailable && item.availableVersion ? (
                          <span className="inline-flex items-center gap-1">
                            <span>{item.version}</span>
                            <ArrowUpCircle className="h-3 w-3 text-emerald-600" />
                            <span className="font-semibold text-emerald-600">{item.availableVersion}</span>
                          </span>
                        ) : (
                          item.version
                        )}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{item.publisher}</td>
                      <td className="px-4 py-3 text-muted-foreground">{item.installDate}</td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            data-testid={`software-update-${item.id}`}
                            disabled={!item.capabilities.update.allowed || anyPending}
                            title={item.capabilities.update.reason ?? t('deviceSoftwareInventory.updateTitle')}
                            onClick={() =>
                              queueSoftwareAction(item.id, 'update', item.name, item.rawVersion, {
                                packageId: item.updatePackageId,
                                availableVersion: item.availableVersion,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {isUpdatePending ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <ArrowUpCircle className="h-3.5 w-3.5" />
                            )}
                            {t('deviceSoftwareInventory.actions.update')}
                          </button>
                          <button
                            type="button"
                            data-testid={`software-uninstall-${item.id}`}
                            disabled={!item.capabilities.uninstall.allowed || anyPending}
                            title={item.capabilities.uninstall.reason ?? t('deviceSoftwareInventory.uninstallTitle')}
                            onClick={() =>
                              setConfirmState({ action: 'uninstall', name: item.name, version: item.rawVersion })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-destructive/40 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {isUninstallPending || uninstallRunning ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                            {t('deviceSoftwareInventory.actions.uninstall')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between">
          <p className="text-sm text-muted-foreground">
            {t('deviceSoftwareInventory.pagination.showing', {
              start: startIndex + 1,
              end: Math.min(startIndex + pageSize, filteredRows.length),
              total: filteredRows.length,
            })}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage(1)}
              disabled={currentPage === 1}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('deviceSoftwareInventory.pagination.first')}
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm min-w-[100px] text-center">
              {t('deviceSoftwareInventory.pagination.pageOf', { page: currentPage, total: totalPages })}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
              disabled={currentPage === totalPages}
              className="flex h-9 w-9 items-center justify-center rounded-md border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setCurrentPage(totalPages)}
              disabled={currentPage === totalPages}
              className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t('deviceSoftwareInventory.pagination.last')}
            </button>
          </div>
        </div>
      )}

      {/* Confirming repeats the update with exactly the held versions the server named. */}
      <HeldVersionDialog
        open={heldPrompt !== null}
        onClose={() => setHeldPrompt(null)}
        onConfirm={() => {
          const prompt = heldPrompt;
          setHeldPrompt(null);
          if (prompt) {
            void queueSoftwareAction(prompt.rowId, 'update', prompt.name, prompt.version, {
              ...prompt.opts,
              confirmHeld: prompt.held.map((h) => ({ version: h.version })),
            });
          }
        }}
        title={t('deviceSoftwareInventory.heldUpdate.title')}
        confirmLabel={t('deviceSoftwareInventory.heldUpdate.confirm')}
        question={t('deviceSoftwareInventory.heldUpdate.question')}
        held={(heldPrompt?.held ?? []).map((h) => ({ ...h, name: heldPrompt!.name }))}
      />

      {confirmState && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="software-uninstall-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmState(null);
          }}
        >
          <div className="w-full max-w-md rounded-lg border bg-card p-6 shadow-lg">
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-5 w-5 shrink-0 text-destructive" />
              <div className="flex-1">
                <h4 id="software-uninstall-title" className="text-base font-semibold">
                  {t('deviceSoftwareInventory.confirmUninstallTitle', { name: confirmState.name })}
                </h4>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t('deviceSoftwareInventory.confirmUninstallMessage', { name: confirmState.name })}
                </p>
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmState(null)}
                className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
              >
                {t('common:actions.cancel')}
              </button>
              <button
                type="button"
                data-testid="confirm-uninstall"
                onClick={() => {
                  // Resolve the row id from current rows so the spinner key
                  // matches the row the user is looking at. We re-derive id
                  // by name+version because pagination/filters could have
                  // shuffled the visible set since the user clicked.
                  const row = rows.find(
                    (r) => r.name === confirmState.name && r.rawVersion === confirmState.version
                  );
                  const rowId = row?.id ?? `${confirmState.name}-${confirmState.version}`;
                  const name = confirmState.name;
                  const version = confirmState.version;
                  setConfirmState(null);
                  void queueSoftwareAction(rowId, 'uninstall', name, version);
                }}
                className="rounded-md bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground hover:opacity-90"
              >
                {t('deviceSoftwareInventory.actions.uninstall')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
