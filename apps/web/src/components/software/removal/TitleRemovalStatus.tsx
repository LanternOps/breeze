/**
 * The removal status line under a Software Inventory title's policy badge
 * (feature #14640 W6, spec §4.2): "Removing: 12 queued · 3 running · 40
 * removed · 2 failed", "Keep removing: on", failures of the last 24 hours
 * when no removal runs, and Stop removal. A stopped removal's devices stay on
 * the line until they settle ("Removal stopped: 6 uninstalled, waiting for
 * inventory"), and so do a finished one's (#14840); the uninstalls a policy
 * queued by itself have a line of their own ("Automatic: 2 queued") (#14796),
 * where the ones a maintenance window holds are counted apart, with the time it
 * ends when they all share one (#14841).
 * Each count opens the application drawer filtered to that state
 * (ui-coherence rule 5), except "removed": the drawer lists devices that report
 * the application, and these no longer do.
 *
 * One request per page: each row asks for its title and the requests made
 * in the same turn go out as one `POST /software-inventory/removals/summary`
 * per organization and site (chunks of SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES).
 * While the first answer loads, and when it fails, the line is absent: a missing
 * answer is never drawn as zero counts, and the list works without it. A failure
 * is said once, above the list (`TitleRemovalNotice`). While something is under
 * way the lines are read again every 15 seconds (`useTitleRemovalPolling`); the
 * last counts stay until the next answer.
 *
 * Under a site (the inventory's site scope chip, `TitleRemovalSiteContext`,
 * #14786) the counts cover only that site's devices, and Stop is offered only
 * for a removal wholly inside it (`services/softwareRemoval/summary.ts`).
 */
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  SOFTWARE_REMOVAL_AUTOMATIC_STATES,
  SOFTWARE_REMOVAL_STOP_MAX_RUNS,
  SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES,
  softwareRemovalTitleKey,
  type FilterConditionGroup,
  type SoftwareRemovalAutomaticState,
  type SoftwareRemovalDeviceState,
  type SoftwareRemovalSummary,
  type SoftwareRemovalSummaryResponse,
  type SoftwareRemovalTitleSummary,
} from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { usePermissions } from '../../../lib/permissions';
import { ActionError, runAction } from '../../../lib/runAction';
import { formatDateTime } from '../../../lib/dateTimeFormat';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import ReadFailed from '../../shared/ReadFailed';
import { StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../../shared/states';
import { keepRemovingState } from './keepRemovingResult';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { useListSetChange } from '../../shared/list/useListSetChange';
import { SOFTWARE_APP_DEVICES_HASH_PREFIX, writeDrawerHash } from '../softwareDeviceList';
import { titleRowId, type SoftwareTitleKey, type SoftwareTitleRow } from '../titles/types';

// ---------------------------------------------------------------------------
// One summary request per page
// ---------------------------------------------------------------------------

type Answer = SoftwareRemovalTitleSummary | null;

/** `error`: why there is no summary; null with a null summary when the title has none, or the session ended. */
interface Read {
  summary: Answer;
  error: LoadError | null;
}

/** The site the titles list is scoped to (`SoftwareInventory.tsx` provides it); null = no site. */
export const TitleRemovalSiteContext = createContext<string | null>(null);

/** Whether the titles on screen are those of the list's filter and search (`SoftwareInventory.tsx` provides it). */
export const TitleRowsCurrentContext = createContext(true);

interface Waiter {
  orgId: string | null;
  siteId: string | null;
  title: SoftwareTitleKey;
  seq: number;
  resolve(read: Read): void;
}

/** The last answer per organization, site and title, for the row actions (`knownTitleRemovalSummary`). */
const known = new Map<string, SoftwareRemovalTitleSummary>();
/**
 * Per `scopeKey`: whether the caller may change keep removing there (the
 * summary's `keepRemovingAllowed`), for the row actions (`knownKeepRemovingAllowed`).
 */
const keepAllowed = new Map<string, boolean>();
/** The newest request per organization and title: an older answer that lands later never overwrites it. */
const newest = new Map<string, number>();
let requestSeq = 0;
/** Bumped whenever `known` changes, so the row actions re-render (`useTitleRemovalSummaryVersion`). */
let version = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Changes whenever a summary answer lands; a hook that reads `knownTitleRemovalSummary` in render depends on it. */
export function useTitleRemovalSummaryVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

/** The rows on screen whose last read failed, each with the way to read it again. */
const failedRows = new Map<object, { error: LoadError; read(): Promise<void> }>();
let failedVersion = 0;
const failedListeners = new Set<() => void>();

function subscribeFailed(listener: () => void): () => void {
  failedListeners.add(listener);
  return () => failedListeners.delete(listener);
}

function setRowFailure(row: object, failure: { error: LoadError; read(): Promise<void> } | null): void {
  if (failure) failedRows.set(row, failure);
  else if (!failedRows.delete(row)) return;
  failedVersion += 1;
  for (const listener of failedListeners) listener();
}

/** The rows on screen: whether the last read found something under way, and how to read again. */
const shownRows = new Map<object, { busy: boolean; read(): Promise<void> }>();

const POLL_MS = 15_000;

/** A removal of the title is not settled: a person's or an automatic one. */
function underWay(summary: SoftwareRemovalTitleSummary): boolean {
  const { counts, stoppedCounts, finishedCounts, automatic } = summary;
  return [
    counts.queued, counts.running, counts.uninstalled,
    ...Object.values(stoppedCounts ?? {}), ...Object.values(finishedCounts ?? {}),
    automatic?.queued, automatic?.running, automatic?.waiting,
  ].some((n) => (n ?? 0) > 0);
}

/**
 * While a title on screen has a removal under way, reads every status line
 * again each 15 seconds and calls `refreshList` for the rows. Not in a hidden
 * tab, and not while a dialog is open.
 */
export function useTitleRemovalPolling(refreshList: () => void): void {
  const latest = useRef(refreshList);
  latest.current = refreshList;
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const rows = [...shownRows.values()];
      if (!rows.some((row) => row.busy)) return;
      latest.current();
      for (const row of rows) void row.read();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, []);
}

