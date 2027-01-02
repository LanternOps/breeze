import '@/lib/i18n';
import { usePageHistory } from '@/lib/usePageHistory';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHashState } from '@/lib/useHashState';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { Activity, Inbox, ListChecks, ScrollText, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import MaturityBadge from '../shared/MaturityBadge';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import { ListSkeleton } from '../shared/states/LoadingState';
import { useEventStream } from '../../hooks/useEventStream';
import PamOverviewTab from './PamOverviewTab';
import PamRequestsTab from './PamRequestsTab';
import PamRulesTab from './PamRulesTab';
import PamSignerGroupsTab from './PamSignerGroupsTab';
import PamAuditTab from './PamAuditTab';
import { pamTabOf, type PamTab } from './pamTabs';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import type { ReadOutcome } from './useLiveRead';

const ELEVATION_EVENTS = [
  'elevation.requested',
  'elevation.auto_approved',
  'elevation.approved',
  'elevation.denied',
  'elevation.activated',
  'elevation.expired',
  'elevation.revoked',
  'elevation.withdrawn',
];

const TAB_TEST_ID = 'pam-tab-';

/** An event is followed by a refresh this soon; events until then are part of it. */
const EVENT_REFRESH_MS = 750;
/** The overview makes several reads for one refresh, so events refresh it at most this often. */
const OVERVIEW_EVENT_GAP_MS = 3_000;
const DISCONNECTED_REFRESH_MS = 10_000;
const CONNECTED_REFRESH_MS = 30_000;
/** A refresh that got no answer for this long counts as failed. */
const NO_ANSWER_MS = 20_000;

export default function PamPage() {
  usePageHistory();
  const { t } = useTranslation('security');
  // SSR-safe hash tab (#2421): null until the address was read, right after the mount and before anything is
  // painted. No tab is mounted until then: the overview would read for somebody who opens the requests.
  const [openTab, setActiveTab] = useHashState<PamTab | null>(null, (hash) => pamTabOf(hash) ?? 'overview');
  const activeTab = openTab ?? 'overview';
  // Bumped on every elevation.* event (debounced); tabs refetch when it changes.
  const [liveTick, setLiveTick] = useState(0);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventRefreshAt = useRef(-Infinity);

  // One opening of a tab, in one organization: what an earlier opening of the same tab still reads says nothing about this one.
  const scope = orgScopeKey(useOrgScope());
  const visit = useMemo(() => ({ tab: activeTab, scope }), [activeTab, scope]);
  const openVisit = useRef(visit);
  openVisit.current = visit;
  // What became of its last read, and when one last brought all of its data.
  const [lastRead, setLastRead] = useState<{ visit: object; at: Date | null; result: 'full' | 'partial' | 'failed' | 'refused' } | null>(null);
  const [unanswered, setUnanswered] = useState(false);
  // Runs from the first read that got no answer yet; a later one does not start it again.
  const noAnswer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopWaiting = useCallback(() => {
    if (noAnswer.current) clearTimeout(noAnswer.current);
    noAnswer.current = null;
  }, []);
  const startWaiting = useCallback(() => {
    noAnswer.current ??= setTimeout(() => setUnanswered(true), NO_ANSWER_MS);
  }, []);
  const onRead = useCallback((outcome: ReadOutcome) => {
    if (openVisit.current !== visit) return;
    stopWaiting();
    setUnanswered(false);
    setLastRead((prev) => (outcome instanceof Date
      ? { visit, at: outcome, result: 'full' }
      : { visit, at: prev?.visit === visit ? prev.at : null, result: outcome }));
  }, [visit, stopWaiting]);
  useEffect(() => {
    setUnanswered(false);
    startWaiting();
    return stopWaiting;
  }, [visit, startWaiting, stopWaiting]);

  const refresh = useCallback(() => {
    if (document.visibilityState === 'hidden') return;
    startWaiting();
    setLiveTick((tick) => tick + 1);
  }, [startWaiting]);

  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: activeTab, viewOf: (hash) => pamTabOf(hash) ?? 'overview' });
  const switchTab = (tab: PamTab) => {
    // The open tab keeps its filters, which follow its name in the address.
    if (tab === activeTab) return;
    leaveView(() => {
      window.location.hash = tab;
      setActiveTab(tab);
    });
  };

  const { connected, subscribe, unsubscribe } = useEventStream({
    // The stream does not replay events missed while disconnected.
    onConnected: refresh,
    onEvent: (event) => {
      if (!event.type.startsWith('elevation.')) return;
      // Coalesce bursts without postponing refresh indefinitely during a storm.
      if (debounceRef.current) return;
      const rest = activeTab === 'overview' ? eventRefreshAt.current + OVERVIEW_EVENT_GAP_MS - Date.now() : 0;
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null;
        eventRefreshAt.current = Date.now();
        refresh();
      }, Math.max(EVENT_REFRESH_MS, rest));
    },
  });

  useEffect(() => {
    subscribe(ELEVATION_EVENTS);
    return () => {
      unsubscribe(ELEVATION_EVENTS);
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [subscribe, unsubscribe]);

  useEffect(() => {
    // Some deployments or scopes cannot establish the event stream. Keep the
    // visible page current there, and periodically reconcile missed live events.
    const timer = setInterval(refresh, connected ? CONNECTED_REFRESH_MS : DISCONNECTED_REFRESH_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [connected, refresh]);

  const ownRead = lastRead?.visit === visit ? lastRead : null;
  const offline = unanswered || ownRead?.result === 'failed';
  const partial = !offline && ownRead?.result === 'partial';
  const live = connected && !offline && !partial;

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('pamPamPage.heading')}
        headingTestId="pam-heading"
        badge={<MaturityBadge feature="pam" />}
        description={t('pamPamPage.description')}
        actions={
          <span
            className={`inline-flex max-w-full items-center gap-1.5 rounded-2xl border px-2.5 py-1 text-xs font-medium ${
              live
                ? 'border-success/30 bg-success/10 text-success-ink'
                : offline || partial ? 'border-warning/40 bg-warning/10 text-warning-ink' : 'border-border bg-muted text-muted-foreground'
            }`}
            data-testid="pam-live-indicator"
          >
            <span className="relative flex h-1.5 w-1.5 shrink-0" aria-hidden="true">
              {live && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-success opacity-60 motion-reduce:hidden" />
              )}
              <span
                className={`relative inline-flex h-1.5 w-1.5 rounded-full ${live ? 'bg-success' : offline || partial ? 'bg-warning' : 'bg-muted-foreground'}`}
              />
            </span>
            <span className="flex min-w-0 flex-wrap gap-x-1.5">
              <span>
                {live
                  ? t('pamPamPage.liveStatus.live')
                  : offline
                    ? t('pamPamPage.liveStatus.offline')
                    : partial
                      ? t('pamPamPage.liveStatus.partial')
                      : t('pamPamPage.liveStatus.polling', { seconds: DISCONNECTED_REFRESH_MS / 1000 })}
              </span>
              {!live && ownRead?.at && (
                <time dateTime={ownRead.at.toISOString()} className="font-normal">
                  {t('pamPamPage.liveStatus.lastRead', { time: formatDateTime(ownRead.at) })}
                </time>
              )}
            </span>
          </span>
        }
      />

      <OverflowTabs
        tabs={[
          { id: 'overview', label: t('pamPamPage.tabs.overview'), icon: <Activity className="h-4 w-4" aria-hidden="true" /> },
          { id: 'requests', label: t('pamPamPage.tabs.requests'), icon: <Inbox className="h-4 w-4" aria-hidden="true" /> },
          { id: 'rules', label: t('pamPamPage.tabs.rules'), icon: <ListChecks className="h-4 w-4" aria-hidden="true" /> },
          { id: 'signer-groups', label: t('pamPamPage.tabs.signerGroups'), icon: <ShieldCheck className="h-4 w-4" aria-hidden="true" /> },
          { id: 'audit', label: t('pamPamPage.tabs.audit'), icon: <ScrollText className="h-4 w-4" aria-hidden="true" /> },
        ]}
        activeTab={activeTab}
        onTabChange={(id) => switchTab(id as PamTab)}
        testIdPrefix={TAB_TEST_ID}
        mobileMode="scroll"
        ariaLabel={t('pamPamPage.heading')}
      />

      <div role="tabpanel" id={overflowPanelId(activeTab, TAB_TEST_ID)} aria-labelledby={overflowTabId(activeTab, TAB_TEST_ID)}>
        {/* A question about something of the former organization closes with a switch. */}
        <Fragment key={scope}>
          {openTab === null && <ListSkeleton columnCount={4} testId="pam-tab-loading" />}
          {openTab === 'overview' && <PamOverviewTab liveTick={liveTick} onRead={onRead} />}
          {activeTab === 'requests' && <PamRequestsTab liveTick={liveTick} onRead={onRead} />}
          {activeTab === 'rules' && (
            <UnsavedFormsContext.Provider value={register}>
              <PamRulesTab liveTick={liveTick} onRead={onRead} />
            </UnsavedFormsContext.Provider>
          )}
          {activeTab === 'signer-groups' && <PamSignerGroupsTab liveTick={liveTick} onRead={onRead} />}
          {activeTab === 'audit' && <PamAuditTab liveTick={liveTick} onRead={onRead} />}
        </Fragment>
      </div>
      {leaveViewDialog}
    </div>
  );
}
