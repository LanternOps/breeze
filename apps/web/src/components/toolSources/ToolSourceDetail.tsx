import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { runClientAction } from '../../lib/runClientAction';
import { navigateTo } from '../../lib/navigation';
import { formatDateTime } from '../../lib/dateTimeFormat';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { RecordPage, type RecordHeaderSpec, type RecordStatus } from '../shared/record';
import { loadErrorFromThrown, StateRegion } from '../shared/states';
import { useStateRegion } from '../shared/states/StateRegion';
import { STATE_BUTTON } from '../shared/states/stateButton';
import {
  deleteToolSource,
  discoverToolSource,
  getToolSource,
  listSourceTools,
  type ToolSourceDto,
  type ToolSourceToolDto,
} from './api';
import { DiscoveredToolsTable } from './DiscoveredToolsTable';
import { discoveryEnded } from './discoveryEnded';
import { ToolSourceDialog, ToolSourceForm } from './ToolSourceForm';
import { ToolTestDrawer } from './ToolTestDrawer';
import { useMayChangeToolSource } from './useToolSourceActions';

const HOME_HREF = '/settings/tool-sources';

const STATUS_ROLE: Record<ToolSourceDto['status'], StatusPillRole> = { active: 'success', error: 'danger', disabled: 'neutral' };

/** The pauses between two reads while a re-discovery is waited for: a minute in all. */
const REDISCOVERY_PAUSES = Array<number>(20).fill(3000);
/** The same for the discovery of a source that was just added: less and less often, four minutes in all. */
const FIRST_DISCOVERY_PAUSES = [2, 3, 4, 6, 9, 13, 20, 30, 30, 30, 30, 30, 33].map((seconds) => seconds * 1000);
/** A source this old was not just added. Generous: the clock here is compared with the one of the server. */
const JUST_ADDED_MS = 10 * 60_000;

/** `last_error` of a source that works, before the names of its tools that are gone (`services/toolSources/discovery.ts`). */
const REMOVED_TOOLS_NOTE = 'enabled tools removed by re-discovery: ';

/**
 * One tool source: its connection facts, its discovered tools, and the
 * lifecycle actions (re-discover, edit, delete). Discovery is asynchronous
 * (a BullMQ job), so after queueing one, and on a source that was just added,
 * the page polls the source row until its `lastDiscoveredAt` moves — otherwise
 * the tool list silently stays stale and the button reads as a no-op.
 */
export default function ToolSourceDetail({ sourceId }: { sourceId: string }) {
  // Keyed: a discovery, a form or an answer of one source never passes to the next.
  return <ToolSourceRecord key={sourceId} sourceId={sourceId} />;
}

