import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import * as Sentry from '@sentry/astro';
import { DesktopViewer, type AuthenticatedConnectionParams, type ConnectionInput, type EndedReason } from '@breeze/remote-desktop-ui';
import '@/lib/i18n';
import { LATE_CLAIM_MS, createBrowserHost, type BrowserHost } from '@/lib/remoteDesktop/browserHost';
import { createLaunchDeps } from '@/lib/remoteDesktop/launchDeps';
import { createLaunchController, warnNotEnded } from '@/lib/remoteDesktop/launchTransaction';
import { runMediaPreflight } from '@/lib/remoteDesktop/mediaPreflight';
import { parseBrowserDesktopFragment } from '@/lib/remoteDesktopUrls';
import { recordDeliberateActivity } from '@/lib/sessionActivity';
import { useBrowserDesktopGate } from '@/stores/featuresStore';
import { EndedCard, endedBody, endedTitle, type Ended } from './EndedCard';
import { SessionErrorBoundary } from './SessionErrorBoundary';
import { BackToDevice, PRIMARY, SECONDARY, StateCard } from './StateCard';
import { UnsupportedBrowserCard, unsupportedTitle, type UnsupportedVariant } from './UnsupportedBrowserCard';

type View =
  | { kind: 'checking' }
  | { kind: 'disabled' }
  | { kind: 'unsupported'; variant: UnsupportedVariant }
  | { kind: 'ready'; engine: 'chromium' | 'other' }
  | { kind: 'connecting' }
  /** `connection` holds the viewer token, here in memory only. */
  | { kind: 'connected'; host: BrowserHost; connection: Extract<ConnectionInput, { kind: 'authorized' }>; problem: boolean }
  | ({ kind: 'ended' } & Ended);

/** One click on Connect: its host, and who has to end the session. */
interface Run {
  host: BrowserHost;
  /** `launching`: the launch ends it. `live`: the component does. `over`: it was ended. */
  phase: 'launching' | 'live' | 'over';
  overAt: number;
  /** The component holds the session, so its unmount ends it. */
  adopted: boolean;
  /** The component lost the session or could not set it up, and has not connected since. */
  failed: boolean;
  pageTitle: string;
}

/** What the server takes as a device id. It answers anything else like a device that is not online. */
const DEVICE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function viewOfEnd(event: EndedReason): View {
  if (event.kind !== 'media') return { kind: 'ended', reason: event.kind };
  return event.detail === 'stall' ? { kind: 'ended', reason: 'stall' } : { kind: 'unsupported', variant: event.detail };
}

