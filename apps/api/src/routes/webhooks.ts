import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { db, runAfterDbContextCommit, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { webhookDeliveries, webhooks as webhooksTable } from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { redactUrlForLogs, validateWebhookUrlSafetyWithDns } from '../services/notificationSenders/webhookSender';
import { type WebhookConfig as WorkerWebhookConfig } from '../workers/webhookDelivery';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { PERMISSIONS } from '../services/permissions';
import {
  decryptWebhookHeaders,
  encryptWebhookHeaders,
  isMaskedIntegrationSecret,
  redactWebhookHeaders,
} from '../services/notificationChannelSecrets';
import { getOutboundHeaderValidationErrors, sanitizeOutboundHeaders } from '../services/outboundHeaders';
import { urlOriginChanged } from '../services/credentialOriginBinding';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { bumpApprovalGeneration } from '../services/approvalGeneration';
import { enqueueWebhookAttempt } from '../jobs/webhookDeliveryQueue';
import { captureException } from '../services/sentry';
import { organizations } from '../db/schema/orgs';
import { canManagePartnerWidePolicies, PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
import { partnerFanoutOrgCondition } from '../services/partnerFanoutOrgs';
import { EVENT_TYPES } from '../services/eventBus';
import { storedOutboundFailureText } from '../services/outboundFailureMessage';

import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
import { buildWebhookTestData } from '../services/webhookPayload/testPayload';
export const webhookRoutes = new Hono();

type ApiWebhookStatus = 'active' | 'paused' | 'failed';
type DbWebhookStatus = 'active' | 'disabled' | 'error';
type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed' | 'retrying' | 'scheduled';

type WebhookHeaders = Array<{ key: string; value: unknown }>;

type RouteAuth = {
  scope: 'organization' | 'partner' | 'system';
  partnerId: string | null;
  partnerOrgAccess?: 'all' | 'selected';
  orgId: string | null;
  accessibleOrgIds: string[] | null;
  allowedSiteIds?: string[];
  canAccessOrg: (orgId: string) => boolean;
  user: { id: string; email?: string };
};

function getPagination(query: { page?: string; limit?: string }) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

function mapApiStatusToDb(status: ApiWebhookStatus): DbWebhookStatus {
  if (status === 'paused') return 'disabled';
  if (status === 'failed') return 'error';
  return 'active';
}

function mapDbStatusToApi(status: DbWebhookStatus): ApiWebhookStatus {
  if (status === 'disabled') return 'paused';
  if (status === 'error') return 'failed';
  return 'active';
}

function normalizeHeaders(headers: unknown): WebhookHeaders {
  if (!headers) return [];

  if (Array.isArray(headers)) {
    return headers
      .filter((entry): entry is { key: string; value: unknown } => {
        return Boolean(entry)
          && typeof entry === 'object'
          && typeof (entry as { key?: unknown }).key === 'string'
          && 'value' in entry;
      })
      .map((entry) => ({
        key: entry.key,
        value: entry.value
      }));
  }

  if (typeof headers === 'object') {
    return Object.entries(headers as Record<string, unknown>)
      .filter((entry): entry is [string, string] => entry[0].length > 0 && typeof entry[1] === 'string')
      .map(([key, value]) => ({ key, value }));
  }

  return [];
}

function headersToRecord(headers: unknown): Record<string, string> {
  const headerRecord = normalizeHeaders(headers).reduce<Record<string, string>>((acc, header) => {
    if (typeof header.value === 'string') {
      acc[header.key] = header.value;
    }
    return acc;
  }, {});
  return sanitizeOutboundHeaders(headerRecord);
}

// The delivery URL can embed credentials (basic-auth userinfo, signed query
// tokens), so it is encrypted at rest via the encryptedColumnRegistry. Decrypt
// it only for internal delivery use; legacy plaintext rows pass through
// unchanged (decryptForColumn is a no-op for non-encrypted values).
function decryptWebhookUrl(webhook: typeof webhooksTable.$inferSelect): string {
  try {
    return decryptForColumn('webhooks', 'url', webhook.url) ?? webhook.url;
  } catch (error) {
    console.error(`[webhooks] Failed to decrypt url for webhook ${webhook.id}:`, error);
    return webhook.url;
  }
}

export function toWorkerWebhookConfig(webhook: typeof webhooksTable.$inferSelect): WorkerWebhookConfig {
  const retryPolicy = (webhook.retryPolicy ?? undefined) as WorkerWebhookConfig['retryPolicy'];
  let secret: string | undefined;
  if (webhook.secret) {
    try {
      secret = decryptForColumn('webhooks', 'secret', webhook.secret) ?? undefined;
    } catch (error) {
      console.error(`[webhooks] Failed to decrypt secret for webhook ${webhook.id}:`, error);
      secret = undefined;
    }
  }

  return {
    id: webhook.id,
    orgId: webhook.orgId,
    partnerId: webhook.partnerId ?? null,
    name: webhook.name,
    url: decryptWebhookUrl(webhook),
    secret,
    events: webhook.events ?? [],
    headers: headersToRecord(decryptWebhookHeaders(webhook.headers)),
    retryPolicy
  };
}

// #9652: "Bearer token" authentication is an `Authorization: Bearer <token>`
// custom header, stored in the encrypted `headers` column like any other
// header (no separate column). The delivery worker already sends custom
// headers, and GET responses already redact every header value, so the token
// is encrypted at rest and never returned.
type WebhookAuthType = 'bearer' | 'hmac' | 'none';

const UNSUPPORTED_AUTH_FIELD_MESSAGE =
  'Not supported: set bearer authentication as an `Authorization: Bearer <token>` entry in `headers`';
const AUTH_REQUIRED_MESSAGE =
  'A webhook needs a signing secret or an `Authorization: Bearer <token>` header';

function isAuthorizationKey(key: string): boolean {
  return key.trim().toLowerCase() === 'authorization';
}

// True when a header list holds an `Authorization: Bearer <token>` value.
// Takes request (plaintext) or stored (encrypted) headers: plaintext values
// pass through decryption unchanged. Only a bearer value counts, so every
// webhook the API accepts without a signing secret is one the form can show
// and edit (its two choices are HMAC and Bearer). Headers that cannot be
// decrypted count as absent: the row still lists, without claiming bearer.
function hasBearerAuthorizationHeader(headers: unknown, webhookId?: string): boolean {
  let normalized: WebhookHeaders;
  try {
    normalized = normalizeHeaders(decryptWebhookHeaders(headers));
  } catch (error) {
    console.error(`[webhooks] Failed to decrypt headers for webhook ${webhookId ?? '(new)'}:`, error);
    return false;
  }
  return normalized.some(
    (header) => isAuthorizationKey(header.key)
      && typeof header.value === 'string'
      && /^bearer\s+\S/i.test(header.value)
  );
}

// A bearer Authorization header wins over a stored signing secret: the form
// shows one authentication choice, and a receiver configured for bearer auth
// ignores the extra signature headers.
function webhookAuthType(webhook: typeof webhooksTable.$inferSelect): WebhookAuthType {
  if (hasBearerAuthorizationHeader(webhook.headers, webhook.id)) return 'bearer';
  return webhook.secret ? 'hmac' : 'none';
}

function sanitizeWebhook(webhook: typeof webhooksTable.$inferSelect) {
  // Never return credentials embedded in the delivery URL (basic-auth userinfo,
  // signed query tokens). redactUrlForLogs strips username/password/query/hash
  // while keeping scheme+host+path so the URL stays recognizable and editable.
  const decryptedUrl = decryptWebhookUrl(webhook);
  return {
    id: webhook.id,
    orgId: webhook.orgId,
    partnerId: webhook.partnerId ?? null,
    ownerScope: webhook.partnerId ? 'partner' : 'organization',
    name: webhook.name,
    url: redactUrlForLogs(decryptedUrl),
    events: webhook.events ?? [],
    payloadVersion: webhook.payloadVersion,
    // Normalise BEFORE redacting: the legacy record shape filters out
    // non-string values, so redacting first turned every legacy header into a
    // marker object and dropped it — the edit form then saved `headers: []`
    // and wiped the stored credentials (#6767).
    headers: redactWebhookHeaders(normalizeHeaders(webhook.headers)) as WebhookHeaders,
    status: mapDbStatusToApi(webhook.status as DbWebhookStatus),
    createdBy: webhook.createdBy,
    createdAt: webhook.createdAt,
    updatedAt: webhook.updatedAt,
    lastDeliveryAt: webhook.lastDeliveryAt,
    successCount: webhook.successCount ?? 0,
    failureCount: webhook.failureCount ?? 0,
    hasSecret: Boolean(webhook.secret),
    authType: webhookAuthType(webhook)
  };
}

function mapDelivery(
  delivery: typeof webhookDeliveries.$inferSelect
) {
  return {
    id: delivery.id,
    webhookId: delivery.webhookId,
    orgId: delivery.orgId,
    status: delivery.status as WebhookDeliveryStatus,
    event: delivery.eventType,
    eventId: delivery.eventId,
    payload: delivery.payload,
    responseStatus: delivery.responseStatus,
    responseBody: delivery.responseBody,
    attempt: delivery.attempts,
    nextAttemptAt: delivery.nextRetryAt,
    createdAt: delivery.createdAt,
    deliveredAt: delivery.deliveredAt
  };
}

// Delivery history rows carry status, timing and the failure reason. The
// event payload and the receiver's response body stay out of the list: the
// web UI renders neither (WebhookDeliveryHistory.normalizeDelivery reads id,
// createdAt, event, status, responseStatus, attempt, errorMessage), and they
// are not fetched from the db.
//
// `errorMessage` is the short operator-facing reason the delivery worker
// stores: an HTTP status with a trimmed, credential-masked body summary, a
// transport failure named by its kind ("the connection was refused", no
// address or port, #12851), an address-policy refusal, or fixed recovery text.
// A row written before #12851 can hold the raw socket text, with addresses;
// `storedOutboundFailureText` reduces that to its kind on the way out.
const deliverySummaryColumns = {
  id: webhookDeliveries.id,
  webhookId: webhookDeliveries.webhookId,
  orgId: webhookDeliveries.orgId,
  status: webhookDeliveries.status,
  eventType: webhookDeliveries.eventType,
  eventId: webhookDeliveries.eventId,
  responseStatus: webhookDeliveries.responseStatus,
  attempts: webhookDeliveries.attempts,
  errorMessage: webhookDeliveries.errorMessage,
  nextRetryAt: webhookDeliveries.nextRetryAt,
  createdAt: webhookDeliveries.createdAt,
  deliveredAt: webhookDeliveries.deliveredAt
};

type WebhookDeliverySummaryRow = Pick<
  typeof webhookDeliveries.$inferSelect,
  keyof typeof deliverySummaryColumns
>;

function mapDeliverySummary(delivery: WebhookDeliverySummaryRow) {
  return {
    id: delivery.id,
    webhookId: delivery.webhookId,
    orgId: delivery.orgId,
    status: delivery.status as WebhookDeliveryStatus,
    event: delivery.eventType,
    eventId: delivery.eventId,
    responseStatus: delivery.responseStatus,
    attempt: delivery.attempts,
    errorMessage: storedOutboundFailureText(delivery.errorMessage),
    nextAttemptAt: delivery.nextRetryAt,
    createdAt: delivery.createdAt,
    deliveredAt: delivery.deliveredAt
  };
}

async function getWebhookWithOwnerCheck(webhookId: string, auth: RouteAuth) {
  const [webhook] = await db
    .select()
    .from(webhooksTable)
    .where(eq(webhooksTable.id, webhookId))
    .limit(1);

  if (!webhook) {
    return null;
  }

  if (webhook.partnerId) {
    if (auth.scope !== 'system' && !(
      auth.scope === 'partner'
      && webhook.partnerId === auth.partnerId
      && canManagePartnerWidePolicies(auth)
    )) return null;
  } else if (!webhook.orgId || !auth.canAccessOrg(webhook.orgId)) {
    return null;
  }

  return webhook;
}

function auditOwnerDetails(webhook: typeof webhooksTable.$inferSelect) {
  return {
    ownerScope: webhook.partnerId ? 'partner' : 'organization',
    partnerId: webhook.partnerId ?? null,
  };
}

async function getDeliveryStats(webhookId: string) {
  const [counts, lastDelivered] = await Promise.all([
    db
      .select({
        status: webhookDeliveries.status,
        count: sql<number>`count(*)::int`
      })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.webhookId, webhookId))
      .groupBy(webhookDeliveries.status),
    db
      .select({ deliveredAt: webhookDeliveries.deliveredAt })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.webhookId, webhookId),
          eq(webhookDeliveries.status, 'delivered')
        )
      )
      .orderBy(desc(webhookDeliveries.deliveredAt))
      .limit(1)
  ]);

  const stats: Record<WebhookDeliveryStatus, number> = {
    pending: 0,
    delivered: 0,
    failed: 0,
    retrying: 0,
    scheduled: 0
  };

  for (const row of counts) {
    stats[row.status as WebhookDeliveryStatus] = Number(row.count ?? 0);
  }

  const total = stats.pending + stats.delivered + stats.failed + stats.retrying + stats.scheduled;

  return {
    total,
    ...stats,
    lastDeliveredAt: lastDelivered[0]?.deliveredAt ?? null
  };
}

