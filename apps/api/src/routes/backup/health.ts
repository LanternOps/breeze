// apps/api/src/routes/backup/health.ts
/**
 * GET /backup/health/devices — the unified backup-health feed.
 *
 * NOT `/backup/health`: that path is the shipped verification/readiness summary
 * (verification.ts:69, documented in apps/docs, fetched by
 * BackupVerificationOverview.tsx:90). Hono is first-match-wins with no
 * fall-through, so re-using it here would silently blank the Verification tab.
 *
 * The handler is deliberately thin — scope in, read model out. Every rule about
 * what a row means lives in services/backupHealthReadModel.ts so the portal and
 * the posture report reach the same verdict from the same code.
 */
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import {
  BACKUP_HEALTH_CURSOR_MISMATCH,
  type BackupHealth,
  type BackupHealthDevicesPage,
  type BackupHealthOrder,
  type ExternalBackupStatus,
} from '@breeze/shared';

import { zValidator } from '../../lib/validation';
import { db } from '../../db';
import { backupProviderConnections } from '../../db/schema';
import { requirePermission } from '../../middleware/auth';
import { PERMISSIONS, type UserPermissions } from '../../services/permissions';
import {
  listBackupHealthRows,
  listOrderedBackupHealth,
  summarizeBackupHealth,
  type BackupHealthListOptions,
} from '../../services/backupHealthReadModel';
import { BACKUP_HEALTH_DEFAULT_LIMIT, cursorHasFilter } from '../../services/backupHealthCursor';
import { decodeOrderedCursor, isOrderedCursor } from '../../services/backupHealthOrder';
import { getBackupProvider, isBackupProviderKey } from '../../services/backupProviders/registry';
import { emptyBackupHealthSummary } from '../../services/backupHealthRows';
import { backupHealthDevicesQuerySchema } from './schemas';

export const backupHealthRoutes = new Hono();

/**
 * The caller's site ceiling. `auth.allowedSiteIds` is primary (the auth
 * middleware always populates it); the `permissions` fallback exists because
 * `c.get('permissions')` is only set by `requirePermission`. Reading both can
 * only ever make this stricter. Mirrors verification.ts:47-52 — duplicated
 * rather than exported from there because that helper is file-local and the
 * duplication keeps the literal `allowedSiteIds` token in THIS handler, which
 * is what __tests__/helpers/routeScan.ts:233 scans for.
 */
function callerAllowedSiteIds(
  auth: { allowedSiteIds?: string[] } | undefined,
  c: { get(key: 'permissions'): unknown },
): string[] | undefined {
  return auth?.allowedSiteIds ?? (c.get('permissions') as UserPermissions | undefined)?.allowedSiteIds;
}

