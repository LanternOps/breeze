/**
 * The page owns every drag and drop in the main window (#13240 W06): the
 * native drop handler is off, so without this a dropped link, text or file
 * would make the webview navigate to it. Installed once at start-up (`App`),
 * so it covers the connection screens as well as the shell.
 *
 * Every `dragover` and `drop` is cancelled, with one exception: text (no
 * `Files`) dragged into an editable field (`input`, `textarea`,
 * `[contenteditable]` or anything inside one) is left to the browser, which
 * inserts it. The screenshot picker, when it is shown, takes an image drop
 * first and stops it there.
 */
const EDITABLE = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

function textIntoEditable(e: Event): boolean {
  const types = (e as DragEvent).dataTransfer?.types;
  if (!types || Array.from(types).includes('Files')) return false;
  const target = e.target;
  return target instanceof Element && target.closest(EDITABLE) !== null;
}

const installed = new WeakSet<Window>();

/** Install the guard on `target`. A second install while one is live is a no-op. */
export function installDropGuard(target: Window = window): () => void {
  if (installed.has(target)) return () => {};
  installed.add(target);
  const cancel = (e: Event) => {
    if (!textIntoEditable(e)) e.preventDefault();
  };
  target.addEventListener('dragover', cancel);
  target.addEventListener('drop', cancel);
  return () => {
    installed.delete(target);
    target.removeEventListener('dragover', cancel);
    target.removeEventListener('drop', cancel);
  };
}