// ============================================
// Validation schemas
// ============================================

const listWebhooksSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  ownerScope: z.enum(['organization', 'partner']).optional(),
  status: z.enum(['active', 'paused', 'failed']).optional()
});

const customHeadersSchema = z.array(z.object({ key: z.string().min(1), value: z.string() })).superRefine((headers, ctx) => {
  const errors = getOutboundHeaderValidationErrors(headers);
  for (const error of errors) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
  }
});

// The web form used to send `auth` / `bearerToken`, which zod stripped, so a
// bearer webhook saved as HMAC without an error (#9652). Declare them only to
// reject them with a pointer to the header that does the job.
const unsupportedAuthFields = {
  auth: z.unknown().optional(),
  bearerToken: z.unknown().optional(),
};

function rejectUnsupportedAuthFields(
  value: { auth?: unknown; bearerToken?: unknown },
  ctx: z.RefinementCtx
) {
  for (const field of ['auth', 'bearerToken'] as const) {
    if (value[field] !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: UNSUPPORTED_AUTH_FIELD_MESSAGE });
    }
  }
}

// Registered event names. The webhook-delivery subscriber listens on `*`
// (services/eventSubscribers.ts). Registration alone does not guarantee that
// a publisher exists.
const PUBLISHED_EVENT_TYPES: ReadonlySet<string> = new Set<string>(Object.values(EVENT_TYPES));