function ToolSourceRecord({ sourceId }: { sourceId: string }) {
  const { t } = useTranslation('toolSources');
  const mayChange = useMayChangeToolSource();
  const [source, setSource] = useState<ToolSourceDto | null>(null);
  const [tools, setTools] = useState<ToolSourceToolDto[]>([]);
  const [status, setStatus] = useState<RecordStatus>('loading');
  // The source as it was when the form opened: what is typed stays, whatever is read meanwhile.
  const [editing, setEditing] = useState<ToolSourceDto | null>(null);
  const [testing, setTesting] = useState<ToolSourceToolDto | null>(null);
  // The discovery that the page waits for: the one of a source that was just added, or one that was asked for here.
  const [waiting, setWaiting] = useState<'first' | 'asked' | null>(null);
  const discovering = waiting === 'asked';
  // The first discovery ended while the page waited for it.
  const [found, setFound] = useState(false);
  // The page is loaded, but reading it again failed.
  const [refreshFailed, setRefreshFailed] = useState(false);
  // The source as it was when a discovery started that has not ended within the poll.
  const [pendingSince, setPendingSince] = useState<ToolSourceDto | null>(null);
  // An answer from before the source or a tool was changed must not take the change back.
  const reads = useRef(0);
  const sourceFrom = useRef(0);
  const toolsFrom = useRef(0);
  // The server refused the source: only Retry reads it again, and a late answer of a save changes nothing.
  const refused = useRef(false);
  // The discovery that is waited for; a refusal ends the wait.
  const wait = useRef(0);
  const updateTools = useCallback((change: (tools: ToolSourceToolDto[]) => ToolSourceToolDto[]) => {
    if (refused.current) return;
    toolsFrom.current = reads.current;
    setTools(change);
  }, []);
  // The poll below runs for some minutes. Without this the loop
  // keeps setting state (and issuing requests) after the user has navigated
  // away — a leak whose only symptom in production is a React warning.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  /** The source as the server has it now; null when it was refused or there was no answer. */
  const load = useCallback(async (): Promise<ToolSourceDto | null> => {
    const read = ++reads.current;
    try {
      const [loadedSource, loadedTools] = await Promise.all([
        getToolSource(fetchWithAuth, sourceId),
        listSourceTools(fetchWithAuth, sourceId),
      ]);
      if (!mounted.current) return loadedSource;
      if (read > sourceFrom.current) {
        sourceFrom.current = read;
        refused.current = false;
        setSource(loadedSource);
        setStatus('ready');
        setRefreshFailed(false);
      }
      if (read > toolsFrom.current) {
        toolsFrom.current = read;
        setTools(loadedTools);
      }
      return loadedSource;
    } catch (err) {
      const failure = loadErrorFromThrown(err);
      // Nothing to say of an ended session (the auth redirect is on its way), nor of a read that a newer one overtook.
      if (!failure || !mounted.current || read < sourceFrom.current) return null;
      const isRefusal = failure.kind === 'notFound' || failure.kind === 'forbidden';
      if (isRefusal) {
        sourceFrom.current = read;
        refused.current = true;
        wait.current += 1;
        setSource(null);
        setEditing(null);
        setTesting(null);
        setWaiting(null);
        setPendingSince(null);
      }
      // One failed read must not take away a page that is already there.
      setStatus((now) => (now === 'ready' && !isRefusal ? now : failure));
      setRefreshFailed(!isRefusal);
      return null;
    }
  }, [sourceId]);

  const reload = async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setStatus('loading');
    await load();
  };

  useEffect(() => {
    void load();
  }, [load]);

  /** Reads the source until the discovery that runs since `before` has ended, or the pauses are used up. */
  const waitForDiscovery = useCallback(async (before: ToolSourceDto, kind: 'first' | 'asked') => {
    const mine = ++wait.current;
    setPendingSince(null);
    setFound(false);
    setWaiting(kind);
    let ended = false;
    // Bounded on purpose: a job that never ends would otherwise keep the poll
    // going for the life of the tab.
    for (const pause of kind === 'first' ? FIRST_DISCOVERY_PAUSES : REDISCOVERY_PAUSES) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (!mounted.current || mine !== wait.current) return;
      const refreshed = await load();
      if (!mounted.current || mine !== wait.current) return;
      ended = refreshed !== null && discoveryEnded(before, refreshed);
      if (!ended) continue;
      // The source and its tools are two requests: the tools can have been answered before the discovery saved them.
      if (refreshed?.lastDiscoveredAt !== before.lastDiscoveredAt) {
        await load();
        if (!mounted.current || mine !== wait.current) return;
        setFound(before.lastDiscoveredAt === null);
      }
      break;
    }
    setWaiting(null);
    if (!ended) setPendingSince(before);
  }, [load]);

  // A source that was just added: its first discovery is queued, and nobody pressed a button for it.
  useEffect(() => {
    if (!source || source.status !== 'active' || source.lastDiscoveredAt || waiting || pendingSince) return;
    if (Date.now() - Date.parse(source.updatedAt) > JUST_ADDED_MS) setPendingSince(source);
    else void waitForDiscovery(source, 'first');
  }, [source, waiting, pendingSince, waitForDiscovery]);

  const rediscover = async () => {
    if (!source) return;
    const before = source;
    const asked = wait.current;
    try {
      const result = await runClientAction(() => discoverToolSource(fetchWithAuth, sourceId), {
        errorFallback: t('toasts.discoveryFailed'),
        successMessage: (result) => result?.warning ? '' : t('toasts.discoveryQueued'),
      });
      if (result?.warning === 'discovery_not_queued') {
        showToast({ type: 'warning', message: t('toasts.rediscoveryNotQueued') });
        return;
      }
    } catch (err) {
      handleActionError(err, t('toasts.discoveryFailed'));
      return;
    }
    if (asked !== wait.current) return;
    await waitForDiscovery(before, 'asked');
  };

  const remove = async () => {
    try {
      await runClientAction(() => deleteToolSource(fetchWithAuth, sourceId), {
        errorFallback: t('toasts.deleteFailed'),
        successMessage: t('toasts.deleted'),
      });
      if (mounted.current) {
        // The source is gone, and what was not saved for its tools with it: nothing to ask about.
        // A read that is still on its way does not bring the tools back, and "0 tools found" is no news.
        flushSync(() => {
          setFound(false);
          updateTools(() => []);
        });
        void navigateTo(HOME_HREF);
      }
    } catch (err) {
      handleActionError(err, t('toasts.deleteFailed'));
    }
  };

  /** What stands in the place of the tools while no discovery has ended; null once one has. */
  const firstDiscovery = (record: ToolSourceDto): 'looking' | 'unfinished' | null => {
    if (record.lastDiscoveredAt || tools.length > 0) return null;
    if (waiting) return 'looking';
    if (pendingSince && !discoveryEnded(pendingSince, record)) return 'unfinished';
    return record.status === 'active' ? 'looking' : null;
  };

  const header = (record: ToolSourceDto): RecordHeaderSpec<ToolSourceDto> => ({
    title: record.name,
    testIds: { scopeBadge: 'scope-badge' },
    status: {
      label: t(/* i18n-dynamic */ `detail.status.${record.status}`),
      role: STATUS_ROLE[record.status] ?? 'neutral',
      testId: `tool-source-status-${record.status}`,
    },
    scope: { orgId: record.orgId, partnerWide: record.orgId === null },
    identity: [
      { label: t('form.slug'), value: record.slug, mono: true },
      { label: t('detail.endpoint'), value: record.endpointUrl, mono: true },
      ...(record.kind === 'openapi' && record.specUrl
        ? [{ label: t('detail.specUrl'), value: record.specUrl, mono: true, testId: 'tool-source-spec-url' }]
        : []),
      { label: t('detail.lastDiscovered'), value: record.lastDiscoveredAt ? formatDateTime(record.lastDiscoveredAt) : t('list.never') },
    ],
    banners: [
      record.status === 'error' && record.lastError && (
        <p data-testid="tool-source-last-error" className="text-sm text-destructive [overflow-wrap:anywhere]">{record.lastError}</p>
      ),
      record.status === 'active' && <RemovedTools key="removed" note={record.lastError} />,
      // Before the first discovery the place of the tools says it.
      pendingSince && !waiting && record.lastDiscoveredAt && !discoveryEnded(pendingSince, record) && (
        <p role="status" data-testid="tool-source-still-discovering" className="rounded-md border bg-muted/40 p-3 text-sm">
          {t('detail.stillDiscovering')}{' '}
          <button type="button" data-testid="tool-source-check-again" className="font-medium text-primary hover:underline" onClick={() => void load()}>
            {t('detail.checkAgain')}
          </button>
        </p>
      ),
      <DiscoveryWarnings key="warnings" summary={record.lastDiscoverySummary ?? null} />,
    ],
    actions: [
      {
        id: 'rediscover',
        label: discovering ? t('detail.discovering') : t('detail.rediscover'),
        testId: 'tool-source-rediscover',
        primary: true,
        surfaces: ['record'],
        appliesTo: () => true,
        visibleFor: mayChange,
        busy: discovering,
        run: rediscover,
      },
      {
        id: 'edit',
        label: t('detail.edit'),
        testId: 'tool-source-edit',
        surfaces: ['record'],
        appliesTo: () => true,
        visibleFor: mayChange,
        run: async () => setEditing(record),
      },
      {
        id: 'delete',
        label: t('detail.delete'),
        testId: 'tool-source-delete',
        surfaces: ['record'],
        appliesTo: () => true,
        visibleFor: mayChange,
        confirm: 'destructive',
        confirmation: { title: t('list.deleteTitle', { name: record.name }), message: t('detail.deleteConfirm'), confirmLabel: t('detail.delete') },
        run: remove,
      },
    ],
  });

  return (
    <div data-testid={source ? 'tool-source-detail' : undefined}>
      <RecordPage<ToolSourceDto>
        // There is no link kind for a tool source; the header reads the kind only for an organization's own record.
        kind="policy"
        id={sourceId}
        object={t('detail.object')}
        home={{ href: HOME_HREF, label: t('detail.back') }}
        copy={{ errorTitle: t('detail.loadFailed') }}
        testId="tool-source"
        record={source}
        status={status}
        refreshFailed={refreshFailed}
        reload={reload}
        breadcrumbs={(record) => [{ label: t('title'), href: HOME_HREF }, { label: record.name }]}
        header={header}
        body={(record) => (
          <>
            <StateRegion label={t('tools.heading')}>
              <section className="space-y-2">
                <h2 className="text-sm font-medium">{t('tools.heading')}</h2>
                <p role="status" className="sr-only" data-testid="tools-announcement">
                  {firstDiscovery(record) === 'looking' && t('detail.looking')}
                  {firstDiscovery(record) === 'unfinished' && t('detail.unfinished')}
                  {found && t('detail.found', { count: tools.length })}
                </p>
                {firstDiscovery(record) ? (
                  <FirstDiscovery
                    state={firstDiscovery(record)}
                    onLookAgain={() => void waitForDiscovery(record, 'first')}
                  />
                ) : (
                  <DiscoveredToolsTable
                    sourceId={sourceId}
                    kind={record.kind}
                    tools={tools}
                    canChange={mayChange(record)}
                    sourceActive={record.status === 'active'}
                    updateTools={updateTools}
                    onChanged={() => {
                      if (!refused.current) void load();
                    }}
                    onTest={(tool) => setTesting(tool)}
                  />
                )}
              </section>
            </StateRegion>
            <SkippedOperations summary={record.lastDiscoverySummary ?? null} />
          </>
        )}
      />

      {editing && (
        <ToolSourceDialog onClose={() => setEditing(null)} title={t('form.edit')}>
          {(form) => <ToolSourceForm
            {...form}
            source={editing}
            onSaved={(saved, startsDiscovery) => {
              if (refused.current) return;
              sourceFrom.current = reads.current;
              setSource(saved);
              setStatus('ready');
              setEditing(null);
              if (startsDiscovery) void waitForDiscovery(saved, 'asked');
            }}
          />}
        </ToolSourceDialog>
      )}

      {testing && <ToolTestDrawer sourceId={sourceId} tool={testing} onClose={() => setTesting(null)} />}
    </div>
  );
}

