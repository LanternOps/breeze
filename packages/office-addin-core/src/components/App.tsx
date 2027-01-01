/**
 * Auth phase machine (spec §3 + §11):
 *   loading → silent sign-in → pane
 *                            ↘ blocked (not_provisioned / disabled / no-access / inactive / retryable)
 *                            ↘ signin (silent failed; button triggers SSO→MSAL-popup chain)
 * A stored unexpired session short-circuits straight to the pane.
 *
 * There are two independent parts of state: `session`, whose pane is shown, and
 * `gate`, the screen in front of it. When a session ends in an open pane and the
 * silent sign-in is refused, the gate closes OVER the pane, which stays mounted with
 * its chat and typed text. The pane is keyed by its owner, so when another
 * person signs in there it starts empty. Without a connection no gate closes:
 * a line at the foot of the pane says so until the session is renewed.
 *
 * Host-NEUTRAL: App owns only auth + phase routing. It forwards the injected
 * `host` (object-model seam) and `clientHost` (wire discriminant) straight to
 * ChatPane once a session exists, and never touches a concrete host itself.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  AuthBlockedError,
  getStoredSession,
  isSignedOut,
  onSessionEvent,
  reExchange,
  sessionOwner,
  signIn,
  signOut,
  type AuthBlockKind,
  type PersonaSession,
  type TechPersonaSession,
} from '../auth/session';
import { entraErrorForLog, entraFailureMessage, prepareEntraPopup } from '../auth/entraToken';
import { BlockedScreen } from './BlockedScreen';
import { SignInScreen } from './SignInScreen';
import { ChatPane } from './ChatPane';
import { AccountRow, PaneAccountContext, type PaneAccount } from './BrandingFooter';
import { ErrorBoundary } from './ErrorBoundary';
import type { ClientHost } from '../api/types';
import type { HostAdapter } from '../host/types';

type Gate =
  | { name: 'loading' }
  | { name: 'signin'; busy?: boolean; failure?: string | null }
  | { name: 'blocked'; kind: AuthBlockKind; busy?: boolean; failure?: string | null; still?: boolean };

export interface AppProps {
  host: HostAdapter;
  clientHost: ClientHost;
  /** Which exchange endpoint signIn hits. Defaults to '/client-ai/auth/exchange' (Word/Excel/PowerPoint unchanged). */
  exchangePath?: string;
  /** Renders a 'tech'-persona session instead of ChatPane. Omitted for Word/Excel/PowerPoint, which never see persona 'tech'. */
  techPane?: ComponentType<{ session: TechPersonaSession }>;
  /**
   * Outlook-only technician bind/re-link affordance (Task 25) — a "Technician
   * sign-in" control that opens BindFlow, supplied by Outlook's main.tsx so App
   * stays host-neutral. Rendered on the sign-in screen and on every blocked
   * screen: a technician can arrive at any of them, for example where a
   * customer's assistant is switched off. Omitted entirely for
   * Word/Excel/PowerPoint.
   */
  signInExtra?: ReactNode;
}

/** Runs `focus` now, or when the pane gets the focus: in Office on the web it
 *  would otherwise take the typing out of the document. Returns the undo. */
function whenPaneHasFocus(focus: () => void): () => void {
  if (document.hasFocus()) {
    focus();
    return () => {};
  }
  window.addEventListener('focus', focus, { once: true });
  return () => window.removeEventListener('focus', focus);
}