// Registered names known to have no publisher. Empty since alert.escalated
// gained one (#10565). Add a name here only together with the web form's
// NEVER_DELIVERED_EVENTS, and remove it in the same PR that adds a publisher.
export const NEVER_PUBLISHED_EVENT_TYPES: ReadonlySet<string> = new Set([]);

// Names that were offered for subscription but are not what the bus publishes.
// The web form offered `alert.created` while alerts publish `alert.triggered`
// (#9651); stored rows were rewritten by
// 2027-01-02-180500-webhook-alert-created-event-rename.sql, and old API
// clients that still send the legacy name get it rewritten here.
const LEGACY_EVENT_ALIASES: Readonly<Record<string, string>> = {
  'alert.created': 'alert.triggered',
};

const webhookEventsSchema = z
  .array(z.string().min(1))
  .min(1)
  .transform((events) => [...new Set(events.map((event) => LEGACY_EVENT_ALIASES[event] ?? event))])
  .superRefine((events, ctx) => {
    for (const event of events.filter((event) => NEVER_PUBLISHED_EVENT_TYPES.has(event))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${event} is never sent by Breeze; a webhook subscribed to it would never fire`,
      });
    }
    const unknown = events.filter((event) => event !== '*' && !PUBLISHED_EVENT_TYPES.has(event));
    if (unknown.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Unknown webhook event type(s): ${unknown.join(', ')}`,
      });
    }
  });

