import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, RefreshCw, X } from 'lucide-react';
import VncViewer, { type VncDisconnectInfo } from './VncViewer';
import { entityHref } from '../shared/EntityLink';
import { fetchWithAuth } from '@/stores/auth';
import { fetchFromAgentOwner, parseSlotUrl } from '@/lib/agentOwnerFetch';
import { AGENT_MOVED_CLOSE_CODE, runRestartSchedule, statusError, type RestartRun } from '@/lib/agentMoved';
import { extractApiError } from '@/lib/apiError';
import { ErrorState, StateRegion, readBody, useRead } from '@/components/shared/states';
import { buildRemoteVncPageUrl } from '@/lib/remoteTunnelUrls';
import { RemoteDeviceHeader } from './RemoteDeviceLine';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';

interface Props {
  tunnelId: string;
}

/** A session that is over while the page stays: the device refused the sign-in, or the connection was lost. */
type EndedSession = { kind: 'password' | 'refused' | 'lost'; reason?: string };

function buildTunnelWsUrl(tunnelId: string, ticket: string, slotUrl?: unknown): string {
  const apiUrl = import.meta.env.PUBLIC_API_URL || window.location.origin;
  const wsProtocol = apiUrl.startsWith('https') ? 'wss' : 'ws';
  const wsHost = apiUrl.replace(/^https?:\/\//, '');
  return `${wsProtocol}://${wsHost}${parseSlotUrl(slotUrl)}/api/v1/tunnel-ws/${tunnelId}/ws?ticket=${encodeURIComponent(ticket)}`;
}

export default function VncViewerPage({ tunnelId }: Props) {
  const { t } = useTranslation('remote');
  const [wsUrl, setWsUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A rejected handshake is recoverable, unlike a hard ticket-mint failure:
  // the tunnel is still there, only the one-time ticket has been spent.
  const [rejected, setRejected] = useState(false);
  const [ended, setEnded] = useState<EndedSession | null>(null);
  const [reopening, setReopening] = useState(false);
  // Connection-attempt generation. The tunnel ws-ticket is single use and is
  // consumed by the handshake, so an attempt the server refused is dead — an
  // abandoned noVNC session reporting later must not disturb the live attempt.
  const [attempt, setAttempt] = useState(0);
  const attemptRef = useRef(0);
  // The device's agent moved and the API ended this tunnel: a new one is being
  // opened by itself. `moveRunRef` is the schedule, `moveTokenRef` tells an
  // attempt in flight that it was cancelled.
  const [moved, setMoved] = useState(false);
  const moveRunRef = useRef<RestartRun | null>(null);
  const moveTokenRef = useRef<{ cancelled: boolean } | null>(null);
  const moveDeviceIdRef = useRef<string | null>(null);

  // Which device this is: the way back, and the header. The session does not
  // wait for it; a device that is not known leaves the way back at /remote.
  const tunnel = useRead(`/tunnels/${tunnelId}`, async (path, signal) =>
    readBody<{ deviceId?: unknown }>(await fetchWithAuth(path, { signal })),
  );
  const deviceId = typeof tunnel.data?.deviceId === 'string' ? tunnel.data.deviceId : null;
  if (deviceId) moveDeviceIdRef.current = deviceId;
  const backHref = deviceId ? entityHref('device', deviceId) : '/remote';
  // Read when it is needed, never a dependency of a callback: the viewer opens
  // its connection anew when `onDisconnect` changes, and a ticket works once.
  const backHrefRef = useRef(backHref);
  backHrefRef.current = backHref;

  // `t` must NOT be an effect dependency. react-i18next hands back a NEW `t`
  // identity on `languageChanged`, and `scheduleStoredLocaleAfterHydration()`
  // fires `changeLanguage` after mount on EVERY page load for any user with a
  // saved non-English locale. With `t` in the deps below, that re-ran the mint
  // and installed a fresh wsUrl underneath a live session — the `attemptRef`
  // guard does not catch it, because `attempt` is unchanged (#3632).
  //
  // The messages still need the current translator, so keep it in a ref: read
  // at call time, never a dependency.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    attemptRef.current = attempt;
    let cancelled = false;

    const mintTicket = async () => {
      try {
        const res = await fetchWithAuth(`/tunnels/${tunnelId}/ws-ticket`, { method: 'POST' });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || tRef.current('vncViewerPage.errors.obtainTicket'));
        }
        const body = await res.json();
        const ticket = typeof body.ticket === 'string' ? body.ticket : body.ticket?.ticket;
        const slotUrl = typeof body.ticket === 'string' ? body.slotUrl : body.ticket?.slotUrl;
        if (!ticket) {
          throw new Error(tRef.current('vncViewerPage.errors.invalidTicket'));
        }
        if (!cancelled && attemptRef.current === attempt) {
          setWsUrl(buildTunnelWsUrl(tunnelId, ticket, slotUrl));
        }
      } catch (err) {
        if (!cancelled && attemptRef.current === attempt) {
          setError(err instanceof Error ? err.message : tRef.current('vncViewerPage.errors.connect'));
        }
      }
    };

    mintTicket();
    return () => {
      cancelled = true;
    };
  }, [tunnelId, attempt]);

  // The tunnel is released exactly once. noVNC's own `disconnect` event fires
  // in addition to the operator's Disconnect click, so both land here.
  const releasedRef = useRef<Promise<unknown> | null>(null);
  const leftRef = useRef(false);
  const release = useCallback((): Promise<unknown> => {
    releasedRef.current ??= fetchWithAuth(`/tunnels/${tunnelId}`, { method: 'DELETE' }).catch((err) => {
      console.error(`[VncViewerPage] Failed to close tunnel ${tunnelId}:`, err);
    });
    return releasedRef.current;
  }, [tunnelId]);

  const cancelMove = useCallback(() => {
    moveRunRef.current?.cancel();
    moveRunRef.current = null;
    if (moveTokenRef.current) moveTokenRef.current.cancelled = true;
  }, []);

  // Leaving the page (or Disconnect) ends a move in progress. An attempt whose
  // create is still in flight closes the tunnel it created when it answers.
  useEffect(() => cancelMove, [cancelMove]);

  const handleDisconnect = useCallback(() => {
    cancelMove();
    if (leftRef.current) return;
    leftRef.current = true;
    void release();
    window.location.href = backHrefRef.current;
  }, [release, cancelMove]);

  // Opens a NEW tunnel for the same device and goes to its page. Throws with the
  // server's reason; does nothing more once `token` was cancelled.
  const openNewTunnel = useCallback(async (token: { cancelled: boolean }) => {
    if (!moveDeviceIdRef.current) {
      const res = await fetchWithAuth(`/tunnels/${tunnelId}`);
      if (!res.ok) throw statusError(tRef.current('vncViewerPage.errors.connect'), res.status);
      const body = await res.json().catch(() => ({}));
      if (typeof body.deviceId !== 'string') throw statusError(tRef.current('vncViewerPage.errors.connect'));
      moveDeviceIdRef.current = body.deviceId;
    }
    // Cancelled while the lookup was in flight: send no create.
    if (token.cancelled) return;
    const res = await fetchFromAgentOwner('/tunnels', {
      method: 'POST',
      body: JSON.stringify({ deviceId: moveDeviceIdRef.current, type: 'vnc' }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw statusError(extractApiError(body, tRef.current('vncViewerPage.errors.connect')), res.status);
    }
    const created = await res.json();
    if (token.cancelled) {
      // Cancelled while the create was in flight: close what it made.
      if (typeof created?.id === 'string') {
        fetchWithAuth(`/tunnels/${created.id}`, { method: 'DELETE' }).catch((err) => {
          console.error(`[VncViewerPage] Failed to close tunnel ${created.id}:`, err);
        });
      }
      return;
    }
    if (typeof created?.id !== 'string') throw statusError(tRef.current('vncViewerPage.errors.connect'));
    window.location.replace(buildRemoteVncPageUrl(created.id));
  }, [tunnelId]);

  // The device's agent moved: open a NEW tunnel for the same device on the
  // schedule of agentMoved.ts and go to its page. The old tunnel is already
  // ended by the API, so nothing is deleted here.
  const startMove = useCallback(() => {
    // After the user's Disconnect a late move event must not start anything.
    if (moveRunRef.current || releasedRef.current) return;
    setWsUrl(null);
    setRejected(false);
    setMoved(true);
    const token = { cancelled: false };
    moveTokenRef.current = token;
    moveRunRef.current = runRestartSchedule({
      attempt: () => openNewTunnel(token),
      onGiveUp: (err) => {
        moveRunRef.current = null;
        setMoved(false);
        setError(err instanceof Error ? err.message : tRef.current('vncViewerPage.errors.connect'));
      },
    });
  }, [openNewTunnel]);

  // The user asks for a new session after one that ended. The old tunnel is let
  // go first, so that the two do not count together.
  const reopen = useCallback(async () => {
    const token = { cancelled: false };
    moveTokenRef.current = token;
    setReopening(true);
    try {
      await release();
      if (token.cancelled) return;
      await openNewTunnel(token);
    } catch (err) {
      if (token.cancelled) return;
      setReopening(false);
      const reason = err instanceof Error ? err.message : tRef.current('vncViewerPage.errors.connect');
      setEnded((current) => current && { ...current, reason });
    }
  }, [openNewTunnel, release]);

  /**
   * The viewer's session went away.
   *
   * `opened === false` with an unclean close is a handshake the server refused
   * before the `101` (expired/consumed ticket, revoked access, another
   * connection already owning the tunnel, rate limit). Only the one-time
   * ticket is spent — the tunnel is still good — so discard the URL, keep the
   * tunnel, and offer an explicit retry that mints a fresh ticket. Deleting
   * the tunnel here would destroy the thing the retry needs.
   *
   * An operator-driven teardown releases the tunnel and leaves. A session that
   * ended on its own, or a sign-in the device refused, releases it too (holding
   * it open would leave a live network path into the device until the
   * server-side reaper closes it), but the page stays and says what happened.
   */
  const handleSessionDropped = useCallback(
    (forAttempt: number, info: VncDisconnectInfo) => {
      if (attemptRef.current !== forAttempt) return;
      if (info.closeCode === AGENT_MOVED_CLOSE_CODE) {
        startMove();
        return;
      }
      if (info.byUser) {
        handleDisconnect();
        return;
      }
      setWsUrl(null);
      if (info.refused) {
        setEnded({ kind: info.refused.status === 1 ? 'password' : 'refused', reason: info.refused.reason });
      } else if (info.opened) {
        setEnded({ kind: 'lost' });
      } else {
        setRejected(true);
        return;
      }
      void release();
    },
    [handleDisconnect, release, startMove],
  );

  const retry = useCallback(() => {
    setRejected(false);
    setError(null);
    setWsUrl(null);
    setAttempt((n) => n + 1);
  }, []);

  // Bound to this attempt so an abandoned viewer's late disconnect is inert.
  const onViewerDisconnect = useCallback(
    (info: VncDisconnectInfo) => handleSessionDropped(attempt, info),
    [handleSessionDropped, attempt],
  );

  return (
    <div className="flex h-full flex-col bg-black">
      {/* Always dark, so the shared parts in it take their dark colours. */}
      <div className="dark flex items-center justify-between gap-4 border-b border-gray-800 bg-gray-950 px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <a
            href={backHref}
            className="flex items-center gap-1.5 text-sm text-gray-400 hover:text-white transition"
          >
            <ArrowLeft className="h-4 w-4" />
            {t('common:actions.back')}
          </a>
          <span className="text-sm text-gray-500">|</span>
          <span className="text-sm font-medium text-gray-200">
            {t('vncViewerPage.sessionTitle')}
          </span>
          <span className="text-xs text-gray-500">{tunnelId.slice(0, 8)}</span>
          <RemoteDeviceHeader deviceId={deviceId} />
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleDisconnect}
            className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-gray-400 hover:bg-gray-800 hover:text-white transition"
          >
            <X className="h-4 w-4" />
            {t('vncViewerPage.disconnect')}
          </button>
        </div>
      </div>
      <div className="flex-1 min-h-0">
        {error ? (
          <div className="flex h-full items-center justify-center text-sm text-red-300">
            {error}
          </div>
        ) : moved ? (
          <div className="flex h-full items-center justify-center text-sm text-gray-400">
            {t('vncViewerPage.agentMoved')}
          </div>
        ) : ended ? (
          <div className="flex h-full items-center justify-center bg-background p-8">
            <div className="w-full max-w-lg">
              <StateRegion label={t('vncViewerPage.sessionTitle')}>
                <ErrorState
                  testId="vnc-session-ended"
                  title={
                    ended.kind === 'password'
                      ? t('vncViewerPage.ended.password')
                      : ended.kind === 'refused'
                        ? t('vncViewerPage.ended.refused')
                        : t('vncViewerPage.ended.lost')
                  }
                  message={ended.reason}
                  hint={
                    ended.kind === 'password' ? t('vncViewerPage.ended.passwordHint') : t('vncViewerPage.ended.hint')
                  }
                  busy={reopening}
                  onRetry={() => void reopen()}
                />
              </StateRegion>
            </div>
          </div>
        ) : rejected ? (
          <div className="flex h-full flex-col items-center justify-center gap-4">
            <p className="text-sm text-red-300">{t('vncViewerPage.errors.connect')}</p>
            <button
              type="button"
              onClick={retry}
              className="flex items-center gap-1.5 rounded-md bg-gray-800 px-3 py-1.5 text-sm text-gray-200 hover:bg-gray-700 transition"
            >
              <RefreshCw className="h-4 w-4" />
              {t('common:actions.retry')}
            </button>
          </div>
        ) : wsUrl ? (
          <VncViewer
            key={attempt}
            wsUrl={wsUrl}
            tunnelId={tunnelId}
            onDisconnect={onViewerDisconnect}
            className="h-full"
          />
        ) : (
          <div className="flex h-full items-center justify-center text-sm text-gray-400">
            {t('vncViewerPage.connecting')}
          </div>
        )}
      </div>
    </div>
  );
}
