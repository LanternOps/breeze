/**
 * Outlook's `App` `signInExtra` node (Task 25) — a low-key "Technician
 * sign-in" control that opens BindFlow. Rendered by core App on:
 *   - the sign-in screen and every blocked screen (a technician can arrive at
 *     any of them: never linked, needs to re-link, or the customer's assistant
 *     is switched off),
 *   - the foot of the client chat (the technician's own company uses the
 *     assistant too, so the pane opened that first).
 *
 * App itself stays host-neutral: it only renders whatever ReactNode Outlook's
 * main.tsx hands it. This component owns the local "open BindFlow" toggle and,
 * once BindFlow reports `onBound`, performs the fresh exchange
 * (`/office-addin/auth/exchange`). App follows a new session by itself; when it
 * belongs to somebody else than before, `onSessionReady` also lets the caller
 * (main.tsx) remount `App`, so nothing of the former person stays.
 */
import { useEffect, useRef, useState } from 'react';
import { sessionOwner, signIn } from '@breeze/office-addin-core';
import { BindFlow } from './BindFlow';

export interface OutlookAuthExtrasProps {
  /** Fires once the post-bind exchange succeeded for somebody else than before.
   *  Not for the same technician after a re-link: their open pane stays. */
  onSessionReady: () => void;
}

export function OutlookAuthExtras({ onSessionReady }: OutlookAuthExtrasProps) {
  const [open, setOpen] = useState(false);
  /** The account is linked but signing in with it failed. */
  const [linkedOnly, setLinkedOnly] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const form = useRef<HTMLDivElement>(null);
  const link = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open) form.current?.focus();
    else if (wasOpen.current) link.current?.focus();
    wasOpen.current = open;
  }, [open]);

  async function signInLinked(interactive: boolean): Promise<void> {
    const before = sessionOwner();
    try {
      const session = await signIn({ interactive, exchangePath: '/office-addin/auth/exchange' });
      if (sessionOwner(session) !== before) onSessionReady();
    } catch {
      // The binding itself succeeded — a transient failure of the immediate
      // follow-up exchange shouldn't strand the technician silently, nor make
      // them type everything again.
      setLinkedOnly(true);
      setOpen(false);
    }
  }

  async function retrySignIn(): Promise<void> {
    if (signingIn) return;
    setSigningIn(true);
    await signInLinked(true);
    setSigningIn(false);
  }

  if (!open) {
    return (
      <div className="mt-3 flex flex-col items-center gap-1">
        {linkedOnly && (
          <>
            <p className="text-xs text-red-600" role="alert" data-testid="technician-resignin-error">
              Account linked, but signing you in failed.
            </p>
            <button
              type="button"
              onClick={() => void retrySignIn()}
              aria-disabled={signingIn || undefined}
              className="rounded-md border border-gray-300 px-3 py-1 text-xs text-gray-700 aria-disabled:opacity-50"
              data-testid="technician-resignin-retry"
            >
              {signingIn ? 'Signing in…' : 'Try again'}
            </button>
          </>
        )}
        <button
          ref={link}
          type="button"
          onClick={() => {
            setLinkedOnly(false);
            setOpen(true);
          }}
          className="text-xs text-gray-600 underline"
          data-testid="technician-signin-link"
        >
          Technician sign-in
        </button>
      </div>
    );
  }

  return (
    <div ref={form} tabIndex={-1} className="mt-3 w-full outline-hidden">
      <BindFlow onBound={() => signInLinked(false)} onBack={() => setOpen(false)} />
    </div>
  );
}