const createWebhookSchema = z.object({
  ownerScope: z.enum(['organization', 'partner']).optional(),
  partnerId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  name: z.string().min(1).max(255),
  url: z.string().url(),
  // Optional when `headers` carries an `Authorization: Bearer` header; the
  // handler requires one or the other.
  secret: z.string().min(1).max(255).optional(),
  events: webhookEventsSchema,
  payloadVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  headers: customHeadersSchema.optional().default([]),
  status: z.enum(['active', 'paused']).optional(),
  ...unsupportedAuthFields
}).superRefine(rejectUnsupportedAuthFields);

const updateWebhookSchema = z.object({
  ownerScope: z.unknown().optional(),
  partnerId: z.unknown().optional(),
  orgId: z.unknown().optional(),
  name: z.string().min(1).max(255).optional(),
  url: z.string().url().optional(),
  // `null` removes the signing secret (switching to bearer auth).
  secret: z.string().min(1).max(255).nullable().optional(),
  events: webhookEventsSchema.optional(),
  payloadVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  headers: customHeadersSchema.optional(),
  status: z.enum(['active', 'paused', 'failed']).optional(),
  ...unsupportedAuthFields
}).superRefine(rejectUnsupportedAuthFields).superRefine((value, ctx) => {
  // Preserve unknown-key stripping for existing clients, but never silently
  // accept an attempted ownership change.
  for (const field of ['ownerScope', 'partnerId', 'orgId'] as const) {
    if (Object.prototype.hasOwnProperty.call(value, field)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: 'Webhook ownership cannot be changed after creation',
      });
    }
  }
});

const listDeliveriesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  status: z.enum(['pending', 'delivered', 'failed', 'retrying', 'scheduled']).optional()
});

const testWebhookSchema = z.object({
  event: z.string().min(1).optional(),
  payload: z.record(z.string(), z.unknown()).optional()
});

// ============================================
// Routes
// ============================================

const webhookIdParamSchema = z.object({ id: z.string().guid() });
const webhookRetryParamSchema = z.object({ id: z.string().guid(), deliveryId: z.string().guid() });

// NOTE: do NOT use `webhookRoutes.use('*', authMiddleware)` here. This router is
// mounted at `/webhooks`, but the public, signature-gated `/webhooks/tickets`
// (inbound email) and `/webhooks/stripe` (Stripe Connect) routers mount under the
// same prefix. Hono flattens `.route()` mounts, so a `/webhooks/*` wildcard would
// blanket those nested public paths with session auth and 401 them before their
// HMAC/signature handlers run (issue #2053). Lead each route below with
// `authMiddleware` per-route instead — the inline-per-route pattern in
// invoices/settings.ts. (externalServices.ts scopes auth the same anti-wildcard
// way but via path-targeted `.use('/billing/portal', authMiddleware)` rather than
// inline-leading, so it's the principle, not the exact form, to copy.)