/** Requests made this turn, by `scopeKey(organization, site)`. */
let queued = new Map<string, Waiter[]>();
let flushScheduled = false;

/** One batch per organization ('' = all organizations) and site ('' = none). */
const scopeKey = (orgId: string | null, siteId: string | null) => `${orgId ?? ''}\u0003${siteId ?? ''}`;

const knownKey = (orgId: string | null, title: SoftwareTitleKey, siteId: string | null = null) =>
  `${scopeKey(orgId, siteId)}\u0002${softwareRemovalTitleKey(title.name, title.vendor)}`;

/**
 * The last summary read for the title in that organization (null = all) and
 * site (null = none), or undefined when none is known.
 */
export function knownTitleRemovalSummary(
  orgId: string | null,
  title: SoftwareTitleKey,
  siteId: string | null = null,
): SoftwareRemovalTitleSummary | undefined {
  return known.get(knownKey(orgId, title, siteId));
}

/** Whether the caller may change keep removing in that organization and site; undefined until a summary answers. */
export function knownKeepRemovingAllowed(orgId: string | null, siteId: string | null = null): boolean | undefined {
  return keepAllowed.get(scopeKey(orgId, siteId));
}

export function resetTitleRemovalSummaryForTests(): void {
  known.clear();
  keepAllowed.clear();
  newest.clear();
  failedRows.clear();
  shownRows.clear();
  queued = new Map();
  flushScheduled = false;
}

/** The title's removal summary, batched with every other title asked for in the same turn. */
function requestTitleRemovalSummary(orgId: string | null, siteId: string | null, title: SoftwareTitleKey): Promise<Read> {
  return new Promise((resolve) => {
    const batch = scopeKey(orgId, siteId);
    const seq = ++requestSeq;
    newest.set(knownKey(orgId, title, siteId), seq);
    const list = queued.get(batch) ?? [];
    list.push({ orgId, siteId, title, seq, resolve });
    queued.set(batch, list);
    if (!flushScheduled) {
      flushScheduled = true;
      setTimeout(flush, 0);
    }
  });
}

