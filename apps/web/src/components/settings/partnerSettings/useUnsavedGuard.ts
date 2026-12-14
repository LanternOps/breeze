import { useEffect, useRef } from 'react';
import { useRegisterDirtyForm } from '@/lib/keyboard/useRegisterDirtyForm';

// How long a confirmed Leave stays armed waiting for its navigation to start.
const LEAVING_GRACE_MS = 1000;

/**
 * Warns before unsaved edits are discarded (spec §3.6): a click guard for links
 * (sidebar links, the Ticketing rail link), `beforeunload` for a full
 * navigation, `astro:before-preparation` for any other Astro soft navigation.
 */
export function useUnsavedGuard(isDirty: boolean, confirmMessage: string): void {
  const dirtyRef = useRef(isDirty);
  dirtyRef.current = isDirty;
  const messageRef = useRef(confirmMessage);
  messageRef.current = confirmMessage;
  // Keyboard navigation chords stand down while a form is dirty.
  useRegisterDirtyForm(isDirty);

  useEffect(() => {
    // Set once the user chose Leave, so the navigation that follows does not ask again.
    // It is only good for that one navigation: if none follows (another handler
    // cancels the click, or the link is mailto:/tel:), it is cleared after
    // LEAVING_GRACE_MS so the next real attempt to leave still prompts (#12750).
    let leaving = false;
    let leavingTimer: ReturnType<typeof setTimeout> | undefined;
    const setLeaving = (value: boolean) => {
      leaving = value;
      clearTimeout(leavingTimer);
      leavingTimer = value ? setTimeout(() => { leaving = false; }, LEAVING_GRACE_MS) : undefined;
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current && !leaving) e.preventDefault();
    };
    const onAstroNav = (e: Event) => {
      if (leaving) {
        // The navigation did start: stop the expiry so a slow fetch that falls
        // back to a full page load does not raise a second, browser prompt.
        clearTimeout(leavingTimer);
        return;
      }
      if (dirtyRef.current && !window.confirm(messageRef.current)) e.preventDefault();
    };
    // Astro answers a cancelled astro:before-preparation with a full page load
    // (`location.href = to`), which then raises the browser's beforeunload prompt.
    // So a link click is asked about here, in the capture phase, before Astro's
    // router takes it; Cancel stops the click outright (#12622).
    const onClick = (e: MouseEvent) => {
      if (!dirtyRef.current || leaving || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = e.target instanceof Element ? e.target.closest('a') : null;
      if (!link?.href || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
      const [page, fragment] = link.href.split('#');
      if (fragment !== undefined && page === location.href.split('#')[0]) return; // in-page anchor
      setLeaving(window.confirm(messageRef.current));
      if (!leaving) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('astro:before-preparation', onAstroNav);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('astro:before-preparation', onAstroNav);
      document.removeEventListener('click', onClick, true);
      clearTimeout(leavingTimer);
    };
  }, []);
}
