import { Hono, type Context } from 'hono';
import { and, asc, eq, gt, inArray, lte } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db';
import { ticketEmailInbound } from '../../db/schema';
import { zValidator } from '../../lib/validation';
import { requirePartnerApiScope, type PartnerApiPrincipalContext } from '../../middleware/partnerApiAuth';
import { writeAuditEventAsync } from '../../services/auditEvents';
import {
  convertEmailInbound,
  dismissEmailInbound,
  listCustomerEmailDomains,
  TicketConfigServiceError,
} from '../../services/ticketConfigService';
import { TicketServiceError } from '../../services/ticketService';
import { decodePartnerExportCursor, encodePartnerExportCursor, PartnerExportCursorError } from './cursor';
import { inPartnerContext } from './dbContext';
import { inspectDefinitionForSecrets } from './exportSafety';
import { normalizePartnerExportLimit, PartnerExportPaginationError } from './pagination';
import {
  partnerCustomerEmailDomainsResponseSchema,
  partnerEmailReviewEnvelopeSchema,
  partnerEmailReviewWriteResponseSchema,
  partnerExportCursorTokenSchema,
  type PartnerEmailReviewRecord,
} from './schemas';

/**
 * The inbound email review queue on the Partner API (#15065).
 *
 *   GET  /email-review                 email-review:read   held mail, all of it
 *   POST /email-review/:id/convert     email-review:write  into a ticket of `orgId`
 *   POST /email-review/:id/dismiss     email-review:write
 *   GET  /customer-email-domains       email-review:read   read-only on purpose:
 *                                      a mapping decides where a customer's mail goes
 *
 * Held mail belongs to the partner and to no organization yet. That is safe to
 * show here because a partner service principal always reaches every active
 * organization of its partner. The writes are the ones of the staff queue
 * (`ticketConfigService`), with the principal acting as itself.
 */
export const partnerEmailReviewRoutes = new Hono();

const RESOURCE = 'email-review' as const;
const CURSOR_LIFETIME_MS = 24 * 60 * 60 * 1000;
const NO_FILTERS = { orgId: null, siteId: null };
const readScope = requirePartnerApiScope('email-review:read');
const writeScope = requirePartnerApiScope('email-review:write');
const idParam = z.object({ id: z.string().uuid() });
const convertBody = z.object({ orgId: z.string().uuid() }).strict();
const listQuery = z.object({
  cursor: partnerExportCursorTokenSchema.optional(),
  limit: z.string().optional(),
}).strict();

const TEXT_FIELDS = ['fromAddress', 'toAddress', 'subject', 'reason'] as const;

/**
 * A failed email stores the error that stopped it. The error of a database statement
 * quotes its values, the text of the email among them, so only the fact is told.
 */
const PROCESSING_FAILED = 'processing failed';

/** Each text is checked alone, so that one of them never hides the email itself. */
function toRecord(row: {
  id: string; fromAddress: string | null; toAddress: string | null; subject: string | null;
  parseStatus: string; error: string | null; createdAt: Date;
}): PartnerEmailReviewRecord {
  const record: PartnerEmailReviewRecord = {
    id: row.id,
    fromAddress: row.fromAddress,
    toAddress: row.toAddress,
    subject: row.subject,
    status: row.parseStatus as PartnerEmailReviewRecord['status'],
    reason: row.parseStatus === 'failed' ? PROCESSING_FAILED : row.error,
    receivedAt: row.createdAt.toISOString(),
  };
  const withheld = TEXT_FIELDS.filter((field) => !inspectDefinitionForSecrets({ [field]: record[field] }, RESOURCE).safe);
  for (const field of withheld) record[field] = null;
  return withheld.length > 0 ? { ...record, withheldFields: withheld } : record;
}