/** In the place of the tools, while the discovery of a source that was just added has not ended. */
function FirstDiscovery({ state, onLookAgain }: { state: 'looking' | 'unfinished' | null; onLookAgain: () => void }) {
  const { t } = useTranslation('toolSources');
  const region = useStateRegion();
  const box = 'rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground';
  // The text is hidden from screen readers here: the status line above the box says it to them.
  // `data-state-loading` keeps the focus of "Look again" in the region until there is an answer.
  if (state === 'looking') return <p data-testid="tools-looking" data-state-loading="" aria-hidden="true" className={box}>{t('detail.looking')}</p>;
  return (
    <div data-testid="tools-unfinished" className={box}>
      <p aria-hidden="true">{t('detail.unfinished')}</p>
      <button
        type="button"
        data-testid="tools-look-again"
        data-state-retry=""
        className={`${STATE_BUTTON} mt-3`}
        onClick={(event) => {
          region?.retryStarted(event.currentTarget);
          onLookAgain();
        }}
      >
        {t('detail.lookAgain')}
      </button>
    </div>
  );
}

/** The enabled tools that the last discovery no longer found. They are off; the source works. */
function RemovedTools({ note }: { note: string | null }) {
  const { t } = useTranslation('toolSources');
  if (!note?.startsWith(REMOVED_TOOLS_NOTE)) return null;
  const names = note.slice(REMOVED_TOOLS_NOTE.length).split(', ');
  return (
    <section data-testid="tool-source-removed-tools" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <p>{t('detail.removedTools', { count: names.length })}</p>
      <ul className="list-disc pl-5 font-mono text-xs">
        {names.map((name) => <li key={name} className="break-all">{name}</li>)}
      </ul>
    </section>
  );
}

