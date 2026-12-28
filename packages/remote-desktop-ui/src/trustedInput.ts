// Everything that can reach the remote starts as one of these: the picture's
// key, mouse, pointer and wheel handlers, the composition input, and a click on
// a toolbar button (Paste Text, Send Keys).
const INPUT_EVENTS = [
  'keydown', 'keyup',
  'pointerdown', 'pointerup', 'pointermove',
  'mousedown', 'mouseup', 'mousemove', 'click', 'contextmenu',
  'wheel',
  'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput',
] as const;

/**
 * Drops input events made by a script (`isTrusted` false) before any handler
 * under `root` sees them, so a page script or an extension cannot type into or
 * click on the remote. Returns the undo.
 */
export function dropUntrustedEvents(
  root: HTMLElement,
  isTrusted: (event: Event) => boolean = (event) => event.isTrusted,
): () => void {
  const filter = (event: Event) => {
    if (!isTrusted(event)) event.stopImmediatePropagation();
  };
  for (const type of INPUT_EVENTS) root.addEventListener(type, filter, true);
  return () => {
    for (const type of INPUT_EVENTS) root.removeEventListener(type, filter, true);
  };
}