export function App({ host, clientHost, exchangePath, techPane, signInExtra }: AppProps) {
  const [session, setSession] = useState<PersonaSession | null>(null);
  const [gate, setGate] = useState<Gate | null>({ name: 'loading' });
  const [reconnecting, setReconnecting] = useState(false);
  /** Where the person was when the gate closed over the pane. */
  const focusBefore = useRef<Element | null>(null);
  /** Whether the next screen takes the focus: not the first one of a pane that just opened. */
  const focusGate = useRef(false);
  const gateElement = useRef<HTMLDivElement>(null);
  const trying = useRef(false);

  // Item-changed rebinding (the mail-model behavior) needs NO App-level effect:
  // ChatController reads the context + workbook/document/message name FRESH at
  // send time (ensureSession → captureName, send → capture), so the next turn
  // always binds the CURRENT mailbox item — even in a pinned Outlook pane that
  // survives item switches. The live context chip is refreshed independently by
  // the Composer's useSelectionAddress subscription. (A prior App effect re-read
  // captureName() and discarded the result — inert; removed to avoid a redundant
  // second subscriber on the shared seam.)

  const open = useCallback(
    (next: PersonaSession) => {
      // Defensive: a tech session must never fall into the client chat, even if
      // a host that never sets `techPane` (Word/Excel/PowerPoint) gets one back.
      const supported = next.persona === 'client' || techPane !== undefined;
      setSession(supported ? next : null);
      setGate(supported ? null : { name: 'blocked', kind: 'unsupported_persona' });
    },
    [techPane],
  );

  useEffect(
    () =>
      onSessionEvent((event) => {
        setReconnecting(event.type === 'reconnecting');
        if (event.type === 'reconnecting') return;
        if (event.type === 'signed_in') {
          open(event.session);
          return;
        }
        focusBefore.current = document.activeElement;
        focusGate.current = true;
        setGate(event.kind ? { name: 'blocked', kind: event.kind } : { name: 'signin' });
      }),
    [open],
  );

  useEffect(() => {
    const restored = getStoredSession();
    if (restored) {
      open(restored);
      return;
    }
    if (isSignedOut()) {
      setGate({ name: 'signin' });
      return;
    }
    let cancelled = false;
    // Silent path only — popups are blocked outside user gestures.
    signIn({ interactive: false, exchangePath })
      .then((next) => {
        if (!cancelled) open(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof AuthBlockedError) setGate({ name: 'blocked', kind: err.kind });
        else setGate({ name: 'signin' });
      });
    return () => {
      cancelled = true;
    };
  }, [exchangePath, open]);

  // A pane can stay open for days. When its session runs out, renew it then and
  // not at the next question: a question typed before the sign-in screen came
  // stays in its field. A computer that slept wakes up with a late timer, so
  // also look when the pane comes back into view or the network is there again.
  useEffect(() => {
    if (!session || gate) return;
    let timer: ReturnType<typeof setTimeout>;
    const renewIfOver = (): void => {
      clearTimeout(timer);
      const live = getStoredSession();
      // Timers can be a little early, and clocks are set back.
      if (live) timer = setTimeout(renewIfOver, Math.max(1000, live.expiresAt - Date.now()));
      else void reExchange({}, { early: true }).catch(() => {}); // the outcome arrives as an event
    };
    renewIfOver();
    window.addEventListener('focus', renewIfOver);
    window.addEventListener('online', renewIfOver);
    document.addEventListener('visibilitychange', renewIfOver);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', renewIfOver);
      window.removeEventListener('online', renewIfOver);
      document.removeEventListener('visibilitychange', renewIfOver);
    };
  }, [session, gate]);

  const gateName = gate && (gate.name === 'blocked' ? gate.kind : gate.name);
  useEffect(() => {
    if (gateName) {
      if (gateName !== 'loading') {
        prepareEntraPopup();
        // A screen that replaces another one takes the button with the focus away.
        const take = focusGate.current;
        focusGate.current = true;
        if (take) return whenPaneHasFocus(() => gateElement.current?.focus());
      }
      return;
    }
    focusGate.current = false;
    const before = focusBefore.current;
    focusBefore.current = null;
    return whenPaneHasFocus(() => {
      if (before instanceof HTMLElement && before.isConnected) before.focus();
    });
  }, [gateName]);

  const interactiveSignIn = useCallback(
    (chooseAccount: boolean) => {
      if (trying.current) return;
      trying.current = true;
      setGate((g) => (g && g.name !== 'loading' ? { ...g, busy: true, failure: null, still: false } : g));
      signIn({ interactive: true, exchangePath, ...(chooseAccount ? { chooseAccount } : {}) })
        .then(open)
        .catch((err: unknown) => {
          // `g` is null when somebody signed in another way meanwhile: then
          // this late answer is about nothing any more.
          if (err instanceof AuthBlockedError) {
            const { kind } = err;
            setGate(
              (g) =>
                g && {
                  name: 'blocked',
                  kind,
                  still: !chooseAccount && g.name === 'blocked' && g.kind === kind,
                },
            );
            return;
          }
          console.error('[breeze] sign-in failed', entraErrorForLog(err));
          const failure = entraFailureMessage(err) ?? "Sign-in didn't complete. Try again.";
          setGate((g) => g && (g.name === 'blocked' ? { ...g, busy: false, failure } : { name: 'signin', failure }));
        })
        .finally(() => {
          trying.current = false;
        });
    },
    [exchangePath, open],
  );

  const handleSignOut = useCallback(() => {
    signOut();
    focusGate.current = true;
    setReconnecting(false);
    setSession(null);
    setGate({ name: 'signin' });
  }, []);

  const account = useMemo<PaneAccount | null>(
    () =>
      session && {
        user: session.user,
        onSignOut: handleSignOut,
        reconnecting,
      },
    [session, handleSignOut, reconnecting],
  );

  const over = session !== null;

  // ErrorBoundary wraps every phase so an uncaught render error (a host adapter
  // throwing, a malformed payload) surfaces a readable message instead of
  // silently blanking the Office task pane.
  return (
    <ErrorBoundary>
      {session && (
        <div key={sessionOwner(session)} inert={gate !== null}>
          <PaneAccountContext.Provider value={account}>{renderPane(session)}</PaneAccountContext.Provider>
        </div>
      )}
      {gate && (
        <div
          ref={gateElement}
          tabIndex={-1}
          {...(over
            ? {
                role: 'dialog',
                'aria-modal': true,
                'aria-label': gate.name === 'blocked' ? 'No access to Breeze' : 'Sign in to Breeze',
                className: 'fixed inset-0 z-50 overflow-y-auto bg-white outline-hidden',
              }
            : { className: 'outline-hidden' })}
        >
          {renderGate(gate)}
        </div>
      )}
    </ErrorBoundary>
  );

  function renderGate(shown: Gate) {
    switch (shown.name) {
      case 'loading':
        return (
          <div className="flex h-screen items-center justify-center text-sm text-gray-400">
            Connecting to Breeze…
          </div>
        );
      case 'signin':
        return (
          <SignInScreen
            documentNoun={host.documentNoun ?? 'document'}
            expired={over}
            busy={shown.busy}
            failure={shown.failure}
            onSignIn={() => interactiveSignIn(false)}
            onUseAnotherAccount={() => interactiveSignIn(true)}
            extra={signInExtra}
          />
        );
      case 'blocked':
        return (
          <BlockedScreen
            kind={shown.kind}
            busy={shown.busy}
            still={shown.still}
            failure={shown.failure}
            onRetry={() => interactiveSignIn(false)}
            onUseAnotherAccount={() => interactiveSignIn(true)}
            extra={signInExtra}
          />
        );
    }
  }

  function renderPane(shown: PersonaSession) {
    if (shown.persona === 'client') return <ChatPane session={shown} host={host} clientHost={clientHost} />;
    const TechPane = techPane;
    if (!TechPane) return null; // never reached: open() keeps such a session out
    return (
      // The technician's pane is as high as the window; here it shares that with the account row.
      <div className="flex h-screen flex-col">
        <div className="min-h-0 flex-1 [&>*]:h-full!">
          <TechPane session={shown} />
        </div>
        <div className="border-t border-gray-100">
          <AccountRow />
        </div>
      </div>
    );
  }
}
