/**
 * AI Integration & Webhook Tools
 *
 * 3 integration-level MCP tools for querying webhooks, PSA connection status,
 * and testing webhook delivery. Each tool wraps existing DB schema with
 * org-scoped isolation.
 */

import { randomUUID } from 'node:crypto';
import { db, runAfterDbContextCommit } from '../db';
import { pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import {
  webhooks,
  webhookDeliveries,
  psaConnections,
  psaTicketMappings,
} from '../db/schema/integrations';
import { eq, and, or, isNull, isNotNull, desc, sql, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { decryptForColumn } from './secretCrypto';
import { describeEndpointUrl, type EndpointUrlView } from '../utils/endpointDisplay';
import { enqueueWebhookAttempt } from '../jobs/webhookDeliveryQueue';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import { storedOutboundFailureText } from './outboundFailureMessage';
import { captureException } from './sentry';

// webhooks.url is encrypted at rest, and for chat-provider endpoints the PATH
// is what authorizes a post, so AI tools show only the origin plus a short
// fingerprint (see utils/endpointDisplay). Plaintext legacy rows pass through
// decryptForColumn unchanged.
function describeWebhookEndpoint(stored: string): EndpointUrlView {
  let decrypted: string;
  try {
    // Legacy plaintext rows pass through decryptForColumn unchanged (no throw).
    decrypted = decryptForColumn('webhooks', 'url', stored) ?? stored;
  } catch {
    // An encrypted value we cannot decrypt (key/AAD mismatch, corruption). Never
    // fall back to the raw ciphertext; emit a fixed placeholder instead.
    return { url: '[encrypted]', fingerprint: null };
  }
  return describeEndpointUrl(decrypted);
}

/** Partner plumbing stays private to full partner administrators (OD1). */
function webhookOwnerCondition(auth: AuthContext): SQL | undefined {
  if (auth.scope === 'system') return undefined;
  const org = and(isNotNull(webhooks.orgId), auth.orgCondition(webhooks.orgId));
  return auth.scope === 'partner' && auth.partnerId && canManagePartnerWidePolicies(auth)
    ? or(org, and(isNull(webhooks.orgId), eq(webhooks.partnerId, auth.partnerId)))
    : org;
}

function canReadWebhookOwner(auth: AuthContext, row: { partnerId: string | null }): boolean {
  return !row.partnerId || auth.scope === 'system' || (
    auth.scope === 'partner' && row.partnerId === auth.partnerId && canManagePartnerWidePolicies(auth)
  );
}

type IntegrationHandler = (input: Record<string, unknown>, auth: AuthContext) => Promise<string>;

// ============================================
// Helpers
// ============================================

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing */
function safeHandler(toolName: string, fn: IntegrationHandler): IntegrationHandler {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      console.error(`[integrations:${toolName}]`, message, err);
      return JSON.stringify({ error: 'Operation failed. Check server logs for details.' });
    }
  };
}

// ============================================
// Register all integration tools into the aiTools Map
// ============================================