backupHealthRoutes.get(
  '/health/devices',
  requirePermission(PERMISSIONS.BACKUP_READ.resource, PERMISSIONS.BACKUP_READ.action),
  zValidator('query', backupHealthDevicesQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    // Org scope. An explicit ?orgId must be accessible — pre-checking rather
    // than leaning on RLS means the caller learns the filter was rejected
    // instead of reading an empty fleet as "all clear".
    let orgIds: string[];
    if (query.orgId) {
      if (!auth.canAccessOrg(query.orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      orgIds = [query.orgId];
    } else if (Array.isArray(auth.accessibleOrgIds)) {
      orgIds = auth.accessibleOrgIds;
    } else {
      // system scope: accessibleOrgIds === null means "all orgs" with no finite
      // list. Rather than invent an unbounded cross-partner scan, ask for one.
      return c.json({ error: 'orgId is required for this scope' }, 400);
    }

    const siteIds = callerAllowedSiteIds(auth, c);
    const summary = emptyBackupHealthSummary();
    const byBar = {
      lastStatus: query.lastStatus as ExternalBackupStatus[] | undefined,
      recency: query.recency,
    };
    const orderedBy: BackupHealthOrder | undefined = query.sort && { sort: query.sort, order: query.order ?? 'asc' };

    // The sign for the page that this server knows `lastStatus` and `recency`. An answer without `sort` stays as it was.
    const barFilters = orderedBy && { barFilters: true };

    // A cursor is a place in one order of the rows of one bar filter. In another one it would skip rows.
    const mismatch = () => c.json({
      code: BACKUP_HEALTH_CURSOR_MISMATCH,
      error: 'The cursor does not belong to this order or filter of the list. Start again at the first page.',
    }, 400);
    const after = orderedBy && query.cursor ? decodeOrderedCursor(query.cursor, orderedBy) : null;
    if (query.cursor && !after && isOrderedCursor(query.cursor)) return mismatch();
    if (query.cursor && !cursorHasFilter(query.cursor, byBar)) return mismatch();
    // A cursor of the list without an order, in a request that names one: it goes on only where
    // the list is too long to be ordered, which the read tells.
    const plainCursor = Boolean(orderedBy && query.cursor && !after);

    if (orgIds.length === 0 || siteIds?.length === 0) {
      if (plainCursor) return mismatch();
      // A caller who can see nothing has not observed a healthy fleet; the
      // all-zero summary says exactly that.
      const nothing: BackupHealthDevicesPage = {
        rows: [], summary, nextCursor: null, stale: false, unmappedDevices: 0, ...(orderedBy && { orderedBy }),
      };
      return c.json({ data: { ...nothing, ...barFilters } });
    }

    const opts: Omit<BackupHealthListOptions, 'page' | 'labels'> = {
      sources: query.source as Array<'breeze' | 'provider'> | undefined,
      // The Cove-email default: rows with backup evidence. The overview's
      // "Include devices without any backup" toggle sends withBackup=false.
      onlyWithBackup: query.withBackup ?? true,
      filter: {
        health: query.health as BackupHealth[] | undefined,
        status: query.status as ExternalBackupStatus[] | undefined,
        ...byBar,
        search: query.search,
      },
    };
    const scope = { orgIds, siteIds };
    const limit = query.limit ?? BACKUP_HEALTH_DEFAULT_LIMIT;

    const listWithoutOrder = () => listBackupHealthRows(scope, { ...opts, page: { limit, cursor: query.cursor ?? null } });

    /** Null: the cursor is none of the list that is given. */
    const readPage = async (): Promise<Pick<BackupHealthDevicesPage, 'rows' | 'summary' | 'nextCursor' | 'orderedBy'> | null> => {
      if (!orderedBy) {
        const [list, totals] = await Promise.all([listWithoutOrder(), summarizeBackupHealth(scope, opts)]);
        return { ...list, summary: totals };
      }
      const ordered = await listOrderedBackupHealth(scope, opts, { by: orderedBy, after, limit });
      if (ordered.complete) {
        return plainCursor ? null : { rows: ordered.rows, nextCursor: ordered.nextCursor, summary: ordered.summary, orderedBy };
      }
      // Too long to be ordered: the answer is the one without `sort`, and names no order.
      return after ? null : { ...await listWithoutOrder(), summary: ordered.summary };
    };

    const [page, unmappedDevices] = await Promise.all([readPage(), resolveUnmappedDevices(auth)]);
    if (!page) return mismatch();

    const data: BackupHealthDevicesPage = {
      rows: page.rows,
      summary: page.summary,
      nextCursor: page.nextCursor,
      // Drives the overview's "data as of" banner. True when ANY row on this
      // page is backed by evidence we no longer trust.
      stale: page.rows.some((row) => row.stale),
      unmappedDevices,
      // The sign for the page that this server sorts.
      ...(page.orderedBy && { orderedBy: page.orderedBy }),
    };
    return c.json({ data: { ...data, ...barFilters } });
  },
);

/**
 * "N devices under unmapped customers" — the Huntress-style honesty counter, so
 * a partner-wide view never implies complete vendor coverage.
 *
 * `backup_provider_connections` is partner-axis, so this is meaningful only for
 * a partner/system caller; an org token would read zero rows through RLS
 * anyway, and short-circuiting saves the round-trip.
 */
export async function resolveUnmappedDevices(auth: { scope: string; partnerId: string | null }): Promise<number> {
  if (auth.scope !== 'partner' && auth.scope !== 'system') return 0;
  if (!auth.partnerId) return 0;
  const rows = (await db
    .select({
      unmapped: backupProviderConnections.lastSyncUnmappedDevices,
      provider: backupProviderConnections.provider,
    })
    .from(backupProviderConnections)
    .where(
      and(eq(backupProviderConnections.partnerId, auth.partnerId), eq(backupProviderConnections.isActive, true)),
    )) as Array<{ unmapped: number | null; provider: string }>;
  return rows
    .filter((row) => isBackupProviderKey(row.provider)
      && (getBackupProvider(row.provider).inventoryKind ?? 'endpoint') === 'endpoint')
    .reduce((sum, row) => sum + (row.unmapped ?? 0), 0);
}