partnerEmailReviewRoutes.get('/email-review', readScope, async (c) => {
  const principal = c.get('partnerApiPrincipal');
  const parsed = listQuery.safeParse(Object.fromEntries(new URL(c.req.url).searchParams.entries()));
  if (!parsed.success) return c.json({ error: 'Invalid email review query.', code: 'invalid_partner_export_query' }, 400);
  try {
    const limit = normalizePartnerExportLimit(parsed.data.limit);
    const cursor = parsed.data.cursor
      ? decodePartnerExportCursor(parsed.data.cursor, {
        partnerId: principal.partnerId, resource: RESOURCE, updatedSince: null, filters: NO_FILTERS,
      })
      : null;
    // By id, like /device-status: emails that are handled between two pages move nothing.
    const startedAt = cursor ? cursor.snapshotAt : new Date().toISOString();
    const rows = await db.select({
      id: ticketEmailInbound.id,
      fromAddress: ticketEmailInbound.fromAddress,
      toAddress: ticketEmailInbound.toAddress,
      subject: ticketEmailInbound.subject,
      parseStatus: ticketEmailInbound.parseStatus,
      error: ticketEmailInbound.error,
      createdAt: ticketEmailInbound.createdAt,
    }).from(ticketEmailInbound)
      .where(and(
        eq(ticketEmailInbound.partnerId, principal.partnerId),
        inArray(ticketEmailInbound.parseStatus, ['quarantined', 'failed']),
        lte(ticketEmailInbound.createdAt, new Date(startedAt)),
        ...(cursor ? [gt(ticketEmailInbound.id, cursor.lastId)] : []),
      ))
      .orderBy(asc(ticketEmailInbound.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const hasMore = rows.length > limit;
    return c.json(partnerEmailReviewEnvelopeSchema.parse({
      schemaVersion: '1',
      data: page.map(toRecord),
      hasMore,
      nextCursor: hasMore && last
        ? encodePartnerExportCursor({
          v: 1, resource: RESOURCE, partnerId: principal.partnerId, snapshotAt: startedAt, updatedSince: null,
          filters: NO_FILTERS, lastUpdatedAt: null, lastId: last.id, lastOrgId: null,
          expiresAt: new Date(Date.parse(startedAt) + CURSOR_LIFETIME_MS).toISOString(),
        })
        : null,
    }));
  } catch (error) {
    if (error instanceof PartnerExportCursorError || error instanceof PartnerExportPaginationError) {
      return c.json({ error: error.message, code: error.code }, 400);
    }
    throw error;
  }
});

partnerEmailReviewRoutes.get('/customer-email-domains', readScope, async (c) => {
  const principal = c.get('partnerApiPrincipal');
  const domains = await listCustomerEmailDomains(principal.partnerId);
  return c.json(partnerCustomerEmailDomainsResponseSchema.parse({
    schemaVersion: '1',
    data: domains
      .filter((domain) => principal.accessibleOrgIds.includes(domain.orgId))
      .map(({ id, orgId, domain, isActive, autoCreateContact, verifiedAt }) => ({ id, orgId, domain, isActive, autoCreateContact, verifiedAt })),
  }));
});

const CODES: Record<string, string> = {
  INBOUND_ROW_NOT_FOUND: 'partner_email_review_not_found',
  INBOUND_ROW_ALREADY_RESOLVED: 'partner_email_review_already_handled',
  INBOUND_ROW_NO_SENDER: 'partner_email_review_no_sender',
  ORG_NOT_ACCESSIBLE: 'partner_email_review_org_access_denied',
};

async function refusal(c: Context, principal: PartnerApiPrincipalContext, id: string, err: unknown): Promise<Response> {
  if (err instanceof TicketServiceError) {
    return c.json({ error: err.message, code: err.code ?? 'partner_tickets_error' }, err.status);
  }
  if (!(err instanceof TicketConfigServiceError)) throw err;
  const answer = { error: err.message, code: CODES[err.code ?? ''] ?? 'partner_email_review_error' };
  if (err.code !== 'INBOUND_ROW_ALREADY_RESOLVED') return c.json(answer, err.status);
  // A client that lost the first answer learns here which ticket the email became.
  const [row] = await inPartnerContext(principal, () => db
    .select({ status: ticketEmailInbound.parseStatus, ticketId: ticketEmailInbound.ticketId })
    .from(ticketEmailInbound)
    .where(and(eq(ticketEmailInbound.id, id), eq(ticketEmailInbound.partnerId, principal.partnerId)))
    .limit(1));
  return c.json({ ...answer, ...(row ? { details: row } : {}) }, err.status);
}

/** The audit actions of the staff queue, written after the change has committed. */
function audit(c: Context, principal: PartnerApiPrincipalContext, id: string, action: 'convert' | 'dismiss', details: Record<string, unknown>): void {
  void writeAuditEventAsync(c, {
    orgId: null, partnerId: principal.partnerId,
    actorType: 'api_key', actorId: principal.partnerServicePrincipalId, initiatedBy: 'integration',
    action: `ticket_email_inbound.${action}`, resourceType: 'ticket_email_inbound', resourceId: id, result: 'success',
    details: {
      principalType: 'partner_service_principal',
      partnerServicePrincipalId: principal.partnerServicePrincipalId,
      partnerServicePrincipalName: principal.name, keyId: principal.keyId, partnerId: principal.partnerId,
      ...details,
    },
  });
}

partnerEmailReviewRoutes.post('/email-review/:id/convert', writeScope,
  zValidator('param', idParam), zValidator('json', convertBody), async (c) => {
    const principal = c.get('partnerApiPrincipal');
    const { id } = c.req.valid('param');
    const { orgId } = c.req.valid('json');
    if (!principal.accessibleOrgIds.includes(orgId)) {
      return c.json({ error: 'Access to this organization denied.', code: CODES.ORG_NOT_ACCESSIBLE }, 403);
    }
    try {
      const row = await inPartnerContext(principal, () => convertEmailInbound(principal.partnerId, id, orgId, {
        kind: 'service_principal', principalId: principal.partnerServicePrincipalId, keyId: principal.keyId, name: principal.name,
      }));
      audit(c, principal, id, 'convert', { orgId, ticketId: row.ticketId, changedFields: ['parseStatus', 'ticketId'] });
      return c.json(partnerEmailReviewWriteResponseSchema.parse({
        schemaVersion: '1', data: { id, status: row.parseStatus, ticketId: row.ticketId, orgId },
      }), 201);
    } catch (err) {
      return refusal(c, principal, id, err);
    }
  });

partnerEmailReviewRoutes.post('/email-review/:id/dismiss', writeScope,
  zValidator('param', idParam), zValidator('json', z.object({}).strict()), async (c) => {
    const principal = c.get('partnerApiPrincipal');
    const { id } = c.req.valid('param');
    try {
      const row = await inPartnerContext(principal, () => dismissEmailInbound(principal.partnerId, id));
      audit(c, principal, id, 'dismiss', { changedFields: ['parseStatus'] });
      return c.json(partnerEmailReviewWriteResponseSchema.parse({
        schemaVersion: '1', data: { id, status: row.parseStatus, ticketId: null, orgId: null },
      }));
    } catch (err) {
      return refusal(c, principal, id, err);
    }
  });
