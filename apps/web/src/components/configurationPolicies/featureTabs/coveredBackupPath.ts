/**
 * The first other entry whose folder already holds `path`, or null (#13809).
 *
 * This compares text only, so it can advise but never decide: the walk of the
 * outer folder may still leave the inner one out (an exclusion, a link, a
 * folder it may not list). Windows paths ignore case and accept both slashes;
 * other paths keep case.
 */
export function coveredBackupPath(path: string, all: readonly string[]): string | null {
  const own = normalize(path);
  if (!own) return null;
  const index = all.indexOf(path);
  for (const [i, other] of all.entries()) {
    if (other === path) continue;
    const outer = normalize(other);
    if (!outer || outer.windows !== own.windows) continue;
    // The same folder written twice: only the later entry is named.
    if (outer.text === own.text ? i < index : own.text.startsWith(outer.text)) return other;
  }
  return null;
}

/** With one trailing separator, so `/home/al` does not cover `/home/alice`. Null: not a plain absolute path. */
function normalize(raw: string): { text: string; windows: boolean } | null {
  const path = raw.trim();
  const windows = /^[a-z]:([\\/]|$)/i.test(path) || path.startsWith('\\\\');
  if (!windows && !path.startsWith('/')) return null;
  const text = windows ? path.replace(/\//g, '\\').toLowerCase() : path;
  const sep = windows ? '\\' : '/';
  const parts = text.split(sep);
  if (/[*?%]/.test(text) || parts.includes('..') || parts.includes('.')) return null;
  return { text: text.replace(windows ? /\\+$/ : /\/+$/, '') + sep, windows };
}