function flush(): void {
  const batches = queued;
  queued = new Map();
  flushScheduled = false;
  for (const waiters of batches.values()) {
    // Every waiter of a batch asked for the same organization and site.
    const { orgId, siteId } = waiters[0]!;
    const titles = new Map<string, SoftwareTitleKey>();
    for (const w of waiters) titles.set(softwareRemovalTitleKey(w.title.name, w.title.vendor), w.title);
    const unique = [...titles.values()];
    for (let i = 0; i < unique.length; i += SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES) {
      const chunk = unique.slice(i, i + SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES);
      const keys = new Set(chunk.map((t) => softwareRemovalTitleKey(t.name, t.vendor)));
      const mine = waiters.filter((w) => keys.has(softwareRemovalTitleKey(w.title.name, w.title.vendor)));
      void readSummaries(orgId, siteId, chunk).then((answer) => {
        const data = answer.data;
        let changed = false;
        const allowed = answer.keepRemovingAllowed;
        if (allowed !== undefined && keepAllowed.get(scopeKey(orgId, siteId)) !== allowed) {
          keepAllowed.set(scopeKey(orgId, siteId), allowed);
          changed = true;
        }
        for (const w of mine) {
          const summary = data?.[softwareRemovalTitleKey(w.title.name, w.title.vendor)] ?? null;
          const key = knownKey(orgId, w.title, siteId);
          if (newest.get(key) === w.seq) {
            // A failed read says nothing about the title: the last answer stays.
            if (summary) known.set(key, summary);
            else if (!answer.error) known.delete(key);
            changed = true;
          }
          w.resolve({ summary, error: answer.error });
        }
        if (changed) {
          version += 1;
          for (const listener of listeners) listener();
        }
      });
    }
  }
}

async function readSummaries(
  orgId: string | null,
  siteId: string | null,
  titles: SoftwareTitleKey[],
): Promise<{ data: SoftwareRemovalSummary | null; keepRemovingAllowed?: boolean; error: LoadError | null }> {
  try {
    const res = await fetchWithAuth('/software-inventory/removals/summary', {
      method: 'POST',
      orgIdOverride: orgId,
      body: JSON.stringify({
        ...(orgId ? { orgId } : {}),
        ...(siteId ? { siteId } : {}),
        titles: titles.map((t) => ({ name: t.name, ...(t.vendor ? { vendor: t.vendor } : {}) })),
      }),
    });
    const body = (await res.json().catch(() => null)) as Partial<SoftwareRemovalSummaryResponse> | null;
    if (!res.ok || !body?.data) {
      console.warn('[TitleRemovalStatus] the removal summary failed', res.status);
      return { data: null, error: res.ok ? { kind: 'error', retryable: true } : loadErrorFromStatus(res.status, body) };
    }
    // An answer without the flag leaves Keep and Stop removing as they were.
    const allowed = typeof body.keepRemovingAllowed === 'boolean' ? body.keepRemovingAllowed : undefined;
    return { data: body.data, keepRemovingAllowed: allowed, error: null };
  } catch (err) {
    console.warn('[TitleRemovalStatus] the removal summary failed', err);
    return { data: null, error: loadErrorFromThrown(err) };
  }
}

// ---------------------------------------------------------------------------
// The line
// ---------------------------------------------------------------------------

/** The states a running removal's devices are counted in, in the line's order. */
const COUNTED: readonly SoftwareRemovalDeviceState[] = [
  'queued',
  'running',
  'uninstalled',
  'removed',
  'found_again',
  'still_present',
  'failed',
  'expired',
  'cancelled',
];