// GET /webhooks - List webhooks for org (paginated, filtered by status)
webhookRoutes.get(
  '/',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.WEBHOOKS_READ.resource, PERMISSIONS.WEBHOOKS_READ.action),
  zValidator('query', listWebhooksSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    const conditions: SQL[] = [];

    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ error: 'Organization context required' }, 403);
      }
      conditions.push(eq(webhooksTable.orgId, auth.orgId));
    } else if (auth.scope === 'partner') {
      const partnerCondition = auth.partnerId && canManagePartnerWidePolicies(auth)
        ? and(isNull(webhooksTable.orgId), eq(webhooksTable.partnerId, auth.partnerId))
        : undefined;
      if (query.orgId) {
        if (!auth.canAccessOrg(query.orgId)) {
          return c.json({ error: 'Access to this organization denied' }, 403);
        }
        conditions.push(or(eq(webhooksTable.orgId, query.orgId), partnerCondition)!);
      } else {
        const orgIds = auth.accessibleOrgIds ?? [];
        if (orgIds.length === 0 && !partnerCondition) {
          return c.json({
            data: [],
            pagination: { page, limit, total: 0 }
          });
        }
        conditions.push(or(
          orgIds.length > 0 ? inArray(webhooksTable.orgId, orgIds) : undefined,
          partnerCondition,
        )!);
      }
    } else if (query.orgId) {
      conditions.push(eq(webhooksTable.orgId, query.orgId));
    }

    if (query.ownerScope) {
      conditions.push(query.ownerScope === 'partner'
        ? isNull(webhooksTable.orgId)
        : isNull(webhooksTable.partnerId));
    }

    if (query.status) {
      conditions.push(eq(webhooksTable.status, mapApiStatusToDb(query.status)));
    }

    const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

    const [countResult, webhookRows] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(webhooksTable)
        .where(whereCondition),
      db
        .select()
        .from(webhooksTable)
        .where(whereCondition)
        .orderBy(desc(webhooksTable.createdAt), desc(webhooksTable.id))
        .limit(limit)
        .offset(offset)
    ]);

    return c.json({
      data: webhookRows.map((webhook) => sanitizeWebhook(webhook)),
      pagination: {
        page,
        limit,
        total: Number(countResult[0]?.count ?? 0)
      }
    });
  }
);

// POST /webhooks - Create webhook
webhookRoutes.post(
  '/',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('json', createWebhookSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const data = c.req.valid('json');

    let orgId: string | null = data.orgId ?? null;
    let partnerId: string | null = null;
    if (data.ownerScope === 'partner') {
      if ((auth.scope !== 'partner' && auth.scope !== 'system') || !canManagePartnerWidePolicies(auth)) {
        return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      }
      if (data.orgId !== undefined) {
        return c.json({ error: 'orgId cannot be supplied for a partner-owned webhook' }, 400);
      }
      partnerId = auth.scope === 'system' ? data.partnerId ?? null : auth.partnerId;
      if (!partnerId) return c.json({ error: 'partnerId is required for a partner-owned webhook' }, 400);
      orgId = null;
    } else {
      if (auth.scope === 'organization') {
        if (!auth.orgId) return c.json({ error: 'Organization context required' }, 403);
        orgId = auth.orgId;
      } else if (auth.scope === 'partner') {
        if (!orgId) {
          const singleOrg = auth.accessibleOrgIds?.[0];
          if (auth.accessibleOrgIds?.length === 1 && singleOrg) orgId = singleOrg;
          else return c.json({ error: 'orgId is required when partner has multiple organizations' }, 400);
        }
        if (!auth.canAccessOrg(orgId)) return c.json({ error: 'Access to this organization denied' }, 403);
      } else if (!orgId) return c.json({ error: 'orgId is required' }, 400);
      // Neither Breeze-managed org is a target: canAccessOrg is true for the
      // holding org under system scope, and the Quick Support org is in every
      // partner member's accessible set.
      const managedOrg = await managedOrgRefusal(orgId);
      if (managedOrg) return c.json(managedOrg, 409);
    }

    if (!data.secret && !hasBearerAuthorizationHeader(data.headers)) {
      return c.json({ error: AUTH_REQUIRED_MESSAGE }, 400);
    }

    const urlErrors = await validateWebhookUrlSafetyWithDns(data.url);
    if (urlErrors.length > 0) {
      return c.json({ error: 'Invalid webhook URL', details: urlErrors }, 400);
    }

    const [created] = await db
      .insert(webhooksTable)
      .values({
        orgId,
        partnerId,
        name: data.name,
        url: encryptSecret(data.url) ?? data.url,
        secret: data.secret ? encryptSecret(data.secret) : null,
        events: data.events,
        ...(data.payloadVersion !== undefined ? { payloadVersion: data.payloadVersion } : {}),
        headers: encryptWebhookHeaders(data.headers ?? []),
        status: mapApiStatusToDb(data.status ?? 'active'),
        createdBy: auth.user.id,
        createdAt: new Date(),
        updatedAt: new Date()
      })
      .returning();

    if (!created) {
      return c.json({ error: 'Failed to create webhook' }, 500);
    }

    writeRouteAudit(c, {
      orgId: created.orgId,
      partnerId: created.partnerId ?? undefined,
      action: 'webhook.create',
      resourceType: 'webhook',
      resourceId: created.id,
      resourceName: created.name,
      details: {
        ...auditOwnerDetails(created),
        urlHost: URL.canParse(data.url) ? new URL(data.url).hostname : 'redacted',
        eventCount: created.events?.length ?? 0
      }
    });

    return c.json(sanitizeWebhook(created), 201);
  }
);

