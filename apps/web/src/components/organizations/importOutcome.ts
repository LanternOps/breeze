/** What the import routes of organizations and contacts answer with. */
interface ImportCounts {
  imported: readonly unknown[];
  updated: readonly unknown[];
  skipped: readonly unknown[];
  errors: readonly unknown[];
}

/**
 * The one rule for how an import is reported. The routes answer 200 whatever
 * happened to the rows, so the page has to say it: `nothing` was written, a
 * `part` of the rows was left out or failed, or `all` of them are in.
 * Only `all` is a success; the other two are warnings.
 */
export function importOutcome(s: ImportCounts): 'nothing' | 'part' | 'all' {
  if (s.imported.length + s.updated.length === 0) return 'nothing';
  return s.skipped.length + s.errors.length > 0 ? 'part' : 'all';
}
