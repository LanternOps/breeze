/**
 * #13611 — how many top-level database transactions this process opened, by the
 * label of the code path that opened them.
 *
 * `db/index.ts` calls `countDbContext` once each time it BEGINs a new
 * top-level transaction (`withDbAccessContext`, `withArchivedOrgReadContext`).
 * A nested context that joins the open transaction, and a `withDbTransaction`
 * savepoint, are not counted, so the sum tracks this process's share of
 * Postgres `xact_commit`. The nightly perf report reads it to say which code
 * path moved the transactions-per-agent-minute KPI.
 *
 * No imports, and it never throws: it sits on the path every query goes through.
 *
 * Cardinality: labels are static strings in the code. Distinct labels are
 * capped at DB_CONTEXT_LABEL_CAP; a label first seen past the cap counts as
 * `other`. A label is never derived from an id, org, device or request value.
 */

export const DB_CONTEXT_LABEL_CAP = 500;
export const UNLABELLED = 'unlabelled';
export const OVERFLOW_LABEL = 'other';

export interface DbContextCount {
  label: string;
  scope: string;
  count: number;
}

// scope -> label -> count. Scopes are the small DbAccessScope union.
const counts = new Map<string, Map<string, number>>();
const knownLabels = new Set<string>();

export function countDbContext(label: string | undefined, scope: string): void {
  try {
    let name = typeof label === 'string' ? label.trim() : '';
    if (!name) name = UNLABELLED;
    if (!knownLabels.has(name)) {
      if (knownLabels.size >= DB_CONTEXT_LABEL_CAP) name = OVERFLOW_LABEL;
      else knownLabels.add(name);
    }
    const key = String(scope);
    let byLabel = counts.get(key);
    if (!byLabel) {
      byLabel = new Map();
      counts.set(key, byLabel);
    }
    byLabel.set(name, (byLabel.get(name) ?? 0) + 1);
  } catch {
    // Counting must never affect the query path.
  }
}

export function getDbContextCounts(): DbContextCount[] {
  const rows: DbContextCount[] = [];
  for (const [scope, byLabel] of counts) {
    for (const [label, count] of byLabel) rows.push({ label, scope, count });
  }
  return rows;
}

export function __resetDbContextCountsForTests(): void {
  counts.clear();
  knownLabels.clear();
}