/** What "failed in the last 24 hours" counts (`recentFailures`, services/softwareRemoval/summary.ts). */
const FAILURE_STATES: SoftwareRemovalDeviceState[] = ['failed', 'expired', 'still_present'];

type Translate = ReturnType<typeof useTranslation<'policies'>>['t'];

function countLabel(t: Translate, status: SoftwareRemovalDeviceState, n: number): string {
  const formatted = formatNumber(n);
  switch (status) {
    case 'queued': return t('software.titleRemoval.counts.queued', { formatted });
    case 'running': return t('software.titleRemoval.counts.running', { formatted });
    case 'uninstalled': return t('software.titleRemoval.counts.uninstalled', { formatted });
    case 'removed': return t('software.titleRemoval.counts.removed', { formatted });
    case 'found_again': return t('software.titleRemoval.counts.found_again', { formatted });
    case 'still_present': return t('software.titleRemoval.counts.still_present', { formatted });
    case 'failed': return t('software.titleRemoval.counts.failed', { formatted });
    case 'expired': return t('software.titleRemoval.counts.expired', { formatted });
    default: return t('software.titleRemoval.counts.cancelled', { formatted });
  }
}

function automaticLabel(t: Translate, state: SoftwareRemovalAutomaticState, n: number, waitingUntil: string | null): string {
  if (state === 'waiting') {
    const formatted = formatNumber(n);
    return waitingUntil
      ? t('software.titleRemoval.waitingForWindowUntil', { formatted, time: formatDateTime(waitingUntil) })
      : t('software.titleRemoval.waitingForWindow', { formatted });
  }
  // A failure is counted for the same 24 hours as a person's removal's.
  if (state === 'failed') return t('software.titleRemoval.recentFailures', { formatted: formatNumber(n) });
  return countLabel(t, state, n);
}

/** Opens the application drawer on the title with its device list filtered to `values` of `field`. */
function openDrawerOn(title: SoftwareTitleKey, field: 'softwareRemoval.status' | 'softwareRemoval.automatic', values: string[]): void {
  const opened = writeDrawerHash(window.location.hash, { name: title.name, vendor: title.vendor });
  const opts = { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX };
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field, operator: 'in', value: values }],
  };
  window.location.hash = writeListHash(opened, { ...parseListHash(opened, opts), filter, page: 1 }, opts);
}

const LINK = 'text-primary hover:underline';

interface LineCount {
  key: string;
  label: string;
  testId: string;
  /** Opens the drawer on the counted devices; absent = plain text. */
  onOpen?: () => void;
}

/** One labelled row of counts: "Removing: 12 queued · 3 running". */
function CountLine({ label, counts, testId }: { label: string; counts: LineCount[]; testId?: string }) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-1" data-testid={testId}>
      <span className="text-muted-foreground">{label}</span>
      {counts.map((count, i) => (
        <span key={count.key} className="whitespace-nowrap">
          {i > 0 && <span aria-hidden="true" className="mr-1 text-muted-foreground">·</span>}
          {count.onOpen ? (
            <button type="button" data-print="keep" onClick={count.onOpen} className={LINK} data-testid={count.testId}>
              {count.label}
            </button>
          ) : (
            <span data-testid={count.testId}>{count.label}</span>
          )}
        </span>
      ))}
    </p>
  );
}

/** Mounted beside an open question: closes it when the list shows another set of titles. */
function CloseOnListChange({ onChange }: { onChange(): void }) {
  useListSetChange(onChange);
  return null;
}

