/**
 * The removal status line under a Software Inventory title's policy badge
 * (feature #14640 W6, spec §4.2): "Removing: 12 queued · 3 running · 40
 * removed · 2 failed", "Keep removing: on", failures of the last 24 hours
 * when no removal runs, and Stop removal. Each count opens the application
 * drawer filtered to that state (ui-coherence rule 5).
 *
 * One request per page: each row asks for its title and the requests made
 * in the same turn go out as one `POST /software-inventory/removals/summary`
 * per organization and site (chunks of SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES).
 * While the answer loads, and when it fails, the line is absent: a missing
 * answer is never drawn as zero counts, and the list works without it.
 *
 * Under a site (the inventory's site scope chip, `TitleRemovalSiteContext`,
 * #14786) the counts cover only that site's devices, and Stop is offered only
 * for a removal wholly inside it (`services/softwareRemoval/summary.ts`).
 */
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  SOFTWARE_REMOVAL_STOP_MAX_RUNS,
  SOFTWARE_REMOVAL_SUMMARY_MAX_TITLES,
  softwareRemovalTitleKey,
  type FilterConditionGroup,
  type SoftwareRemovalSummary,
  type SoftwareRemovalSummaryResponse,
  type SoftwareRemovalTargetStatus,
  type SoftwareRemovalTitleSummary,
} from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { usePermissions } from '../../../lib/permissions';
import { ActionError, runAction } from '../../../lib/runAction';
import { formatNumber } from '../../../lib/i18n/format';
import { showToast } from '../../shared/Toast';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import { parseListHash, writeListHash } from '../../shared/list/useListHashState';
import { SOFTWARE_APP_DEVICES_HASH_PREFIX, writeDrawerHash } from '../softwareDeviceList';
import { titleRowId, type SoftwareTitleKey, type SoftwareTitleRow } from '../titles/types';

// ---------------------------------------------------------------------------
// One summary request per page
// ---------------------------------------------------------------------------

type Answer = SoftwareRemovalTitleSummary | null;

/** The site the titles list is scoped to (`SoftwareInventory.tsx` provides it); null = no site. */
export const TitleRemovalSiteContext = createContext<string | null>(null);

interface Waiter {
  orgId: string | null;
  siteId: string | null;
  title: SoftwareTitleKey;
  seq: number;
  resolve(answer: Answer): void;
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
  queued = new Map();
  flushScheduled = false;
}

