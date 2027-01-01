/**
 * The orders of the backup-health list (`GET /backup/health/devices?sort=`),
 * and the cursor that walks them.
 *
 * Several of the columns exist only once a row is derived: the health behind
 * `status`, the label behind `source`, the state behind `verifiedBootable`.
 * The read model reads every row of the scope for the counts above the list in
 * the same request, so the rows are ordered here, in memory, and SQL gets no
 * second spelling of those rules (`listOrderedBackupHealth`).
 *
 * Every order is total: the value, then the name, then the row's key. A row
 * without a value stands last in both directions, and rows with the same value
 * keep the order of their names in both.
 */
import {
  BACKUP_HEALTH_SORTS,
  isOverdueBackup,
  verifiedBootableState,
  type BackupHealth,
  type BackupHealthOrder,
  type BackupHealthRow,
  type BackupHealthSort,
  type ExternalBackupStatus,
} from '@breeze/shared';
import { BASE64URL_TOKEN_RE, ROW_KEY_RE } from './backupHealthCursor';

type SortValue = string | number | null;

// ── fixed orders of the values that the page translates ────────────────────
// A translated word would give each language an order of its own, and a cursor
// that is only right in one of them.

/** The worst first. */
const HEALTH_RANK: Record<BackupHealth, number> = { critical: 0, warning: 1, unknown: 2, healthy: 3 };

/** Within one health, the worst first. `overdue` and `seeding` are what the page shows in place of the status. */
const STATUS_RANK: Record<ExternalBackupStatus | 'overdue' | 'seeding', number> = {
  failed: 0,
  over_quota: 1,
  no_selection: 2,
  no_backups: 3,
  overdue: 4,
  interrupted: 5,
  completed_with_errors: 6,
  seeding: 7,
  not_started: 8,
  paused: 9,
  in_progress: 10,
  unknown: 11,
  completed: 12,
};

const TYPE_RANK: Record<BackupHealthRow['osType'] | 'saas', number> = { server: 0, workstation: 1, saas: 2, unknown: 3 };

const VERIFIED_RANK = { failed: 0, never_run: 1, passed: 2, not_applicable: null } as const;

/** The order of the page's own list of data sources; one that is not here stands after them, by its key. */
const DATA_SOURCES = [
  'files', 'system_state', 'mssql', 'hyperv', 'vmware', 'bare_metal', 'image',
  'm365_mail', 'm365_exchange', 'm365_onedrive', 'm365_sharepoint', 'm365_teams',
  'gws_mail', 'gws_drive', 'gws_shared_drive', 'other',
];
function dataSourceRank(source: string): string {
  const at = DATA_SOURCES.indexOf(source);
  return at === -1 ? `99 ${source}` : String(at).padStart(2, '0');
}

const timeOf = (value: string | null | undefined): number | null => {
  const at = value ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? null : at;
};

const isSaas = (row: BackupHealthRow) => row.accountType === 'm365' || row.accountType === 'gws';

const VALUE: Record<BackupHealthSort, { kind: 'number' | 'string'; of: (row: BackupHealthRow) => SortValue }> = {
  // A cloud account by its own name: the page shows a translated description of it.
  device: { kind: 'string', of: (row) => row.name || null },
  status: {
    kind: 'number',
    of: (row) => HEALTH_RANK[row.health] * 100
      + STATUS_RANK[row.seed ? 'seeding' : isOverdueBackup(row) ? 'overdue' : row.status],
  },
  lastSuccess: { kind: 'number', of: (row) => timeOf(row.lastSuccessAt) },
  organization: { kind: 'string', of: (row) => row.orgName || null },
  source: { kind: 'string', of: (row) => (row.source === 'breeze' ? 'Breeze' : (row.providerLabel ?? row.providerKey)) || null },
  type: { kind: 'number', of: (row) => TYPE_RANK[isSaas(row) ? 'saas' : row.osType] },
  dataSources: { kind: 'string', of: (row) => row.dataSources.map(dataSourceRank).join(',') || null },
  selected: { kind: 'number', of: (row) => row.selectedBytes },
  used: { kind: 'number', of: (row) => row.usedBytes },
  errors: { kind: 'number', of: (row) => row.errorsCount },
  verifiedBootable: { kind: 'number', of: (row) => VERIFIED_RANK[verifiedBootableState(row)] },
  lastTestRestore: { kind: 'number', of: (row) => (row.source === 'breeze' ? timeOf(row.lastTestRestoreAt) : null) },
  agent: { kind: 'number', of: (row) => (row.agentOnline === null ? null : Number(row.agentOnline)) },
};