export function TitleRemovalStatus({ row }: { row: SoftwareTitleRow }) {
  const { t } = useTranslation('policies');
  const orgScope = useOrgScope();
  const orgId = orgScope.scope === 'org' ? orgScope.orgId : null;
  const siteId = useContext(TitleRemovalSiteContext);
  const rowsCurrent = useContext(TitleRowsCurrentContext);
  const { can } = usePermissions();
  const [summary, setSummary] = useState<Answer>(null);
  const readAgain = useRef<() => Promise<void>>(async () => {});
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { name, vendor } = row;

  useEffect(() => {
    let live = true;
    const self = {};
    const read = async () => {
      const answer = await requestTitleRemovalSummary(orgId, siteId, { name, vendor });
      if (!live) return;
      // A failed re-read keeps the last counts; the notice above the list says it failed.
      if (!answer.error) {
        setSummary(answer.summary);
        shownRows.set(self, { busy: answer.summary !== null && underWay(answer.summary), read });
      }
      setRowFailure(self, answer.error && { error: answer.error, read });
    };
    shownRows.set(self, { busy: false, read });
    readAgain.current = read;
    setSummary(null);
    void read();
    return () => {
      live = false;
      shownRows.delete(self);
      setRowFailure(self, null);
    };
  }, [orgId, siteId, name, vendor]);

  if (!summary) return null;
  const title = { name, vendor };
  const runIds = summary.activeRunIds;
  const active = runIds.length > 0;
  // `counts` covers every running removal that reaches the caller's devices (and the site in
  // view); `activeRunIds` only those wholly inside them, the ones Stop may stop. So a removal
  // that also reaches other sites still shows its counts here, without Stop.
  const counts = COUNTED.filter((s) => (summary.counts[s] ?? 0) > 0);
  // An API from before #14796 (#14840 for `finishedCounts`) sends none of the next three.
  const stopped = COUNTED.filter((s) => (summary.stoppedCounts?.[s] ?? 0) > 0);
  const finished = COUNTED.filter((s) => (summary.finishedCounts?.[s] ?? 0) > 0);
  const automatic = SOFTWARE_REMOVAL_AUTOMATIC_STATES.filter((s) => (summary.automatic?.[s] ?? 0) > 0);
  const showFailures = counts.length === 0 && summary.recentFailures > 0;
  // As the drawer: only what no device has picked up yet can be stopped.
  const canStop = can('devices', 'execute') && active && (summary.counts.queued ?? 0) > 0;
  if (counts.length + stopped.length + finished.length + automatic.length === 0 && !summary.keepRemoving && !showFailures && !canStop) return null;

  const stateCount = (state: SoftwareRemovalDeviceState, n: number, testId: string): LineCount => ({
    key: state,
    label: countLabel(t, state, n),
    testId,
    ...(state === 'removed' ? {} : { onOpen: () => openDrawerOn(title, 'softwareRemoval.status', [state]) }),
  });

  const stop = async () => {
    setStopping(true);
    try {
      let cancelled = 0;
      for (let i = 0; i < runIds.length; i += SOFTWARE_REMOVAL_STOP_MAX_RUNS) {
        const chunk = runIds.slice(i, i + SOFTWARE_REMOVAL_STOP_MAX_RUNS);
        const result = await runAction<{ runs?: Array<{ cancelled?: number }> }>({
          request: () =>
            fetchWithAuth('/software-inventory/removals/stop', {
              method: 'POST',
              orgIdOverride: orgId,
              body: JSON.stringify({ runIds: chunk }),
            }),
          errorFallback: t('software.removal.stopFailed'),
        });
        cancelled += (result?.runs ?? []).reduce((n, r) => n + (r.cancelled ?? 0), 0);
      }
      showToast({ type: 'success', message: t('software.removal.stopped', { count: cancelled }) });
      setStopOpen(false);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        console.error('[TitleRemovalStatus] stopping the removal failed', err);
        showToast({ type: 'error', message: t('software.removal.stopFailed') });
      }
    } finally {
      setStopping(false);
    }
    // Read the line again either way: a refused request after an earlier chunk was stopped still changed it.
    void readAgain.current();
  };

  return (
    <div className="space-y-0.5 text-xs" data-testid={`software-title-removal-${titleRowId(row)}`}>
      {counts.length > 0 && (
        <CountLine
          label={t('software.titleRemoval.removing')}
          counts={counts.map((state) => stateCount(state, summary.counts[state] ?? 0, `software-title-removal-count-${state}`))}
        />
      )}
      {stopped.length > 0 && (
        <CountLine
          testId="software-title-removal-stopped"
          label={t('software.titleRemoval.stopped')}
          counts={stopped.map((state) => stateCount(state, summary.stoppedCounts[state] ?? 0, `software-title-removal-stopped-${state}`))}
        />
      )}
      {finished.length > 0 && (
        <CountLine
          testId="software-title-removal-finished"
          label={t('software.titleRemoval.finished')}
          counts={finished.map((state) => stateCount(state, summary.finishedCounts[state] ?? 0, `software-title-removal-finished-${state}`))}
        />
      )}
      {automatic.length > 0 && (
        <CountLine
          testId="software-title-removal-automatic"
          label={t('software.titleRemoval.automatic')}
          counts={automatic.map((state) => ({
            key: state,
            label: automaticLabel(t, state, summary.automatic[state] ?? 0, summary.automaticWaitingUntil ?? null),
            testId: `software-title-removal-automatic-${state}`,
            onOpen: () => openDrawerOn(title, 'softwareRemoval.automatic', [state]),
          }))}
        />
      )}
      {showFailures && (
        <p>
          <button
            type="button"
            data-print="keep"
            onClick={() => openDrawerOn(title, 'softwareRemoval.status', FAILURE_STATES)}
            className="text-destructive hover:underline"
            data-testid="software-title-removal-failures"
          >
            {t('software.titleRemoval.recentFailures', { formatted: formatNumber(summary.recentFailures) })}
          </button>
        </p>
      )}
      {summary.keepRemoving && (
        <p className="text-muted-foreground" data-testid="software-title-removal-keep">
          {keepRemovingState(summary)}
        </p>
      )}
      {canStop && (
        <p>
          <button
            type="button"
            onClick={() => rowsCurrent && setStopOpen(true)}
            aria-disabled={rowsCurrent ? undefined : 'true'}
            title={rowsCurrent ? undefined : t('inventoryFilters.rowsLoading')}
            className="text-destructive hover:underline aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            data-testid="software-title-removal-stop"
          >
            {t('software.removal.stop')}
          </button>
        </p>
      )}
      {stopOpen && <CloseOnListChange onChange={() => setStopOpen(false)} />}
      {stopOpen && (
        <ConfirmDialog
          open
          onClose={() => setStopOpen(false)}
          onConfirm={() => void stop()}
          title={t('software.removal.stopTitle', { name })}
          message={t('software.removal.stopMessage')}
          confirmLabel={t('software.removal.stop')}
          variant="warning"
          isLoading={stopping}
          confirmTestId="software-title-removal-stop-confirm"
          dialogTestId="software-title-removal-stop-dialog"
        />
      )}
    </div>
  );
}

/**
 * Says once, above the list, that the removal status of titles on screen could
 * not be read. Retry reads only those titles again, in one request, and the
 * notice stays until they are answered.
 */
export function TitleRemovalNotice() {
  const { t } = useTranslation('policies');
  useSyncExternalStore(subscribeFailed, () => failedVersion, () => failedVersion);
  const failed = [...failedRows.values()];
  const fault = failed.some((row) => row.error.kind !== 'forbidden');
  return (
    <StateRegion label={t('software.titleRemoval.region')}>
      {failed.length === 0 ? null : fault ? (
        <ReadFailed
          variant="warning"
          message={t('software.titleRemoval.failedToLoad')}
          onRetry={() => Promise.all(failed.map((row) => row.read()))}
          testId="software-title-removal-failed"
        />
      ) : (
        <p role="alert" className="text-sm text-muted-foreground" data-testid="software-title-removal-denied">
          {t('software.titleRemoval.failedToLoad')} {t('common:shared.accessDenied.message')}
        </p>
      )}
    </StateRegion>
  );
}

/** The registry's status line (`SOFTWARE_TITLE_STATUS_LINES`). */
export function titleRemovalStatusLine(row: SoftwareTitleRow) {
  return <TitleRemovalStatus row={row} />;
}
