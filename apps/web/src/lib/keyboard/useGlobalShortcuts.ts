import { useEffect, useRef, useState } from 'react';
import { navigateTo } from '@/lib/navigation';
import { useUiStore } from '../../stores/uiStore';
import { useFeaturesStore } from '../../stores/featuresStore';
import { navItemHref } from '../navGates';
import { CREATE_BY_KEY, GO_TO_BY_KEY, type ChordPrefix } from './goToShortcuts';
import { requestCreate } from './createIntent';
import { useOfferedShortcuts } from './shortcutAccess';
import {
  areCharacterKeyShortcutsEnabled,
  isFormDirtyBlocking,
  isTypingContext,
  resetTypingCadence,
  shouldHandleBareKey,
} from './bareKeyGuard';

/** Window event the Sidebar listens for to cycle open → hover → collapsed. */
export const SIDEBAR_CYCLE_MODE_EVENT = 'breeze:sidebar-cycle-mode';
/** How long after a chord prefix (`g`, `c`) the second key is accepted. Long
 *  enough to read the on-screen indicator's key list. */
export const CHORD_TIMEOUT_MS = 1500;

/**
 * App-wide single-key shortcuts, mounted once per authenticated page by
 * `GlobalShortcuts` (DashboardLayout).
 *
 * Two listeners with opposite precedence:
 * - The single keys and chord prefixes (`g`, `c`, `/`, `?`, `[`) sit on `window` in the BUBBLE phase,
 *   so a page-local handler on `document` runs first and wins by calling
 *   `preventDefault()`.
 * - The second key of a pending chord is taken in the CAPTURE phase and
 *   stopped there. Once the user has pressed `g`, the next key belongs to the
 *   chord: `g a` must go to Alerts, not also fire the ticket queue's single-key
 *   `a` (assign to me) — a page handler on `window` registered after this
 *   island would otherwise run second and act on the same keystroke.
 *
 *   g then <key>  navigate (see goToShortcuts.ts)
 *   c then <key>  create (see goToShortcuts.ts)
 *   /             open the command palette
 *   ?             toggle the shortcuts cheat sheet
 *   [             cycle the sidebar mode
 *
 * A chord to a page or form that the person does not have does nothing: the
 * key is still taken, so that the page below does not act on it either.
 *
 * Nothing fires while typing (inputs, role=textbox/combobox/searchbox/spinbutton,
 * contenteditable, open dialogs), within 600 ms of another printable key
 * (typing cadence), with a dirty form registered (`g`/`c` only), or with
 * Cmd/Ctrl/Alt held — those belong to the browser and to Cmd+K.
 *
 * Returns the pending chord prefix (or null) for the on-screen indicator.
 */
export function useGlobalShortcuts(): ChordPrefix | null {
  const chordTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chordPending = useRef<ChordPrefix | null>(null);
  const [pending, setPending] = useState<ChordPrefix | null>(null);

  const shortcuts = useOfferedShortcuts();
  const offered = useRef(shortcuts);
  offered.current = shortcuts;

  useEffect(() => {
    const clearChord = () => {
      chordPending.current = null;
      setPending(null);
      if (chordTimer.current) {
        clearTimeout(chordTimer.current);
        chordTimer.current = null;
      }
    };

    // Capture phase: completes a pending chord before any page handler sees
    // the key. A key that is not a chord target just cancels the chord and
    // continues through the normal dispatch.
    const onChordCapture = (event: KeyboardEvent) => {
      if (!chordPending.current) return;
      if (event.metaKey || event.ctrlKey || event.altKey || isTypingContext(event) || isFormDirtyBlocking()) {
        clearChord();
        return;
      }
      const prefix = chordPending.current;
      clearChord();
      const create = prefix === 'c' ? CREATE_BY_KEY.get(event.key) : undefined;
      const target = prefix === 'g' ? GO_TO_BY_KEY.get(event.key) : create;
      if (!target) return;
      // The chord is complete; the next bare key starts fresh.
      resetTypingCadence();
      event.preventDefault();
      event.stopPropagation();
      if (create ? !offered.current.create.includes(create) : !offered.current.goTo.includes(target)) return;
      const ui = useUiStore.getState();
      if (ui.isShortcutsHelpOpen) ui.closeShortcutsHelp();
      if (create?.intent) requestCreate(create.intent);
      // Already on that list: the intent event opens the dialog in place. A
      // navigation here would swap the page and remount it, losing the dialog
      // and the hash filters.
      if (create?.intent && window.location.pathname === create.href) return;
      // `g j` opens wherever the one Automations nav entry opens.
      const href = target.href === '/jobs'
        ? navItemHref({ href: '/jobs', hrefWhenFlows: '/flows' }, useFeaturesStore.getState().features.flows)
        : target.href;
      void navigateTo(href);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      // Consult the guard first: it also feeds the typing-cadence clock.
      const bare = shouldHandleBareKey(event);
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // `?` stays reachable inside its own cheat-sheet dialog and ignores
      // cadence and dirty-form state, but never fires while typing in a field.
      if (event.key === '?') {
        if (!areCharacterKeyShortcutsEnabled() || isTypingContext(event)) return;
        event.preventDefault();
        useUiStore.getState().toggleShortcutsHelp();
        return;
      }
      if (!bare) return;

      const ui = useUiStore.getState();

      switch (event.key) {
        case 'g':
        case 'c':
          if (isFormDirtyBlocking()) return;
          if (chordTimer.current) clearTimeout(chordTimer.current);
          chordPending.current = event.key;
          setPending(event.key);
          chordTimer.current = setTimeout(clearChord, CHORD_TIMEOUT_MS);
          return;
        case '/':
          event.preventDefault();
          ui.openCommandPalette();
          return;
        case '[':
          event.preventDefault();
          window.dispatchEvent(new Event(SIDEBAR_CYCLE_MODE_EVENT));
          return;
        default:
          return;
      }
    };

    window.addEventListener('keydown', onChordCapture, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onChordCapture, true);
      window.removeEventListener('keydown', onKeyDown);
      clearChord();
    };
  }, []);

  return pending;
}