// GET /webhooks/:id - Get webhook details including delivery stats
webhookRoutes.get(
  '/:id',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.WEBHOOKS_READ.resource, PERMISSIONS.WEBHOOKS_READ.action),
  zValidator('param', webhookIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    const { id: webhookId } = c.req.valid('param');

    const webhook = await getWebhookWithOwnerCheck(webhookId, auth);
    if (!webhook) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    const stats = await getDeliveryStats(webhook.id);

    return c.json({
      ...sanitizeWebhook(webhook),
      deliveryStats: stats
    });
  }
);

// PATCH /webhooks/:id - Update webhook
webhookRoutes.patch(
  '/:id',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', webhookIdParamSchema),
  zValidator('json', updateWebhookSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id: webhookId } = c.req.valid('param');
    const data = c.req.valid('json');

    if (Object.keys(data).length === 0) {
      return c.json({ error: 'No updates provided' }, 400);
    }

    const webhook = await getWebhookWithOwnerCheck(webhookId, auth);
    if (!webhook) {
      return c.json({ error: 'Webhook not found' }, 404);
    }
    if (webhook.orgId) {
      const managedOrg = await managedOrgRefusal(webhook.orgId);
      if (managedOrg) return c.json(managedOrg, 409);
    }

    // The editor pre-fills the masked URL we returned and re-submits it on save.
    // If the incoming URL is unchanged from the masked form of the stored URL,
    // the user didn't edit it — keep the existing encrypted value (which may
    // carry credentials) instead of overwriting with the credential-stripped
    // form. Mirrors the isMaskedIntegrationSecret no-clobber guard for `secret`.
    const urlUnchanged =
      data.url !== undefined && data.url === redactUrlForLogs(decryptWebhookUrl(webhook));
    const changedOrigin = data.url !== undefined
      && !urlUnchanged
      && urlOriginChanged(decryptWebhookUrl(webhook), data.url);

    if (changedOrigin) {
      const storedHeaders = normalizeHeaders(decryptWebhookHeaders(webhook.headers));
      if (storedHeaders.length > 0 && data.headers === undefined) {
        return c.json({
          error: 'Custom headers must be re-entered or explicitly cleared when changing the webhook origin',
        }, 400);
      }
      if (data.headers?.some((header) => isMaskedIntegrationSecret(header.value))) {
        return c.json({
          error: 'Custom headers must be re-entered or explicitly cleared when changing the webhook origin',
        }, 400);
      }
    }

    if (data.url && !urlUnchanged) {
      const urlErrors = await validateWebhookUrlSafetyWithDns(data.url);
      if (urlErrors.length > 0) {
        return c.json({ error: 'Invalid webhook URL', details: urlErrors }, 400);
      }
    }

    const updatePayload: Omit<Partial<typeof webhooksTable.$inferInsert>, 'approvalGeneration'> & { approvalGeneration?: SQL } = {
      updatedAt: new Date(),
      // Site-ceiling gate contract §3: bump on every PATCH so a queued
      // delivery carrying the OLD generation can tell it has been
      // superseded (edited or disabled) and drop rather than deliver
      // against stale config.
      approvalGeneration: bumpApprovalGeneration(webhooksTable.approvalGeneration),
    };

    if (data.name !== undefined) updatePayload.name = data.name;
    if (data.url !== undefined && !urlUnchanged) {
      updatePayload.url = encryptSecret(data.url) ?? data.url;
    }
    if (data.secret === null) {
      updatePayload.secret = null;
    } else if (data.secret !== undefined && !isMaskedIntegrationSecret(data.secret)) {
      updatePayload.secret = encryptSecret(data.secret);
    }
    if (data.events !== undefined) updatePayload.events = data.events;
    if (data.payloadVersion !== undefined) updatePayload.payloadVersion = data.payloadVersion;
    if (data.headers !== undefined) updatePayload.headers = encryptWebhookHeaders(data.headers, webhook.headers);
    if (data.status !== undefined) updatePayload.status = mapApiStatusToDb(data.status);

    // `secret: null` is how an edit switches to bearer auth, so it must leave
    // a bearer Authorization header in place; otherwise the switch would
    // silently drop all authentication. Clearing headers alone stays allowed
    // (the origin-change flow asks for exactly that).
    if (data.secret === null) {
      const resultingHeaders = 'headers' in updatePayload ? updatePayload.headers : webhook.headers;
      if (!hasBearerAuthorizationHeader(resultingHeaders, webhook.id)) {
        return c.json({ error: AUTH_REQUIRED_MESSAGE }, 400);
      }
    }

    // Bind the endpoint and its outbound headers as one optimistic tuple. DNS
    // validation above may be slow, so do not hold a row lock across it; the
    // expected-state predicates instead make a concurrent URL/header editor
    // lose cleanly rather than attaching one origin's authorization to the
    // other's destination.
    const expectedHeaders = webhook.headers === null
      ? isNull(webhooksTable.headers)
      : eq(webhooksTable.headers, webhook.headers);
    const [updated] = await db
      .update(webhooksTable)
      .set(updatePayload)
      .where(and(
        eq(webhooksTable.id, webhookId),
        eq(webhooksTable.url, webhook.url),
        expectedHeaders,
      ))
      .returning();

    if (!updated) {
      return c.json({ error: 'Webhook changed concurrently; reload and retry' }, 409);
    }

    writeRouteAudit(c, {
      orgId: updated.orgId,
      partnerId: updated.partnerId ?? undefined,
      action: 'webhook.update',
      resourceType: 'webhook',
      resourceId: updated.id,
      resourceName: updated.name,
      details: {
        ...auditOwnerDetails(updated),
        changedFields: Object.keys(data)
      }
    });

    return c.json(sanitizeWebhook(updated));
  }
);