/** The title's removal summary, batched with every other title asked for in the same turn; null when it could not be read. */
function requestTitleRemovalSummary(orgId: string | null, siteId: string | null, title: SoftwareTitleKey): Promise<Answer> {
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
        const data = answer?.data ?? null;
        let changed = false;
        const allowed = answer?.keepRemovingAllowed;
        if (allowed !== undefined && keepAllowed.get(scopeKey(orgId, siteId)) !== allowed) {
          keepAllowed.set(scopeKey(orgId, siteId), allowed);
          changed = true;
        }
        for (const w of mine) {
          const answer = data?.[softwareRemovalTitleKey(w.title.name, w.title.vendor)] ?? null;
          const key = knownKey(orgId, w.title, siteId);
          if (newest.get(key) === w.seq) {
            if (answer) known.set(key, answer);
            else known.delete(key);
            changed = true;
          }
          w.resolve(answer);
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
): Promise<{ data: SoftwareRemovalSummary; keepRemovingAllowed: boolean | undefined } | null> {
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
      return null;
    }
    // An answer without the flag leaves Keep and Stop removing as they were.
    const allowed = typeof body.keepRemovingAllowed === 'boolean' ? body.keepRemovingAllowed : undefined;
    return { data: body.data, keepRemovingAllowed: allowed };
  } catch (err) {
    console.warn('[TitleRemovalStatus] the removal summary failed', err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// The line
// ---------------------------------------------------------------------------

/** The states a running removal's devices are counted in, in the line's order. */
const COUNTED: readonly SoftwareRemovalTargetStatus[] = [
  'queued',
  'running',
  'uninstalled',
  'removed',
  'still_present',
  'failed',
  'expired',
  'cancelled',
];

/** What "failed in the last 24 hours" counts (`recentFailures`, services/softwareRemoval/summary.ts). */
const FAILURE_STATES: SoftwareRemovalTargetStatus[] = ['failed', 'expired', 'still_present'];

type Translate = ReturnType<typeof useTranslation<'policies'>>['t'];

function countLabel(t: Translate, status: SoftwareRemovalTargetStatus, n: number): string {
  const formatted = formatNumber(n);
  switch (status) {
    case 'queued': return t('software.titleRemoval.counts.queued', { formatted });
    case 'running': return t('software.titleRemoval.counts.running', { formatted });
    case 'uninstalled': return t('software.titleRemoval.counts.uninstalled', { formatted });
    case 'removed': return t('software.titleRemoval.counts.removed', { formatted });
    case 'still_present': return t('software.titleRemoval.counts.still_present', { formatted });
    case 'failed': return t('software.titleRemoval.counts.failed', { formatted });
    case 'expired': return t('software.titleRemoval.counts.expired', { formatted });
    default: return t('software.titleRemoval.counts.cancelled', { formatted });
  }
}

/** Opens the application drawer on the title with its device list filtered to `statuses`. */
function openDrawerOn(title: SoftwareTitleKey, statuses: SoftwareRemovalTargetStatus[]): void {
  const opened = writeDrawerHash(window.location.hash, { name: title.name, vendor: title.vendor });
  const opts = { hashPrefix: SOFTWARE_APP_DEVICES_HASH_PREFIX };
  const filter: FilterConditionGroup = {
    operator: 'AND',
    conditions: [{ field: 'softwareRemoval.status', operator: 'in', value: statuses }],
  };
  window.location.hash = writeListHash(opened, { ...parseListHash(opened, opts), filter, page: 1 }, opts);
}

const LINK = 'text-primary hover:underline';

export function TitleRemovalStatus({ row }: { row: SoftwareTitleRow }) {
  const { t } = useTranslation('policies');
  const orgScope = useOrgScope();
  const orgId = orgScope.scope === 'org' ? orgScope.orgId : null;
  const siteId = useContext(TitleRemovalSiteContext);
  const { can } = usePermissions();
  const [summary, setSummary] = useState<Answer>(null);
  const [reads, setReads] = useState(0);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { name, vendor } = row;

  useEffect(() => {
    let live = true;
    setSummary(null);
    void requestTitleRemovalSummary(orgId, siteId, { name, vendor }).then((answer) => {
      if (live) setSummary(answer);
    });
    return () => {
      live = false;
    };
  }, [orgId, siteId, name, vendor, reads]);

  if (!summary) return null;
  const title = { name, vendor };
  const runIds = summary.activeRunIds;
  const active = runIds.length > 0;
  // `counts` covers every running removal that reaches the caller's devices (and the site in
  // view); `activeRunIds` only those wholly inside them, the ones Stop may stop. So a removal
  // that also reaches other sites still shows its counts here, without Stop.
  const counts = COUNTED.filter((s) => (summary.counts[s] ?? 0) > 0);
  const showFailures = counts.length === 0 && summary.recentFailures > 0;
  // As the drawer: only what no device has picked up yet can be stopped.
  const canStop = can('devices', 'execute') && active && (summary.counts.queued ?? 0) > 0;
  if (counts.length === 0 && !summary.keepRemoving && !showFailures && !canStop) return null;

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
    setReads((n) => n + 1);
  };

  return (
    <div className="space-y-0.5 text-xs" data-testid={`software-title-removal-${titleRowId(row)}`}>
      {counts.length > 0 && (
        <p className="flex flex-wrap items-baseline gap-x-1">
          <span className="text-muted-foreground">{t('software.titleRemoval.removing')}</span>
          {counts.map((status, i) => (
            <span key={status} className="whitespace-nowrap">
              {i > 0 && <span aria-hidden="true" className="mr-1 text-muted-foreground">·</span>}
              <button
                type="button"
                onClick={() => openDrawerOn(title, [status])}
                className={LINK}
                data-testid={`software-title-removal-count-${status}`}
              >
                {countLabel(t, status, summary.counts[status] ?? 0)}
              </button>
            </span>
          ))}
        </p>
      )}
      {showFailures && (
        <p>
          <button
            type="button"
            onClick={() => openDrawerOn(title, FAILURE_STATES)}
            className="text-destructive hover:underline"
            data-testid="software-title-removal-failures"
          >
            {t('software.titleRemoval.recentFailures', { formatted: formatNumber(summary.recentFailures) })}
          </button>
        </p>
      )}
      {summary.keepRemoving && (
        <p className="text-muted-foreground" data-testid="software-title-removal-keep">
          {t('software.titleRemoval.keepRemovingOn')}
        </p>
      )}
      {canStop && (
        <p>
          <button
            type="button"
            onClick={() => setStopOpen(true)}
            className="text-destructive hover:underline"
            data-testid="software-title-removal-stop"
          >
            {t('software.removal.stop')}
          </button>
        </p>
      )}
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

/** The registry's status line (`SOFTWARE_TITLE_STATUS_LINES`). */
export function titleRemovalStatusLine(row: SoftwareTitleRow) {
  return <TitleRemovalStatus row={row} />;
}