type DiscoverySummary = ToolSourceDto['lastDiscoverySummary'] | null;

/** Which run the summary describes: a failed run leaves the one before it in place. */
function SummaryAt({ summary, testId, className }: { summary: DiscoverySummary; testId: string; className: string }) {
  const { t } = useTranslation('toolSources');
  if (!summary?.at) return null;
  return <p data-testid={testId} className={className}>{t('detail.summaryAt', { at: formatDateTime(summary.at) })}</p>;
}

// Untrusted text from a vendor-controlled document: rendered only as React
// text nodes. Tolerate an absent/short summary (older rows, older API).

function DiscoveryWarnings({ summary }: { summary: DiscoverySummary }) {
  const { t } = useTranslation('toolSources');
  const warnings = summary?.warnings ?? [];
  if (warnings.length === 0) return null;
  return (
    <section data-testid="tool-source-warnings" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      {warnings.map((warning) => (
        <div key={warning.code}>
          <p>{warning.code === 'server_origin_mismatch' ? t('detail.serverOriginWarning') : warning.code}</p>
          <ul className="mt-1 list-disc pl-5 font-mono text-xs">
            {warning.origins.map((origin) => (
              <li key={origin} className="break-all">{origin}</li>
            ))}
          </ul>
        </div>
      ))}
      <SummaryAt summary={summary} testId="tool-source-warnings-at" className="text-xs" />
    </section>
  );
}