// ── comparing ──────────────────────────────────────────────────────────────

/** One fixed locale, so the order and its cursor do not depend on the server. SRV2 stands before SRV10. */
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Where a row stands: what the cursor carries of the last one. */
interface Place {
  x: SortValue;
  n: string;
  k: string;
}

function comparePlaces(a: Place, b: Place, direction: 'asc' | 'desc'): number {
  if (a.x !== b.x) {
    if (a.x === null) return 1;
    if (b.x === null) return -1;
    const byValue = typeof a.x === 'number' && typeof b.x === 'number'
      ? a.x - b.x
      : collator.compare(String(a.x), String(b.x));
    if (byValue !== 0) return direction === 'asc' ? byValue : -byValue;
  }
  const byName = collator.compare(a.n, b.n);
  if (byName !== 0) return byName;
  if (a.k === b.k) return 0;
  return a.k < b.k ? -1 : 1;
}

// ── the cursor ─────────────────────────────────────────────────────────────

/** Version 2 of the list's token: version 1 is the walk without a sort (`backupHealthCursor`). */
export interface OrderedBackupHealthCursor extends Place {
  v: 2;
  s: BackupHealthSort;
  o: 'asc' | 'desc';
}

export function cursorAfterRow(row: BackupHealthRow, by: BackupHealthOrder): OrderedBackupHealthCursor {
  return { v: 2, s: by.sort, o: by.order, x: VALUE[by.sort].of(row), n: row.name, k: row.key };
}

export function encodeOrderedCursor(cursor: OrderedBackupHealthCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function parseToken(token: string): Record<string, unknown> | null {
  if (!BASE64URL_TOKEN_RE.test(token)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Whether the token was given for a list with a sort. */
export const isOrderedCursor = (token: string): boolean => parseToken(token)?.v === 2;

/** The cursor in the token, or null when it is none of this very order. */
export function decodeOrderedCursor(token: string, by: BackupHealthOrder): OrderedBackupHealthCursor | null {
  const p = parseToken(token);
  if (!p || p.v !== 2 || p.s !== by.sort || p.o !== by.order) return null;
  if (!(BACKUP_HEALTH_SORTS as readonly unknown[]).includes(p.s)) return null;
  if (p.x !== null && typeof p.x !== VALUE[by.sort].kind) return null;
  if (typeof p.n !== 'string' || typeof p.k !== 'string' || !ROW_KEY_RE.test(p.k)) return null;
  return { v: 2, s: by.sort, o: by.order, x: p.x as SortValue, n: p.n, k: p.k };
}

// ── one page ───────────────────────────────────────────────────────────────

/** The page after the cursor, of all rows of the list. */
export function pageOfOrderedRows(
  rows: readonly BackupHealthRow[],
  by: BackupHealthOrder,
  after: OrderedBackupHealthCursor | null,
  limit: number,
): { rows: BackupHealthRow[]; nextCursor: string | null } {
  const valueOf = VALUE[by.sort].of;
  const placed = rows
    .map((row) => ({ row, place: { x: valueOf(row), n: row.name, k: row.key } }))
    .filter(({ place }) => !after || comparePlaces(place, after, by.order) > 0)
    .sort((a, b) => comparePlaces(a.place, b.place, by.order));
  const page = placed.slice(0, limit).map(({ row }) => row);
  const last = page[page.length - 1];
  return {
    rows: page,
    nextCursor: last && placed.length > page.length ? encodeOrderedCursor(cursorAfterRow(last, by)) : null,
  };
}
