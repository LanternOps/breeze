import type { AwaitingYouTileDto, DashboardDto } from '@breeze/shared';
import { and, eq, exists, gt, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '../../db';
import { invoices, quoteRecipients, quotes } from '../../db/schema';
import { actionItemsTile } from './actionItemsReadModel';
import { dashboardBackupTile } from './backupReadModel';
import { patchesAppliedTile } from './patchReadModel';
import {
  devicesProtectedTile,
  securityScoreTile,
} from './securityReadModel';
import { sentTo } from './quoteRecipient';
import { serviceTile } from './serviceReadModel';
import { supportTile } from './ticketReadModel';

/**
 * `email` is the person looking: a proposal waits only for somebody it was sent
 * to, as on its own page. Without one (the staff preview) all open ones count.
 */
export async function awaitingYouTile(
  orgId: string,
  now: Date,
  email?: string,
): Promise<AwaitingYouTileDto> {
  const [proposalRows, invoiceRows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(quotes)
      .where(and(
        eq(quotes.orgId, orgId),
        inArray(quotes.status, ['sent', 'viewed']),
        email === undefined ? undefined : exists(
          db.select({ one: sql`1` }).from(quoteRecipients).where(sentTo(quotes.id, { orgId, email })),
        ),
      )),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(invoices)
      .where(and(
        eq(invoices.orgId, orgId),
        inArray(invoices.status, ['sent', 'partially_paid', 'overdue']),
        gt(invoices.balance, '0'),
      )),
  ]);

  return {
    status: 'ok',
    proposals: Number(proposalRows[0]?.count ?? 0),
    invoices: Number(invoiceRows[0]?.count ?? 0),
    asOf: now.toISOString(),
  };
}

export async function dashboardForOrg(
  orgId: string,
  args: { timezone: string; now: Date },
  ticketOwnership: SQL,
  /** The person looking; see awaitingYouTile. */
  email?: string,
): Promise<DashboardDto> {
  const [
    securityScore,
    devicesProtected,
    patchesApplied,
    backup,
    support,
    actionItems,
    awaitingYou,
    service,
  ] = await Promise.all([
    securityScoreTile(orgId, args.now),
    devicesProtectedTile(orgId, args.now),
    patchesAppliedTile(orgId, args),
    dashboardBackupTile(orgId, args.now),
    supportTile(orgId, args, ticketOwnership),
    actionItemsTile(orgId, args.now),
    awaitingYouTile(orgId, args.now, email),
    serviceTile(orgId, args),
  ]);

  return {
    asOf: args.now.toISOString(),
    timezone: args.timezone,
    securityScore,
    devicesProtected,
    patchesApplied,
    // Same rule for enable_backups (#9351): absent, not null. Kept in its
    // original key position — the ETag hashes JSON.stringify, which is
    // order-sensitive — so Backups-on orgs keep their exact ETag.
    ...(backup ? { backup } : {}),
    support,
    actionItems,
    awaitingYou,
    // Absent, not null, when enable_service is off: an org that never turns the
    // flag on keeps the exact DashboardDto — and therefore the exact ETag — it
    // had before this wave (routes/portal/dashboard.ts builds the validator
    // from the payload).
    ...(service ? { service } : {}),
  };
}
