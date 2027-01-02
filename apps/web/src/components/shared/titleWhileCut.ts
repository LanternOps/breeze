import type { PointerEvent } from 'react';

/**
 * For `onPointerEnter` of a text that is cut with `truncate`: while it is cut,
 * its own text is its `title`. One that fits needs none, and a title that the
 * place around it gives stays.
 *
 * Put it on the element with the text, never on the link or button around it:
 * there the title would be a description, and a screen reader says the name twice.
 *
 * `besideOuterTitle`: the title around it is a hint (a shortcut) and not this
 * text, so over the text the text itself is the more useful one.
 */
export function titleWhileCut(event: PointerEvent<HTMLElement>, { besideOuterTitle = false }: { besideOuterTitle?: boolean } = {}): void {
  const text = event.currentTarget;
  if (text.scrollWidth > text.clientWidth && (besideOuterTitle || !text.parentElement?.closest('[title]'))) {
    text.title = text.textContent ?? '';
  } else {
    text.removeAttribute('title');
  }
}
