/*
 * Assist follows the OS light or dark setting (spec §3, goal 7). There is no
 * in-app switch: `data-theme="dark"` on <html> while the OS asks for dark,
 * no attribute while it asks for light. `prompt/theme.ts` observes the
 * attribute, so prompt cards follow too.
 */

const DARK = '(prefers-color-scheme: dark)';
/** The old manual switch's storage key; removed once on start. */
const LEGACY_KEY = 'ws-theme';

function apply(dark: boolean): void {
  if (dark) document.documentElement.setAttribute('data-theme', 'dark');
  else document.documentElement.removeAttribute('data-theme');
}

/**
 * Applies the OS theme now and on every change; `onChange` runs after each
 * change is applied (branding re-checks its colours). Returns the unsubscribe.
 */
export function initTheme(onChange?: () => void): () => void {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    /* storage unavailable: nothing to clean */
  }
  let query: MediaQueryList | null = null;
  try {
    query = typeof window.matchMedia === 'function' ? window.matchMedia(DARK) : null;
  } catch {
    query = null;
  }
  apply(query?.matches === true);
  if (!query) return () => {};
  const listener = (e: { matches: boolean }) => {
    apply(e.matches);
    onChange?.();
  };
  query.addEventListener?.('change', listener);
  return () => query?.removeEventListener?.('change', listener);
}