// DELETE /webhooks/:id - Delete webhook
webhookRoutes.delete(
  '/:id',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', webhookIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id: webhookId } = c.req.valid('param');

    const webhook = await getWebhookWithOwnerCheck(webhookId, auth);
    if (!webhook) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    // webhook_deliveries.webhook_id is ON DELETE CASCADE (#4100,
    // 2026-09-29-webhook-deliveries-cascade.sql) — deliveries are removed by
    // Postgres when the webhook row goes, so no explicit pre-delete here.
    await db
      .delete(webhooksTable)
      .where(eq(webhooksTable.id, webhook.id));

    writeRouteAudit(c, {
      orgId: webhook.orgId,
      partnerId: webhook.partnerId ?? undefined,
      action: 'webhook.delete',
      resourceType: 'webhook',
      resourceId: webhook.id,
      resourceName: webhook.name,
      details: auditOwnerDetails(webhook)
    });

    return c.json({ success: true });
  }
);

// GET /webhooks/:id/deliveries - Get delivery history (paginated, filtered by status)
webhookRoutes.get(
  '/:id/deliveries',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.WEBHOOKS_READ.resource, PERMISSIONS.WEBHOOKS_READ.action),
  zValidator('param', webhookIdParamSchema),
  zValidator('query', listDeliveriesSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    const { id: webhookId } = c.req.valid('param');
    const query = c.req.valid('query');
    const { page, limit, offset } = getPagination(query);

    const webhook = await getWebhookWithOwnerCheck(webhookId, auth);
    if (!webhook) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    const conditions: SQL[] = [eq(webhookDeliveries.webhookId, webhook.id)];
    if (query.status) {
      conditions.push(eq(webhookDeliveries.status, query.status));
    }

    const whereCondition = and(...conditions);

    const [countResult, deliveryRows] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(webhookDeliveries)
        .where(whereCondition),
      db
        .select(deliverySummaryColumns)
        .from(webhookDeliveries)
        .where(whereCondition)
        .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
        .limit(limit)
        .offset(offset)
    ]);

    return c.json({
      data: deliveryRows.map((delivery) => mapDeliverySummary(delivery)),
      pagination: {
        page,
        limit,
        total: Number(countResult[0]?.count ?? 0)
      }
    });
  }
);

// POST /webhooks/:id/test - Send test payload to webhook
webhookRoutes.post(
  '/:id/test',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', webhookIdParamSchema),
  zValidator('json', testWebhookSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id: webhookId } = c.req.valid('param');
    const data = c.req.valid('json');

    const webhook = await getWebhookWithOwnerCheck(webhookId, auth);
    if (!webhook) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    // A non-active webhook's delivery would just be dropped by the worker's
    // own generation/status check and recorded as superseded — reject up
    // front with a clear message instead of queueing a job doomed to no-op.
    if (webhook.status !== 'active') {
      return c.json({ error: 'Cannot test a webhook that is not active' }, 409);
    }

    const eventType = data.event ?? 'webhook.test';
    const eventId = webhook.partnerId ? `test-${randomUUID()}` : randomUUID();
    const now = new Date();
    // The data of the chosen event, marked as a test. A type without a sample
    // (and a test without an event) gets the plain message.
    const payload = data.payload ?? buildWebhookTestData({
      eventType,
      version: webhook.payloadVersion === 2 ? 2 : 1,
      partnerOwned: webhook.partnerId !== null,
      now,
    }) ?? {
      message: 'Test webhook from Breeze RMM',
      timestamp: now.toISOString(),
      webhookId: webhook.id
    };

    const [delivery] = await db
      .insert(webhookDeliveries)
      .values({
        webhookId: webhook.id,
        orgId: webhook.orgId,
        eventType,
        eventId,
        payload,
        payloadVersion: webhook.payloadVersion,
        webhookGeneration: webhook.approvalGeneration,
        eventTimestamp: now,
        status: 'pending',
        attempts: 0,
        createdAt: now
      })
      .returning();

    if (!delivery) {
      return c.json({ error: 'Failed to create delivery record' }, 500);
    }

    // A worker must not see the job before this request's delivery row commits.
    runAfterDbContextCommit('webhook.test', () => enqueueWebhookAttempt({
      deliveryId: delivery.id,
      webhookId: webhook.id,
      generation: webhook.approvalGeneration,
      attemptsMade: 0,
    }, new Date()).catch((error) => {
      captureException(error instanceof Error ? error : new Error(String(error)));
      console.error(`[webhooks] enqueue-failed ${JSON.stringify({
        errorId: 'WEBHOOK_DELIVERY_ENQUEUE_FAILED',
        deliveryId: delivery.id,
        webhookId: webhook.id,
      })}`);
    }));

    writeRouteAudit(c, {
      orgId: webhook.orgId,
      partnerId: webhook.partnerId ?? undefined,
      action: 'webhook.test',
      resourceType: 'webhook',
      resourceId: webhook.id,
      resourceName: webhook.name,
      details: {
        ...auditOwnerDetails(webhook),
        deliveryId: delivery.id,
        event: eventType
      }
    });

    return c.json({
      message: 'Test delivery queued',
      delivery: mapDelivery(delivery)
    }, 202);
  }
);

