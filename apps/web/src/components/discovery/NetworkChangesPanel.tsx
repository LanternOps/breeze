import { useCallback, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '@/lib/i18n/format';
import { usePermissions } from '@/lib/permissions';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { useAskedRows } from '../billing/shared/useAskedRows';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { showToast } from '../shared/Toast';
import { LoadErrorState, StateRegion } from '../shared/states';
import AcknowledgeChangesDialog from './AcknowledgeChangesDialog';
import { flatFilterSupports } from './discoveryListFilter';
import LoadMoreRows from './LoadMoreRows';
import NetworkChangeDetailModal from './NetworkChangeDetailModal';
import { CHANGES_PREFIX, CHANGE_LEGACY_KEYS, CHANGE_RULES, askedChanges, changesQuery, withAnyState } from './networkChangeFilter';
import NetworkChangeList from './NetworkChangeList';
import { CHANGES_PAGE_SIZE } from './networkChangePages';
import NetworkChangesEmpty from './NetworkChangesEmpty';
import type { NetworkChangeEvent } from './networkTypes';
import { useChangeProfiles, useNetworkChanges } from './useNetworkChanges';

const NO_CHANGES: NetworkChangeEvent[] = [];

type NetworkChangesPanelProps = {
  currentOrgId: string | null;
  siteOptions: Array<{ id: string; name: string }>;
  timezone?: string;
  /**
   * The site the page's hash names (`#changes/site/<id>`). With `onSiteChange`
   * the hash owns the site filter: the dropdown shows it and writes it back.
   */
  siteId?: string;
  onSiteChange?: (siteId: string | null, resetFilters?: boolean) => void;
  /** The page has not cleared reads yet (its site is still resolving): fetch nothing. */
  readsHeld?: boolean;
};

export default function NetworkChangesPanel({
  currentOrgId, siteOptions, timezone, siteId, onSiteChange, readsHeld = false,
}: NetworkChangesPanelProps) {
  const { t } = useTranslation('discovery');
  const supports = useMemo(() => flatFilterSupports(CHANGE_RULES, t('networkChangesPanel.filterNotHere')), [t]);
  const filterState = useListFilterHash({ hashPrefix: CHANGES_PREFIX, legacyKeys: CHANGE_LEGACY_KEYS, supports });
  const { filter, held, ready } = filterState;
  const asked = useMemo(() => askedChanges(held ? null : filter), [filter, held]);

  // The hash owns the site when the page hands it over; otherwise the dropdown's own state does.
  const [ownSite, setOwnSite] = useState<string | null>(null);
  const site = onSiteChange ? (siteId ?? null) : ownSite;
  const chooseSite = (next: string | null) => {
    // A baseline is one site's. The page takes it off with the site, in one step: Back brings both back.
    if (onSiteChange) onSiteChange(next);
    else setOwnSite(next);
  };
  const clearFilters = () => {
    if (onSiteChange && site !== null) {
      onSiteChange(null, true);
      return;
    }
    setOwnSite(null);
    filterState.clearFilters();
  };

  const scope = `${currentOrgId}|${site}`;
  const query = ready && !held && !readsHeld ? changesQuery(currentOrgId, site, asked) : null;
  const { loaded, loading, error: loadError, loadingMore, moreError, readAgain, readMore, markAcknowledged } = useNetworkChanges({ query, scope });
  const changes = loaded?.rows ?? NO_CHANGES;
  const { profiles, state: profilesState, error: profilesError, read: readProfiles } = useChangeProfiles(currentOrgId, readsHeld);

  const { can } = usePermissions();
  // Without the permission nothing is offered. Refused all the same: the panel says so.
  const mayAcknowledge = can('alerts', 'acknowledge');
  const mayLink = can('devices', 'write');
  const [ackRefused, setAckRefused] = useState(false);
  const [linkRefused, setLinkRefused] = useState(false);

  const linkedDeviceIds = useMemo(
    () => [...new Set(changes.flatMap(({ linkedDeviceId }) => (linkedDeviceId ? [linkedDeviceId] : [])))],
    [changes],
  );
  const { options: deviceOptions } = useDeviceOptions({
    orgId: currentOrgId ?? undefined,
    includeIds: linkedDeviceIds,
    enabled: linkedDeviceIds.length > 0,
  });
  const devices = useMemo(() => new Map(deviceOptions.map(({ id, displayName, hostname }) => [
    id, { name: deviceDisplayLabel(displayName, hostname, id), hostname },
  ])), [deviceOptions]);

  // As it was opened, for when a read no longer holds it: the note typed in its dialog is still being written.
  const [opened, setOpened] = useState<{ change: NetworkChangeEvent; atLink: boolean; scope: string } | null>(null);
  const openedRow = opened?.scope === scope ? changes.find(({ id }) => id === opened.change.id) ?? opened.change : null;
  // A link just made counts before the list is read again.
  const linkedDeviceId = openedRow?.linkedDeviceId ?? opened?.change.linkedDeviceId ?? null;
  const openedChange = useMemo(() => openedRow && { ...openedRow, linkedDeviceId }, [openedRow, linkedDeviceId]);

  /** `inDialog`: the dialog shows the failure itself, so no toast says it too. */
  const acknowledge = async (id: string, notes?: string, inDialog = false) => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/network/changes/${id}/acknowledge`, { method: 'POST', body: JSON.stringify(notes ? { notes } : {}) }),
        errorFallback: t('networkChangesPanel.errors.acknowledgeEvent'),
        successMessage: t('networkChangesPanel.messages.eventAcknowledged'),
        suppressErrorToast: () => inDialog,
        onUnauthorized: handleSessionExpired,
      });
    } catch (failure) {
      if (failure instanceof ActionError && failure.status === 403) setAckRefused(true);
      throw failure;
    }
    settled.current.add(id);
    markAcknowledged([id]);
    // It leaves the list of the unacknowledged ones, and its dialog goes with it.
    if (inDialog && asked.state === 'unacknowledged') setOpened(null);
    await readAgain();
  };

  const linkDevice = async (id: string, deviceId: string) => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/network/changes/${id}/link-device`, { method: 'POST', body: JSON.stringify({ deviceId }) }),
        errorFallback: t('networkChangesPanel.errors.linkDevice'),
        successMessage: t('networkChangesPanel.messages.deviceLinked'),
        suppressErrorToast: () => true,
        onUnauthorized: handleSessionExpired,
      });
    } catch (failure) {
      if (failure instanceof ActionError && failure.status === 403) setLinkRefused(true);
      throw failure;
    }
    setOpened((now) => (now?.change.id === id ? { ...now, change: { ...now.change, linkedDeviceId: deviceId } } : now));
    // Not awaited: the window hears at once that the link is made.
    void readAgain();
  };

  const rowsOf = useCallback(
    (ids: readonly string[]) => changes.filter((change) => !change.acknowledged && ids.includes(change.id)),
    [changes],
  );
  // A question is about the list it was asked in: another filter, site or organization closes it.
  const questionScope = `${scope}|${query}`;
  const currentScope = useRef(questionScope);
  currentScope.current = questionScope;
  const { asked: question, ask, close } = useAskedRows<'acknowledge', NetworkChangeEvent>(questionScope, rowsOf);
  // One that was acknowledged by itself meanwhile is neither named nor sent, also when it has left the list.
  const settled = useRef(new Set<string>());
  const toAcknowledge = question
    ? question.rows.filter(({ id }) => !settled.current.has(id) && !changes.some((change) => change.id === id && change.acknowledged))
    : [];
  // Kept when the question is closed without an answer, as the text in it is the person's.
  const [note, setNote] = useState('');
  const [acknowledging, setAcknowledging] = useState(false);

  const acknowledgeTicked = async () => {
    if (!question || acknowledging) return;
    const ids = toAcknowledge.map(({ id }) => id);
    const notes = note.trim();
    const errorFallback = t('networkChangesPanel.errors.acknowledgeSelected');
    setAcknowledging(true);
    let sent = 0;
    let count = 0;
    let refused = 0;
    try {
      // The route takes one page of events at a time.
      while (sent < ids.length) {
        const eventIds = ids.slice(sent, sent + CHANGES_PAGE_SIZE);
        const answer = await runAction<{ acknowledged: number; refused: number }>({
          request: () => fetchWithAuth('/network/changes/bulk-acknowledge', {
            method: 'POST',
            body: JSON.stringify({ eventIds, ...(notes ? { notes } : {}) }),
          }),
          errorFallback,
          parseSuccess: (data) => {
            const { acknowledgedCount, inaccessibleCount } = (data ?? {}) as { acknowledgedCount?: unknown; inaccessibleCount?: unknown };
            return {
              acknowledged: typeof acknowledgedCount === 'number' ? acknowledgedCount : eventIds.length,
              refused: typeof inaccessibleCount === 'number' ? inaccessibleCount : 0,
            };
          },
          onUnauthorized: handleSessionExpired,
        });
        sent += eventIds.length;
        count += answer.acknowledged;
        refused += answer.refused;
        // The answer does not name the refused ones: then the read below tells which were acknowledged.
        if (answer.refused === 0) markAcknowledged(eventIds);
      }
      setNote('');
      close();
    } catch (failure) {
      if (failure instanceof ActionError && failure.status === 403) {
        setAckRefused(true);
        close();
      } else if (currentScope.current === questionScope) {
        // The question stays, about those that are left.
        ask('acknowledge', ids.slice(sent));
      }
      handleActionError(failure, errorFallback);
    } finally {
      setAcknowledging(false);
    }
    if (sent === 0) return;
    showToast({
      type: refused > 0 ? 'warning' : 'success',
      message: t('networkChangesPanel.messages.acknowledgedCount', { count }),
      ...(refused > 0 ? { detail: t('networkChangesPanel.messages.notAcknowledgedCount', { count: refused }) } : {}),
    });
    await readAgain();
  };

  const countText = !loaded
    ? null
    : !loaded.more
      ? t('networkChangesPanel.eventsLoaded', { count: changes.length })
      : loaded.total === null
        ? t('networkChangesPanel.eventsLoadedMore', { shown: formatNumber(changes.length) })
        : t('networkChangesPanel.eventsLoadedOf', { shown: formatNumber(changes.length), total: formatNumber(loaded.total) });
  const errorState = loadError && (
    <LoadErrorState error={loadError} onRetry={() => void readAgain()} title={t('networkChangesPanel.errors.loadChanges')} testId="changes-load-error" />
  );

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h2 className="text-lg font-semibold">{t('networkChangesPanel.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('networkChangesPanel.description')}</p>
        </div>
        <button
          type="button"
          onClick={() => void readAgain()}
          className="ml-auto inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t('common:actions.refresh')}
        </button>
      </div>

      {[ackRefused && t('networkChangesPanel.permissionAcknowledge'), linkRefused && t('networkChangesPanel.permissionLink')].map((text) => text && (
        <div key={text} role="alert" className="mt-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">{text}</div>
      ))}
      <StateRegion label={t('networkChangesPanel.title')}>
        {profilesError && (
          <div className="mt-4">
            <LoadErrorState
              error={profilesError}
              onRetry={() => void readProfiles()}
              title={t('networkChangesPanel.errors.loadProfileFilters')}
              size="sm"
              testId="changes-profiles-error"
            />
          </div>
        )}
      </StateRegion>

      <div className="mt-4">
        <NetworkChangeList
          changes={changes}
          more={loaded?.more ?? false}
          countText={countText}
          // An organization without profiles is told how to start, so "no events" waits for both answers.
          // Neither rows nor a failure to tell of: the session has ended, and the sign-in is on its way.
          loading={loading || (!loaded && !loadError) || (changes.length === 0 && profilesState === 'loading')}
          error={loaded || loading ? null : loadError}
          staleError={loaded ? loadError : null}
          errorState={errorState}
          onRetry={readAgain}
          outdated={loaded !== null && loaded.key !== query}
          listKey={scope}
          filterState={filterState}
          supports={supports}
          asked={asked}
          onClearFilters={clearFilters}
          siteId={site}
          siteOptions={siteOptions}
          onSite={chooseSite}
          profiles={profiles}
          profileNamesState={profilesState}
          devices={devices}
          timezone={timezone}
          mayAcknowledge={mayAcknowledge}
          mayLink={mayLink}
          acknowledgeOff={ackRefused ? t('networkChangesPanel.permissionAcknowledge') : undefined}
          linkOff={linkRefused ? t('networkChangesPanel.permissionLink') : undefined}
          onDetails={(change) => setOpened({ change, atLink: false, scope })}
          onLink={(change) => setOpened({ change, atLink: true, scope })}
          onAcknowledge={({ id }) => acknowledge(id).catch((failure) => handleActionError(failure, t('networkChangesPanel.errors.acknowledgeEvent')))}
          onAcknowledgeTicked={(ids) => ask('acknowledge', ids)}
          empty={(
            <NetworkChangesEmpty
              asked={asked}
              siteId={site}
              profiles={profiles}
              profilesKnown={profilesState === 'known'}
              onShowAcknowledged={() => filterState.setFilter(withAnyState(filter))}
              onClearFilters={clearFilters}
            />
          )}
        />
        {loaded?.more && (
          <LoadMoreRows
            onLoadMore={() => void readMore()}
            busy={loadingMore}
            waiting={loading}
            error={moreError}
            errorTitle={t('networkChangesPanel.errors.loadMore')}
            note={t('networkChangesPanel.pagerCountsLoaded')}
            testId="changes-load-more"
          />
        )}
      </div>

      <AcknowledgeChangesDialog
        changes={toAcknowledge.length > 0 ? toAcknowledge : null}
        note={note}
        onNote={setNote}
        busy={acknowledging}
        onClose={close}
        onConfirm={() => void acknowledgeTicked()}
      />
      <NetworkChangeDetailModal
        open={openedChange !== null}
        event={openedChange}
        startAtLink={opened?.atLink}
        timezone={timezone}
        currentOrgId={currentOrgId}
        canAcknowledge={mayAcknowledge && !ackRefused}
        canLinkDevice={mayLink && !linkRefused}
        onClose={() => setOpened(null)}
        onAcknowledge={(id, notes) => acknowledge(id, notes, true)}
        onLinkDevice={linkDevice}
      />
    </div>
  );
}
