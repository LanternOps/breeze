import { useEffect, useState, useCallback } from 'react';
import { Monitor, AlertTriangle } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import UpdateIndicator from './components/UpdateIndicator';
import { QuitConfirm } from './components/QuitConfirm';
import { DesktopViewer, type ConnectionParams } from '@breeze/remote-desktop-ui';
import { createTauriHost } from './host/tauriHost';
import { parseDeepLink } from './lib/deepLink';
import { createDeepLinkGate, deepLinkKey } from './lib/deepLinkGate';

/**
 * Main window: hidden, serves as process anchor (Tauri requires at least one window).
 * Session windows: connect via deep link, show DesktopViewer.
 */
export default function App() {
  const [windowLabel, setWindowLabel] = useState<string>('main');
  const [params, setParams] = useState<ConnectionParams | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Why URL-scheme registration failed, if it did — surfaced on the idle card.
  const [schemeError, setSchemeError] = useState<string | null>(null);
  // Which deep link is current, so re-deliveries of it never restart the
  // connect flow (#8947). Released on error/disconnect.
  const [deepLinkGate] = useState(createDeepLinkGate);
  // One host for the life of the window; a new one would restart the session.
  const [host] = useState(() => createTauriHost());

  // Detect window role on mount
  useEffect(() => {
    try {
      const win = getCurrentWebviewWindow();
      setWindowLabel(win.label);
    } catch {
      // fallback: main
    }
  }, []);

  // Only the anchor window reports registration; session windows never show it.
  useEffect(() => {
    if (windowLabel !== 'main') return;
    invoke<string | null>('get_scheme_registration_error')
      .then((err) => setSchemeError(err ?? null))
      .catch(() => {
        // Command unavailable (older shell) — say nothing rather than invent a
        // failure. Registration may well have succeeded.
      });
  }, [windowLabel]);

  // ── Session window: deep link polling + events ─────────────────────
  const applyDeepLink = useCallback((url: string) => {
    const parsed = parseDeepLink(url);
    if (!parsed) return;

    if (!deepLinkGate.admit(deepLinkKey(parsed))) return;

    invoke('clear_pending_deep_link').catch(() => {});
    setParams(parsed);
    setError(null);
  }, [deepLinkGate]);

  useEffect(() => {
    if (windowLabel === 'main') return;

    // Path 1: Poll Rust for pending deep link
    let pollCount = 0;
    const maxPolls = 17;
    const pollTimer = setInterval(() => {
      pollCount++;
      invoke<string | null>('get_pending_deep_link').then((url) => {
        if (url) {
          clearInterval(pollTimer);
          applyDeepLink(url);
        } else if (pollCount >= maxPolls) {
          clearInterval(pollTimer);
        }
      }).catch(() => {
        if (pollCount >= maxPolls) clearInterval(pollTimer);
      });
    }, 300);

    // Path 2: Listen for events scoped to THIS window only.
    // Global listen() receives events from all windows — emit_to("session-2")
    // would also trigger session-1's listener, causing cross-window bleed.
    const unlisten = getCurrentWebviewWindow().listen<string>('deep-link-received', (event) => {
      applyDeepLink(event.payload);
    });

    return () => {
      clearInterval(pollTimer);
      unlisten.then((fn) => fn());
    };
  }, [windowLabel, applyDeepLink]);

  const handleDisconnect = useCallback(() => {
    deepLinkGate.release();
    getCurrentWebviewWindow().close().catch(() => {
      // If Tauri close fails, clear state to unmount the viewer
      setParams(null);
    });
  }, [deepLinkGate]);

  const handleError = useCallback((msg: string) => {
    deepLinkGate.release();
    setError(msg);
  }, [deepLinkGate]);

  // ── Main window: idle card ──────────────────────────────────────────
  // Normally hidden (it is just the process anchor), but Rust shows it when the
  // viewer is launched by hand with no deep link. On Linux that is the required
  // first run — the AppImage has to be executed once to register itself as the
  // `breeze://` handler — so this window is the only confirmation the user gets
  // that the viewer launched at all.
  //
  // It reports what registration actually did rather than assuming success: a
  // card claiming "ready" while `breeze://` stays unclaimed would send the user
  // straight back into the download loop, now with the UI vouching for it.
  if (windowLabel === 'main') {
    if (schemeError) {
      return (
        <>
          <UpdateIndicator />
          {/* The window is small and cannot be resized: a long reason scrolls. */}
          <div className="h-screen overflow-y-auto bg-gray-900">
            <div className="flex min-h-full flex-col items-center justify-center gap-3 px-8 py-4 text-center">
              <AlertTriangle className="h-8 w-8 shrink-0 text-amber-400" aria-hidden="true" />
              <h1 className="text-base font-semibold text-white">Breeze links aren't registered</h1>
              <p className="text-sm leading-relaxed text-gray-400">
                Remote sessions won't open automatically on this machine.
              </p>
              <p className="text-sm leading-relaxed text-gray-200">
                Close this window and open Breeze Viewer again. If this message comes back, download the viewer
                from the Breeze console, install it again and open it once, then press Connect Desktop again. If
                it still comes back, send the text below to your administrator.
              </p>
              <p className="max-w-full select-text break-words text-xs text-gray-400">{schemeError}</p>
            </div>
          </div>
        </>
      );
    }
    return (
      <>
        <UpdateIndicator />
        <div className="flex h-screen flex-col items-center justify-center gap-3 bg-gray-900 px-8 text-center">
          <Monitor className="h-8 w-8 text-accent-soft" />
          <h1 className="text-base font-semibold text-white">Breeze Viewer is ready</h1>
          <p className="text-sm leading-relaxed text-gray-400">
            Remote sessions open automatically when you choose{' '}
            <span className="font-medium text-gray-200">Connect Desktop</span> in the Breeze console.
          </p>
          <p className="text-xs text-gray-500">
            You can close this window — Breeze reopens the viewer when a session starts.
          </p>
        </div>
      </>
    );
  }

  // ── Session window: viewer ─────────────────────────────────────────
  // UpdateIndicator overlays every session-window state so an in-progress
  // auto-update is visible whether connected or still connecting (the
  // updater fires ~3s after launch, often during connection setup).
  if (params) {
    return (
      <>
        <UpdateIndicator />
        <QuitConfirm />
        <DesktopViewer
          connection={{ kind: 'deepLink', params }}
          host={host}
          onDisconnect={handleDisconnect}
          onError={handleError}
        />
      </>
    );
  }

  // Waiting for deep link
  return (
    <>
      <UpdateIndicator />
      <QuitConfirm />
      <div className="flex items-center justify-center h-screen bg-gray-900">
        <div className="text-center">
          <div className="w-6 h-6 border-2 border-accent-soft border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-gray-400 text-sm">Connecting…</p>
          {error && (
            <p className="text-danger text-sm mt-2">{error}</p>
          )}
        </div>
      </div>
    </>
  );
}
