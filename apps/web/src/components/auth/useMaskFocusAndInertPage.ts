import { useEffect, type RefObject } from 'react';

/**
 * While a full-page mask is up, the page underneath is out of reach: every
 * sibling of the mask's ancestors up to <body> becomes `inert` (no focus, no
 * clicks, hidden from assistive tech), and focus moves to the mask's first
 * action. Attributes this hook did not add are left alone on cleanup.
 */
export function useMaskFocusAndInertPage(
  maskRef: RefObject<HTMLElement | null>,
  focusRef: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const mask = maskRef.current;
    if (!mask) return;
    const madeInert: Element[] = [];
    for (let node: Element = mask; node.parentElement && node !== document.body; node = node.parentElement) {
      for (const sibling of Array.from(node.parentElement.children)) {
        if (sibling === node || sibling.hasAttribute('inert')) continue;
        if (sibling.tagName === 'SCRIPT' || sibling.tagName === 'STYLE') continue;
        sibling.setAttribute('inert', '');
        madeInert.push(sibling);
      }
    }
    focusRef.current?.focus();
    return () => {
      for (const el of madeInert) el.removeAttribute('inert');
    };
  }, [maskRef, focusRef]);
}
