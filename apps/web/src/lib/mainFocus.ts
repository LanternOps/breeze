import { focusLost } from '../components/shared/overlayFocus';

/** The `<main>` of a page with the frame (DashboardLayout.astro) and of one without it (Layout.astro). */
export const MAIN_ID = 'main-content';

/**
 * Puts the focus at the start of the page's content; an open dialog keeps it.
 *
 * `<main>` can take the focus only from here until it loses it, or until a
 * press. With a lasting `tabindex` each press on nothing (in Safari on any
 * button) would focus it, and lists and dialogs that look whether the focus
 * went nowhere would close, or not give it back.
 */
export function focusMain(): void {
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
  const main = document.getElementById(MAIN_ID);
  if (!main) return;
  if (!main.hasAttribute('tabindex')) {
    const end = () => {
      main.removeAttribute('tabindex');
      main.removeEventListener('blur', onBlur);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
    // Another window took the focus: the person comes back to it here.
    const onBlur = () => { if (document.activeElement !== main) end(); };
    const onPointerDown = () => {
      main.blur();
      end();
    };
    main.setAttribute('tabindex', '-1');
    main.addEventListener('blur', onBlur);
    document.addEventListener('pointerdown', onPointerDown, true);
  }
  // The page's scroll position is the router's, or the person's.
  main.focus({ preventScroll: true });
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