export default function BrowserDesktopPage({ deviceId }: { deviceId: string }) {
  const { t } = useTranslation('remote');
  const { enabled, loaded } = useBrowserDesktopGate();
  const [current, setView] = useState<View>({ kind: 'checking' });
  const run = useRef<Run | null>(null);
  const [engine, setEngine] = useState<'chromium' | 'other'>('chromium');
  // One for the page: a launch waits for the create request of an abandoned
  // one. Overtaken by it, the new session would be the one the server ends.
  const [{ launch, endUnused }] = useState(() => {
    const deps = createLaunchDeps();
    return {
      launch: createLaunchController(deps),
      /**
       * Ends a session that no component took over. After a sign-out the server may refuse this, and
       * then ends the session itself later. One that the component has ends all the same: the page closes its connection.
       */
      endUnused: ({ sessionId, accessToken }: AuthenticatedConnectionParams) => {
        deps.endWithViewerToken(sessionId, accessToken).catch(warnNotEnded);
      },
    };
  });

  // No recording of a page that shows someone's screen.
  useEffect(() => { void Sentry.getReplay?.()?.stop(); }, []);
  // This page has no AdminSessionManager, and the other tabs would sign an operator out who works here.
  useEffect(recordDeliberateActivity, []);

  const allowed = loaded && enabled;
  useEffect(() => {
    if (!allowed) return;
    let left = false;
    void runMediaPreflight().then((result) => {
      if (left) return;
      if (result.ok) setEngine(result.engine);
      setView(result.ok ? { kind: 'ready', engine: result.engine } : { kind: 'unsupported', variant: result.reason });
    });
    return () => { left = true; };
  }, [allowed]);

  /** The one way to end a run. Drawing `next` unmounts the component, which ends its session, once. */
  const finish = useCallback((ending: Run, next: View) => {
    if (ending.phase === 'over') return;
    if (ending.phase === 'launching') launch.abort();
    ending.phase = 'over';
    ending.overAt = Date.now();
    document.title = ending.pageTitle;
    setView(next);
  }, [launch]);

  const setFailed = useCallback((of: Run, failed: boolean) => {
    of.failed = failed;
    setView((shown) => (shown.kind === 'connected' && shown.problem !== failed ? { ...shown, problem: failed } : shown));
  }, []);

  // Leaving within the site: the router swaps the document without `pagehide`.
  useEffect(() => {
    const leave = () => {
      const active = run.current;
      if (active) flushSync(() => finish(active, { kind: 'ended', reason: 'operator' }));
    };
    document.addEventListener('astro:before-swap', leave);
    return () => document.removeEventListener('astro:before-swap', leave);
  }, [finish]);

  useEffect(() => () => {
    const active = run.current;
    run.current = null;
    if (!active) return;
    // While live, the component's own unmount ends the session.
    if (active.phase === 'launching') launch.abort();
    active.phase = 'over';
    active.host.dispose();
  }, [launch]);

  const connect = async () => {
    // Set before the first await, so a second click finds it.
    if (run.current && run.current.phase !== 'over') return;
    run.current?.host.dispose();
    run.current = null;
    if (!DEVICE_ID.test(deviceId)) {
      setView({ kind: 'ended', reason: 'failed', failure: { kind: 'failed', step: 'create', reason: 'refused', code: 'NOT_FOUND' } });
      return;
    }

    const host = createBrowserHost({ deviceId });
    const started: Run = { host, phase: 'launching', overAt: 0, adopted: false, failed: false, pageTitle: document.title };
    run.current = started;

    // At once: a sign-out before the component is up would be lost otherwise.
    host.lifecycle!.subscribe((event) => {
      if (started.phase === 'over') {
        // The server ended this session for the new one before that tab could say so. A later claim is no reason.
        if (event.kind === 'replaced' && Date.now() - started.overAt <= LATE_CLAIM_MS) setView((shown) => (shown.kind === 'ended' && shown.reason === 'lost' ? viewOfEnd(event) : shown));
        return;
      }
      finish(started, viewOfEnd(event));
    });
    // While live, the component handles the closing itself.
    host.onWindowClosing(async () => {
      if (started.phase === 'launching') finish(started, { kind: 'ended', reason: 'operator' });
    });
    const { registerSession, unregisterSession } = host;
    host.registerSession = (sessionId) => {
      setFailed(started, false);
      registerSession(sessionId);
    };
    host.unregisterSession = (during) => {
      // Not by the operator and not by leaving: the component gave the session
      // up, and for a reconnect that ran out of time it reports no error.
      if (!during) setFailed(started, true);
      unregisterSession(during);
    };

    const { track } = host.sessionEnd;
    host.sessionEnd.track = (auth) => {
      if (auth) started.adopted = true;
      return track(auth);
    };

    setView({ kind: 'connecting' });
    const outcome = await launch.connect({ deviceId });

    if (started.phase === 'over') {
      // The launch was already through, so its abort did nothing.
      if (outcome.kind === 'connected') endUnused(outcome.auth);
      return;
    }
    if (outcome.kind === 'failed') {
      finish(started, { kind: 'ended', reason: 'failed', failure: outcome });
      return;
    }
    if (outcome.kind === 'aborted') return;

    const { auth, hostname, osType } = outcome;
    started.phase = 'live';
    // Synchronously, effects included: nothing can come between this page and
    // the component as the one that ends the session.
    flushSync(() => setView({
      kind: 'connected',
      host,
      problem: false,
      connection: { kind: 'authorized', auth, deviceId, hostname, osType, ...parseBrowserDesktopFragment(window.location.hash) },
    }));
    // It failed before it got that far. React throws no such error here; the boundary has shown the card.
    if (!started.adopted) endUnused(auth);
  };

  const finishCurrent = useCallback((next: View) => { if (run.current) finish(run.current, next); }, [finish]);
  const onEnded = useCallback((reason: EndedReason) => finishCurrent(viewOfEnd(reason)), [finishCurrent]);
  const onCrash = useCallback(() => finishCurrent({ kind: 'ended', reason: 'crashed' }), [finishCurrent]);
  // The component's own card closes with this too, after an error or an end by the server.
  const onDisconnect = useCallback(() => {
    finishCurrent({ kind: 'ended', reason: run.current?.failed ? 'lost' : 'operator' });
  }, [finishCurrent]);
  const onError = useCallback(() => { if (run.current) setFailed(run.current, true); }, [setFailed]);

  const view: View = !loaded ? { kind: 'checking' } : enabled ? current : { kind: 'disabled' };

  const sessionTitle = (hostname?: string) =>
    hostname ? t('browserDesktop.connected.title', { name: hostname }) : t('browserDesktop.connected.titleUnnamed');

  const announcement = (): string => {
    switch (view.kind) {
      case 'checking': return t('browserDesktop.checking.title');
      case 'disabled': return t('browserDesktop.disabled.title');
      case 'unsupported': return unsupportedTitle(t, view.variant);
      case 'ready': return t('browserDesktop.ready.title');
      case 'connecting': return t('browserDesktop.connecting.title');
      case 'connected': return view.problem ? t('browserDesktop.connected.problem') : sessionTitle(view.connection.hostname);
      case 'ended': return `${endedTitle(t, view)}. ${endedBody(t, view)}`;
    }
  };

  const content = () => {
    switch (view.kind) {
      case 'checking':
        return (
          <StateCard key="checking" testId="browser-desktop-checking" title={t('browserDesktop.checking.title')}>
            <p>{t('browserDesktop.checking.body')}</p>
          </StateCard>
        );
      case 'disabled':
        return (
          <StateCard
            key="disabled"
            testId="browser-desktop-disabled"
            title={t('browserDesktop.disabled.title')}
            actions={<BackToDevice deviceId={deviceId} main />}
          >
            <p>{t('browserDesktop.disabled.body')}</p>
          </StateCard>
        );
      case 'unsupported':
        return <UnsupportedBrowserCard key={view.variant} deviceId={deviceId} variant={view.variant} pluginMayBeLoading={engine === 'other'} />;
      case 'ready':
        return (
          <StateCard
            key="ready"
            testId="browser-desktop-ready"
            title={t('browserDesktop.ready.title')}
            actions={(
              <>
                <button type="button" onClick={() => { void connect(); }} data-testid="browser-desktop-connect" data-main-action className={PRIMARY}>
                  {t('browserDesktop.actions.connect')}
                </button>
                <BackToDevice deviceId={deviceId} />
              </>
            )}
          >
            <p>{t('browserDesktop.ready.body')}</p>
            {view.engine === 'other' && (
              <p data-testid="browser-desktop-unofficial-notice" className="text-warning-ink">{t('browserDesktop.ready.unofficial')}</p>
            )}
          </StateCard>
        );
      case 'connecting':
        return (
          <StateCard
            key="connecting"
            testId="browser-desktop-connecting"
            title={t('browserDesktop.connecting.title')}
            settle
            actions={(
              <button type="button" onClick={onDisconnect} data-testid="browser-desktop-cancel" data-main-action className={SECONDARY}>
                {t('common:actions.cancel')}
              </button>
            )}
          >
            <p>{t('browserDesktop.connecting.body')}</p>
          </StateCard>
        );
      case 'connected':
        return (
          <main key="connected" data-testid="browser-desktop-connected" className="sentry-block remote-desktop-viewer flex h-dvh flex-col">
            <div className="flex items-center justify-between gap-4 bg-gray-950 px-3 py-1 text-gray-200">
              <h1 ref={focusOnce} tabIndex={-1} className="truncate text-sm font-medium outline-hidden">
                {sessionTitle(view.connection.hostname)}
              </h1>
              <button
                type="button"
                onClick={() => finishCurrent({ kind: 'ended', reason: 'operator' })}
                data-testid="browser-desktop-end"
                className="shrink-0 rounded-md px-2 py-1 text-xs font-medium hover:bg-gray-800"
              >
                {t('browserDesktop.actions.endSession')}
              </button>
            </div>
            {/* The component is as high as the screen by itself. */}
            <div className="min-h-0 flex-1 [&>div]:h-full">
              <SessionErrorBoundary onCrash={onCrash}>
                <DesktopViewer connection={view.connection} host={view.host} onDisconnect={onDisconnect} onError={onError} onEnded={onEnded} />
              </SessionErrorBoundary>
            </div>
          </main>
        );
      case 'ended':
        return <EndedCard key={`ended-${view.reason}`} deviceId={deviceId} ended={view} onConnect={() => { void connect(); }} />;
    }
  };

  return (
    <>
      <p role="status" className="sr-only">{announcement()}</p>
      {content()}
    </>
  );
}

/** A ref with a fixed identity, so it runs once, when the heading appears. */
function focusOnce(heading: HTMLElement | null): void {
  heading?.focus();
}
