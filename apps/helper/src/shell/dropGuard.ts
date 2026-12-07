/**
 * The page owns every drag and drop in the main window (#13240 W06): the
 * native drop handler is off, so without this a dropped link, text or file
 * would make the webview navigate to it. Every `dragover` and `drop` is
 * cancelled, whatever it carries. The screenshot picker, when it is shown,
 * takes an image drop first and stops it there.
 */
export function installDropGuard(target: Window = window): () => void {
  const cancel = (e: Event) => e.preventDefault();
  target.addEventListener('dragover', cancel);
  target.addEventListener('drop', cancel);
  return () => {
    target.removeEventListener('dragover', cancel);
    target.removeEventListener('drop', cancel);
  };
}
