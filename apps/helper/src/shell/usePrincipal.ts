import { useEffect, useState } from 'react';

import { getTauriInvoke } from '../lib/helperFetch';
import type { PrincipalStatus } from '../stores/chatStore';

/*
 * #13240 W04 Task 21: the per-person credential as the main window sees it.
 * The credential itself stays in Rust; this is its state and the account name
 * the agent resolved. `principal_state` gives the current state and
 * `principal-updated` every change.
 */

export interface PrincipalView {
  status: PrincipalStatus;
  displayName: string | null;
}

const NOT_SUPPORTED: PrincipalView = { status: 'not_supported', displayName: null };
const STATUSES: readonly PrincipalStatus[] = ['ready', 'unavailable', 'not_supported'];

/** The Rust `PrincipalState`, checked. Anything unexpected reads as unavailable. */
export function toPrincipalView(raw: unknown): PrincipalView {
  const value = (raw ?? {}) as { status?: unknown; display_name?: unknown };
  const status = STATUSES.includes(value.status as PrincipalStatus)
    ? (value.status as PrincipalStatus)
    : 'unavailable';
  const name = typeof value.display_name === 'string' && value.display_name ? value.display_name : null;
  return { status, displayName: status === 'ready' ? name : null };
}

/** The last state seen, so a tab that mounts again starts from it. */
let lastView: PrincipalView = NOT_SUPPORTED;

export function resetPrincipalForTests(): void {
  lastView = NOT_SUPPORTED;
}

export function usePrincipal(): PrincipalView {
  const [view, setViewState] = useState<PrincipalView>(() => lastView);

  useEffect(() => {
    const setView = (next: PrincipalView) => {
      lastView = next;
      setViewState(next);
    };
    let live = true;
    let updated = false;
    let unlisten: (() => void) | null = null;

    (async () => {
      const invoke = await getTauriInvoke();
      if (!invoke || !live) return;
      // Listen first, so a change between the read and the subscription is
      // not lost; a change that lands before the read answers wins over it.
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const stop = await listen('principal-updated', (ev: { payload: unknown }) => {
          updated = true;
          if (live) setView(toPrincipalView(ev.payload));
        });
        if (live) unlisten = stop;
        else stop();
      } catch (err) {
        console.debug('[helper] principal-updated listener unavailable:', err);
      }
      try {
        const state = await invoke('principal_state');
        if (live && !updated) setView(toPrincipalView(state));
      } catch (err) {
        // An Assist build without the command: today's behaviour.
        console.debug('[helper] principal_state unavailable:', err);
      }
    })();

    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  return view;
}