// POST /webhooks/:id/retry/:deliveryId - Retry a failed delivery
webhookRoutes.post(
  '/:id/retry/:deliveryId',
  authMiddleware,
  requireScope('organization', 'partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('param', webhookRetryParamSchema),
  async (c) => {
    const auth = c.get('auth') as RouteAuth;
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const { id: webhookId, deliveryId } = c.req.valid('param');

    const webhook = await getWebhookWithOwnerCheck(webhookId, auth);
    if (!webhook) {
      return c.json({ error: 'Webhook not found' }, 404);
    }

    // Same rationale as /test: a non-active webhook's retry would just be
    // dropped by the worker as superseded — reject up front.
    if (webhook.status !== 'active') {
      return c.json({ error: 'Cannot retry delivery for a webhook that is not active' }, 409);
    }

    const [delivery] = await db
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.webhookId, webhook.id)
        )
      )
      .limit(1);

    if (!delivery) {
      return c.json({ error: 'Delivery not found' }, 404);
    }

    if (delivery.status !== 'failed') {
      return c.json({ error: 'Only failed deliveries can be retried' }, 400);
    }

    if (webhook.partnerId && delivery.orgId !== null) {
      // The parent webhook owner is authorized above. Inactive organizations
      // are absent from request org access, so read only the delivery org's
      // lifecycle in system scope to distinguish inactivity from departure.
      const [org] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db.select({
        partnerId: organizations.partnerId,
        live: sql<boolean>`${partnerFanoutOrgCondition()}`,
      }).from(organizations).where(eq(organizations.id, delivery.orgId!)).limit(1)));
      if (!org || org.partnerId !== webhook.partnerId) {
        return c.json({ error: 'Cannot retry: organization moved to another partner' }, 409);
      }
      if (!org.live) {
        return c.json({ error: 'Cannot retry: organization is not currently active; retry after it is reactivated' }, 409);
      }
    }

    const retryEventId = delivery.orgId === null ? `test-${randomUUID()}` : randomUUID();
    const now = new Date();
    const replayRootEventId = delivery.replayRootEventId ?? delivery.eventId;

    const [retryDelivery] = await db
      .insert(webhookDeliveries)
      .values({
        webhookId: webhook.id,
        orgId: delivery.orgId,
        eventType: delivery.eventType,
        eventId: retryEventId,
        payload: delivery.payload,
        payloadVersion: delivery.payloadVersion,
        webhookGeneration: webhook.approvalGeneration,
        eventTimestamp: now,
        replayRootEventId,
        status: 'pending',
        attempts: 0,
        createdAt: now
      })
      .returning();

    if (!retryDelivery) {
      return c.json({ error: 'Failed to create retry delivery record' }, 500);
    }

    // A worker must not see the job before this request's delivery row commits.
    runAfterDbContextCommit('webhook.retry', () => enqueueWebhookAttempt({
      deliveryId: retryDelivery.id,
      webhookId: webhook.id,
      generation: webhook.approvalGeneration,
      attemptsMade: 0,
    }, new Date()).catch((error) => {
      captureException(error instanceof Error ? error : new Error(String(error)));
      console.error(`[webhooks] enqueue-failed ${JSON.stringify({
        errorId: 'WEBHOOK_DELIVERY_ENQUEUE_FAILED',
        deliveryId: retryDelivery.id,
        webhookId: webhook.id,
      })}`);
    }));

    writeRouteAudit(c, {
      orgId: webhook.orgId,
      partnerId: webhook.partnerId ?? undefined,
      action: 'webhook.retry',
      resourceType: 'webhook',
      resourceId: webhook.id,
      resourceName: webhook.name,
      details: {
        ...auditOwnerDetails(webhook),
        sourceDeliveryId: delivery.id,
        retryDeliveryId: retryDelivery.id
      }
    });

    return c.json({
      message: 'Delivery retry queued',
      delivery: mapDelivery(retryDelivery)
    }, 202);
  }
);