export function registerIntegrationTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. query_webhooks — List webhooks with delivery status
  // ============================================

  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Breeze webhooks, delivery status, success and failure counts, recent delivery history',
    definition: {
      name: 'query_webhooks',
      description:
        'List webhooks with their delivery status, success/failure counts, and recent delivery history.',
      input_schema: {
        type: 'object' as const,
        properties: {
          status: {
            type: 'string',
            enum: ['active', 'disabled', 'error'],
            description: 'Filter by webhook status',
          },
          includeDeliveries: {
            type: 'boolean',
            description:
              'Include last 10 deliveries per webhook (default false)',
          },
          limit: {
            type: 'number',
            description: 'Max results (default 25, max 50)',
          },
        },
        required: [],
      },
    },
    handler: safeHandler('query_webhooks', async (input, auth) => {
      const status = input.status as string | undefined;
      const includeDeliveries = (input.includeDeliveries as boolean) ?? false;
      const limit = Math.min(Math.max((input.limit as number) ?? 25, 1), 50);

      const conditions: SQL[] = [];
      const orgCond = webhookOwnerCondition(auth);
      if (orgCond) conditions.push(orgCond);
      if (status) conditions.push(eq(webhooks.status, status as 'active' | 'disabled' | 'error'));

      const rows = await db
        .select({
          id: webhooks.id,
          orgId: webhooks.orgId,
          partnerId: webhooks.partnerId,
          name: webhooks.name,
          url: webhooks.url,
          status: webhooks.status,
          events: webhooks.events,
          successCount: webhooks.successCount,
          failureCount: webhooks.failureCount,
          lastDeliveryAt: webhooks.lastDeliveryAt,
          lastSuccessAt: webhooks.lastSuccessAt,
          createdAt: webhooks.createdAt,
        })
        .from(webhooks)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(webhooks.createdAt))
        .limit(limit);

      const maskedRows = rows.filter(row => canReadWebhookOwner(auth, row)).map((row) => {
        const endpoint = describeWebhookEndpoint(row.url);
        return { ...row, url: endpoint.url, urlFingerprint: endpoint.fingerprint };
      });

      if (!includeDeliveries) {
        return JSON.stringify({ webhooks: maskedRows, count: maskedRows.length });
      }

      // Fetch last 10 deliveries per webhook
      const webhooksWithDeliveries = await Promise.all(
        maskedRows.map(async (webhook) => {
          const deliveries = await db
            .select({
              id: webhookDeliveries.id,
              eventType: webhookDeliveries.eventType,
              status: webhookDeliveries.status,
              attempts: webhookDeliveries.attempts,
              responseStatus: webhookDeliveries.responseStatus,
              responseTimeMs: webhookDeliveries.responseTimeMs,
              errorMessage: webhookDeliveries.errorMessage,
              createdAt: webhookDeliveries.createdAt,
              deliveredAt: webhookDeliveries.deliveredAt,
            })
            .from(webhookDeliveries)
            .where(eq(webhookDeliveries.webhookId, webhook.id))
            .orderBy(desc(webhookDeliveries.createdAt))
            .limit(10);

          // A row written before #12851 can hold the raw socket text (address,
          // port); the webhooks API reduces it to its kind, so this tool does too.
          return {
            ...webhook,
            recentDeliveries: deliveries.map((delivery) => ({
              ...delivery,
              errorMessage: storedOutboundFailureText(delivery.errorMessage),
            })),
          };
        }),
      );

      return JSON.stringify({ webhooks: webhooksWithDeliveries, count: maskedRows.length });
    }),
  });

  // ============================================
  // 2. query_psa_status — PSA connection status and sync history
  // ============================================

  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'PSA integrations, connection status, sync history and external ticket mappings',
    definition: {
      name: 'query_psa_status',
      description:
        'Get PSA connection status, sync history, and ticket mapping summary.',
      input_schema: {
        type: 'object' as const,
        properties: {
          connectionId: {
            type: 'string',
            description: 'Specific PSA connection UUID (optional — omit to list all)',
          },
          ...pageParamSchema(25, 100),
        },
        required: [],
      },
    },
    handler: safeHandler('query_psa_status', async (input, auth) => {
      const connectionId = input.connectionId as string | undefined;
      // A-W05 (5c, the survey-miss follow-up): PSA connections are naturally
      // few per org/partner, but the tool had no `limit` at all.
      const page = readPageArgs('query_psa_status', input, { defaultLimit: 25, maxLimit: 100 });
      if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
      const { limit, offset, fingerprint } = page;

      const conditions: SQL[] = [];
      // Dual-axis (epic #2135): psa_connections is org-owned OR partner-wide.
      // A bare orgCondition() is an eq/IN on org_id, which NULL never matches,
      // so partner-wide connections were invisible to this tool — including to
      // the very partner admin whose PSA it is. Partner arm gated on partner
      // scope: an org token carries a partnerId but never passes
      // breeze_has_partner_access, so RLS would return nothing anyway.
      const orgCond = auth.orgCondition(psaConnections.orgId);
      if (orgCond) {
        conditions.push(
          auth.scope === 'partner' && auth.partnerId
            ? sql`(${orgCond} OR (${psaConnections.orgId} IS NULL AND ${psaConnections.partnerId} = ${auth.partnerId}))`
            : orgCond
        );
      }
      if (connectionId) conditions.push(eq(psaConnections.id, connectionId));

      // A single-connection lookup needs no page bound at all (there is at
      // most one row); the list form over-fetches by one for hasMore.
      const baseQuery = db
        .select({
          id: psaConnections.id,
          provider: psaConnections.provider,
          name: psaConnections.name,
          // 'partner' => the MSP's own PSA, shared across every org.
          ownerScope: sql<'organization' | 'partner'>`CASE WHEN ${psaConnections.partnerId} IS NOT NULL THEN 'partner' ELSE 'organization' END`,
          enabled: psaConnections.enabled,
          lastSyncAt: psaConnections.lastSyncAt,
          lastSyncStatus: psaConnections.lastSyncStatus,
          lastSyncError: psaConnections.lastSyncError,
          createdAt: psaConnections.createdAt,
        })
        .from(psaConnections)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(psaConnections.createdAt), desc(psaConnections.id));
      const rows = connectionId ? await baseQuery : await baseQuery.limit(limit + 1).offset(offset);

      // If a specific connection was requested, also count ticket mappings
      if (connectionId && rows.length > 0) {
        const [ticketCount] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(psaTicketMappings)
          .where(eq(psaTicketMappings.connectionId, rows[0]!.id));

        return JSON.stringify({
          connection: rows[0],
          ticketMappingCount: ticketCount?.count ?? 0,
        });
      }

      const envelope = pageEnvelope({ key: 'connections', items: rows, limit, offset, fingerprint });
      return JSON.stringify({ ...envelope, count: envelope.showing });
    }),
  });

  // ============================================
  // 3. test_webhook — Send a test delivery to verify connectivity
  // ============================================

  registerTool({
    // Sends a real outbound POST (mutates), and its route
    // (POST /webhooks/:id/test) carries requireMfa() on top of
    // organizations:write. Per the MFA rule in aiGuardrails.ts ("MFA — what
    // substitutes for the routes' requireMfa()"), a tool mirroring a mutating
    // requireMfa() route is tier 3. Paired with TIER3_SUPERVISED_TOOLS in
    // aiGuardrails.ts so TOOL_TIERS-equivalent resolution (getToolTier) and
    // approval-scope resolution move together.
    tier: 3,
    domain: 'integrations',
    searchHint: 'Breeze webhook connectivity: send a test delivery to an endpoint',
    definition: {
      name: 'test_webhook',
      description:
        'Send a test delivery to a webhook endpoint to verify connectivity.',
      input_schema: {
        type: 'object' as const,
        properties: {
          webhookId: {
            type: 'string',
            description: 'UUID of the webhook to test',
          },
        },
        required: ['webhookId'],
      },
    },
    handler: safeHandler('test_webhook', async (input, auth) => {
      if (!canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }
      const webhookId = input.webhookId as string;

      // Scope the lookup before creating a delivery so cross-org ids cannot send.
      const conditions: SQL[] = [eq(webhooks.id, webhookId)];
      const orgCond = webhookOwnerCondition(auth);
      if (orgCond) conditions.push(orgCond);

      const [webhook] = await db
        .select()
        .from(webhooks)
        .where(and(...conditions))
        .limit(1);

      if (!webhook || !canReadWebhookOwner(auth, webhook)) {
        return JSON.stringify({ error: 'Webhook not found or access denied' });
      }

      // Insert a test delivery record
      const eventType = 'test';
      const eventId = `test-${webhook.partnerId ? randomUUID() : Date.now()}`;
      const now = new Date();
      const payload = { test: true, timestamp: now.toISOString() };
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
        })
        .returning({ id: webhookDeliveries.id, createdAt: webhookDeliveries.createdAt });

      if (!delivery) return JSON.stringify({ error: 'Failed to create test delivery record' });

      // The worker must read the committed row; recovery can re-drive it if Redis is down.
      runAfterDbContextCommit('ai.test_webhook', () => enqueueWebhookAttempt({
        deliveryId: delivery.id,
        webhookId: webhook.id,
        generation: webhook.approvalGeneration,
        attemptsMade: 0,
      }, new Date()).catch((error) => {
        captureException(error instanceof Error ? error : new Error(String(error)));
        console.error(`[integrations:test_webhook] enqueue-failed ${JSON.stringify({
          errorId: 'WEBHOOK_DELIVERY_ENQUEUE_FAILED',
          deliveryId: delivery.id,
          webhookId: webhook.id,
        })}`);
      }));

      const endpoint = describeWebhookEndpoint(webhook.url);
      return JSON.stringify({
        success: true,
        message: `Test delivery queued for webhook "${webhook.name}"`,
        deliveryId: delivery.id,
        webhookId: webhook.id,
        webhookUrl: endpoint.url,
        webhookUrlFingerprint: endpoint.fingerprint,
        createdAt: delivery.createdAt,
      });
    }),
  });
}