function SkippedOperations({ summary }: { summary: DiscoverySummary }) {
  const { t } = useTranslation('toolSources');
  const skipped = summary?.skipped ?? [];
  const skippedTotal = summary?.skippedTotal ?? skipped.length;
  if (skipped.length === 0) return null;
  return (
    <section data-testid="tool-source-skipped" className="space-y-2">
      <h2 className="text-sm font-medium">{t('detail.skippedHeading')}</h2>
      <p className="text-xs text-muted-foreground">{t('detail.skippedBody')}</p>
      <SummaryAt summary={summary} testId="tool-source-skipped-at" className="text-xs text-muted-foreground" />
      <ul className="divide-y rounded-md border text-sm">
        {skipped.map((skip, index) => (
          <li key={`${skip.name}-${index}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 p-2">
            <span className="break-all font-mono text-xs">{skip.name}</span>
            {(skip.method || skip.path) && (
              <span className="break-all font-mono text-xs text-muted-foreground">
                {[skip.method, skip.path].filter(Boolean).join(' ')}
              </span>
            )}
            <span className="text-xs text-muted-foreground">
              {/* i18n-dynamic: one detail.skipReasons.* key per ToolSourceSkipReason. */}
              {t(/* i18n-dynamic */ `detail.skipReasons.${skip.reason}`, { defaultValue: skip.reason })}
            </span>
          </li>
        ))}
      </ul>
      {skippedTotal > skipped.length && (
        <p className="text-xs text-muted-foreground">
          {t('detail.skippedShowing', { shown: skipped.length, total: skippedTotal })}
        </p>
      )}
    </section>
  );
}
