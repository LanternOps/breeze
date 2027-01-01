import { focusLost } from '../components/shared/overlayFocus';

/** The `<main>` of the dashboard frame (DashboardLayout.astro). */
export const MAIN_ID = 'main-content';

/** Puts the focus at the start of the page's content; an open dialog keeps it. */
export function focusMain(): void {
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
  // The page's scroll position is the router's, or the person's.
  document.getElementById(MAIN_ID)?.focus({ preventScroll: true });
}

/**
 * A new flow opened from a run dialog gives the focus to its time field once
 * that is drawn, and only if it finds the focus on the body (FlowEditorPage).
 */
const pageTakesFocus = ({ pathname, hash }: Location): boolean =>
  pathname === '/flows/new' && /[#&]from=@/.test(hash);

/**
 * After a change of page the router gives the focus back only to a control of
 * the frame (menu, header). Any other went with its page, and each Tab would
 * start at the menu again. Then the focus goes to `<main>`, unless the new page
 * has put it on a control. A page loaded as a whole starts at the skip link.
 */
export function focusMainAfterPageChange(): () => void {
  let changed = false;
  const onSwap = () => { changed = true; };
  const onLoad = () => {
    if (changed && focusLost() && !pageTakesFocus(window.location)) focusMain();
    changed = false;
  };
  document.addEventListener('astro:after-swap', onSwap);
  document.addEventListener('astro:page-load', onLoad);
  return () => {
    document.removeEventListener('astro:after-swap', onSwap);
    document.removeEventListener('astro:page-load', onLoad);
  };
}
