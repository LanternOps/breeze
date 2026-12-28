import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, ilike, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import * as dbModule from '../db';
import { db } from '../db';
import {
  devices,
  huntressAgents,
  huntressIncidents,
  huntressIntegrations,
  huntressOrgMappings,
  organizations,
} from '../db/schema';
import { authMiddleware, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import {
  findHuntressIntegrationByAccount,
  ingestHuntressWebhookPayload,
  scheduleHuntressSync,
} from '../jobs/huntressSync';
import { extractHuntressWebhookAccountId } from '../services/huntressClient';
import { verifyHuntressWebhookRequest } from '../services/huntressWebhookSignature';
import { reserveHuntressWebhookMessage } from '../services/huntressWebhookReplay';
import { getRedis } from '../services/redis';
import { getTrustedClientIp, rateLimitIpKey } from '../services/clientIp';
import { rateLimiter } from '../services/rate-limit';
import { ensureBuiltinPackage } from '../services/builtinDeploymentPackages';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { writeRouteAudit } from '../services/auditEvents';
import { PERMISSIONS, canAccessSite, type UserPermissions } from '../services/permissions';
import { captureException } from '../services/sentry';
import { escapeLike } from '../utils/sql';
import { offlineStatusSqlList, resolvedStatusSqlList } from '../services/huntressConstants';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  PartnerWideWriteDeniedError,
} from '../services/partnerWideAccess';
import { UUID_REGEX } from '../utils/uuid';
import {
  activeIntegrationIds,
  disconnectHuntressIntegration,
  findReconnectableHuntressIntegration,
  writeOrActiveIndexConflict,
} from '../services/securityIntegrationDisconnect';

const HUNTRESS_DISCONNECTED_DURING_SAVE =
  'Huntress was disconnected while this change was being saved. Connect it again to make changes.';
const HUNTRESS_CONNECTED_CONCURRENTLY =
  'Huntress was connected by another request at the same time. Reload to see the saved integration.';

import { managedOrgRefusalForType } from '../services/unassignedPool/protectedOrg';
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (typeof dbModule.withSystemDbAccessContext !== 'function') {
    console.error('[huntress] withSystemDbAccessContext is not available — webhook DB queries may fail');
    throw new Error('System DB access context is not available');
  }
  return dbModule.withSystemDbAccessContext(fn);
};

export const huntressRoutes = new Hono();

type RouteAuth = Pick<AuthContext, 'scope' | 'partnerId' | 'orgId' | 'partnerOrgAccess' | 'accessibleOrgIds' | 'canAccessOrg'>;

function resolveOrgId(
  auth: RouteAuth,
  requestedOrgId?: string
): { orgId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'organization') {
    if (!auth.orgId) return { error: 'Organization context required', status: 403 };
    if (requestedOrgId && requestedOrgId !== auth.orgId) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: auth.orgId };
  }

  if (requestedOrgId) {
    if (!auth.canAccessOrg(requestedOrgId)) {
      return { error: 'Access to this organization denied', status: 403 };
    }
    return { orgId: requestedOrgId };
  }

  if (auth.orgId) return { orgId: auth.orgId };
  const orgIds = auth.accessibleOrgIds ?? [];
  if (orgIds.length === 1 && orgIds[0]) {
    return { orgId: orgIds[0] };
  }
  return { error: 'orgId is required for this scope', status: 400 };
}

function requestedOrgId(c: { req: { query: (key: string) => string | undefined } }): string | undefined {
  return c.req.query('orgId');
}

function requestedPartnerId(c: { req: { query: (key: string) => string | undefined } }): string | undefined {
  return c.req.query('partnerId');
}

function resolvePartnerId(
  auth: RouteAuth,
  requested?: string
): { partnerId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'partner') {
    if (!auth.partnerId) return { error: 'Partner context required', status: 403 };
    if (requested && requested !== auth.partnerId) return { error: 'Access to this partner denied', status: 403 };
    return { partnerId: auth.partnerId };
  }

  if (auth.scope === 'organization') {
    if (!auth.partnerId) return { error: 'Partner context required', status: 403 };
    if (requested && requested !== auth.partnerId) return { error: 'Access to this partner denied', status: 403 };
    return { partnerId: auth.partnerId };
  }

  if (!requested) return { error: 'partnerId is required for system scope', status: 400 };
  return { partnerId: requested };
}

function requirePartnerManager(auth: RouteAuth, requested?: string): { partnerId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'organization') {
    return { error: 'Huntress credentials and mappings are managed at partner scope', status: 403 };
  }
  if (!canManagePartnerWidePolicies(auth)) {
    return { error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, status: 403 };
  }
  return resolvePartnerId(auth, requested);
}

const upsertIntegrationSchema = z.object({
  partnerId: z.string().guid().optional(),
  name: z.string().min(1).max(200),
  apiKey: z.string().min(1).max(5000).optional(),
  accountId: z.string().min(1).max(120).optional(),
  // Deployment Account Key (installer URL + /ACCT_KEY) — distinct from accountId.
  accountKey: z.string().min(1).max(200).optional(),
  apiBaseUrl: z.string().url().max(300).optional().refine(
    (url) => {
      if (!url) return true;
      try {
        const parsed = new URL(url);
        return parsed.protocol === 'https:' && parsed.hostname.endsWith('.huntress.io');
      } catch { return false; }
    },
    { message: 'apiBaseUrl must be a valid HTTPS Huntress API URL (*.huntress.io)' }
  ),
  webhookSecret: z.string().min(1).max(5000).optional(),
  isActive: z.boolean().optional(),
});

const syncSchema = z.object({
  partnerId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
});

const statusQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
});

const organizationsQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
});

const organizationMapSchema = z.object({
  integrationId: z.string().guid(),
  huntressOrgId: z.string().min(1).max(128),
  orgId: z.string().guid().nullable(),
});

const listIncidentsQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
  status: z.string().max(30).optional(),
  severity: z.string().max(20).optional(),
  deviceId: z.string().guid().optional(),
  search: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

async function resolveWebhookIntegration(params: {
  integrationId: string | null;
  accountId: string | null;
}): Promise<
  | {
    id: string;
    partnerId: string;
    accountId: string | null;
    webhookSecretEncrypted: string | null;
    isActive: boolean;
  }
  | { error: string; status: 404 | 409; reason: 'not_found' | 'account_mismatch' | 'ambiguous' }
> {
  if (params.integrationId) {
    const row = await runWithSystemDbAccess(async () => {
      const [row] = await db
        .select({
          id: huntressIntegrations.id,
          partnerId: huntressIntegrations.partnerId,
          accountId: huntressIntegrations.accountId,
          webhookSecretEncrypted: huntressIntegrations.webhookSecretEncrypted,
          isActive: huntressIntegrations.isActive,
        })
        .from(huntressIntegrations)
        .where(eq(huntressIntegrations.id, params.integrationId!))
        .limit(1);
      return row ?? null;
    });
    if (!row || !row.isActive) {
      return { error: 'No active Huntress integration found for webhook payload', status: 404, reason: 'not_found' };
    }
    if (row.accountId && params.accountId && row.accountId !== params.accountId) {
      return { error: 'Webhook account does not match the selected Huntress integration', status: 409, reason: 'account_mismatch' };
    }
    return row;
  }

  if (!params.accountId) {
    return { error: 'No active Huntress integration found for webhook payload', status: 404, reason: 'not_found' };
  }
  const lookup = await findHuntressIntegrationByAccount(params.accountId);
  if (lookup.status === 'none') {
    return { error: 'No active Huntress integration found for webhook payload', status: 404, reason: 'not_found' };
  }
  if (lookup.status === 'ambiguous') {
    return {
      error: 'Multiple active Huntress integrations match this account. Provide integrationId in the query string or x-huntress-integration-id header.',
      status: 409,
      reason: 'ambiguous',
    };
  }
  return { ...lookup.integration, isActive: true };
}

/**
 * A Huntress "Send Test" delivery, recognised from the SIGNED body only.
 * The `webhook-test` header Svix adds is outside the signature, so it is
 * never consulted: honouring it would let anyone who can add a header turn a
 * genuine signed event into a silently dropped "test".
 */
function isHuntressTestDelivery(payload: unknown): boolean {
  return Boolean(
    payload
    && typeof payload === 'object'
    && (payload as Record<string, unknown>).event_type === 'test.event'
  );
}

// Public webhook receiver (no user auth). Signature verification applied when webhook secret is configured.
// Every delivery is metered per source address before the body is read or an
// integration is looked up, and every failure before the signature verifies
// gets the same 401; the reason is logged for the operator.
huntressRoutes.post('/webhook', async (c) => {
  const ip = getTrustedClientIp(c, 'unknown');
  const rate = await rateLimiter(getRedis(), `huntress-webhook:${rateLimitIpKey(ip)}`, 600, 60);
  if (!rate.allowed) {
    c.header('Retry-After', '60');
    return c.body(null, 429);
  }
  const refuse = (reason: string, detail?: string) => {
    console.warn('[huntress] Webhook authentication refused', detail ? { reason, detail } : { reason });
    return c.json({ error: 'Webhook authentication failed' }, 401);
  };
  const rawBody = await c.req.text();
  let payload: unknown = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch (err) {
    console.warn('[huntress] Webhook received invalid JSON payload');
    return c.json({ error: 'Invalid JSON payload' }, 400);
  }

  const integrationId = c.req.query('integrationId')
    ?? c.req.header('x-huntress-integration-id')
    ?? ((payload && typeof payload === 'object' && 'integrationId' in (payload as Record<string, unknown>))
      ? String((payload as Record<string, unknown>).integrationId)
      : null);
  const accountId = c.req.header('x-huntress-account-id') ?? extractHuntressWebhookAccountId(payload);
  if (accountId !== null && accountId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(accountId)) {
    return refuse('invalid_account_id');
  }

  const integration = await resolveWebhookIntegration({
    integrationId: integrationId && integrationId !== 'undefined' && UUID_REGEX.test(integrationId)
      ? integrationId
      : null,
    accountId,
  });
  if ('error' in integration) {
    return refuse('integration_unavailable', integration.reason);
  }

  // Webhook signature verification is mandatory. Reject if no secret is configured.
  if (!integration.webhookSecretEncrypted) {
    return refuse('secret_absent');
  }

  const webhookSecret = decryptForColumn('huntress_integrations', 'webhook_secret_encrypted', integration.webhookSecretEncrypted);
  if (!webhookSecret) {
    return refuse('secret_unreadable');
  }

  // Standard Webhooks (what Huntress sends, via Svix) or the legacy
  // x-huntress-signature pair; see services/huntressWebhookSignature.ts.
  const signatureCheck = verifyHuntressWebhookRequest({
    secret: webhookSecret,
    payload: rawBody,
    header: (name) => c.req.header(name),
  });
  if (!signatureCheck.ok) {
    // The 401 body is the same generic refusal as every other pre-verification
    // failure; this line is the self-hoster's diagnostic. Never log the secret
    // or the signature itself.
    const secretFormat = webhookSecret.trim().startsWith('whsec_')
      ? 'whsec_-prefixed'
      : 'no whsec_ prefix (used as raw bytes)';
    console.warn(
      `[huntress] Webhook signature rejected integration=${integration.id} scheme=${signatureCheck.scheme} secret=${secretFormat}: ${signatureCheck.error}`
    );
    return refuse('signature_invalid');
  }

  // Huntress's "Send Test" (body `{"event_type":"test.event",...}`) proves
  // the URL and secret work. It carries no agents or incidents, so
  // acknowledge it without ingesting. Only reached once the signature has
  // verified, and before the replay reservation so a test never needs Redis.
  if (isHuntressTestDelivery(payload)) {
    console.info(`[huntress] Webhook test delivery acknowledged integration=${integration.id} scheme=${signatureCheck.scheme}`);
    return c.json({ accepted: true, test: true, integrationId: integration.id });
  }

  // Replay guard (Standard Webhooks only; the legacy scheme has no message
  // id). Svix is at-least-once and re-signs each retry, so reserve the
  // verified webhook-id before ingesting. Redis unavailable -> 503 so Svix
  // retries, the same fail-closed choice as the Resend receiver.
  const redis = getRedis();
  let releaseReservation: (() => Promise<void>) | undefined;
  if (signatureCheck.scheme === 'standard-webhooks') {
    const reservation = await reserveHuntressWebhookMessage(redis, integration.id, signatureCheck.messageId);
    if (reservation.status === 'unavailable') {
      if (!redis) console.error(`[huntress] Webhook replay guard unavailable; asking Huntress to retry integration=${integration.id}`);
      return c.json({ error: 'Service Unavailable' }, 503);
    }
    if (reservation.status === 'duplicate') {
      return c.json({ accepted: true, duplicate: true, integrationId: integration.id });
    }
    releaseReservation = reservation.release;
  }

  try {
    const result = await ingestHuntressWebhookPayload({
      integrationId: integration.id,
      payload,
    });

    return c.json({
      accepted: true,
      integrationId: integration.id,
      fetchedAgents: result.fetchedAgents,
      fetchedIncidents: result.fetchedIncidents,
      upsertedAgents: result.upsertedAgents,
      createdIncidents: result.createdIncidents,
      updatedIncidents: result.updatedIncidents,
    });
  } catch (error) {
    console.error('[huntress] Webhook ingestion failed:', error);
    captureException(error instanceof Error ? error : new Error(String(error)));
    // Ingest is upsert-based, so a retry is safe: release the reservation so
    // Huntress's retry is processed rather than answered as a duplicate.
    await releaseReservation?.();
    return c.json({ error: 'Webhook ingestion failed' }, 500);
  }
});

// All routes below require authentication. The webhook route above is intentionally excluded.
huntressRoutes.use('*', authMiddleware);

huntressRoutes.get(
  '/integration',
  requireScope('organization', 'partner', 'system'),
  zValidator('query', statusQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const partnerResult = auth.scope === 'organization'
      ? resolvePartnerId(auth, query.partnerId ?? requestedPartnerId(c))
      : requirePartnerManager(auth, query.partnerId ?? requestedPartnerId(c));
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    const [integration] = await db
      .select({
        id: huntressIntegrations.id,
        partnerId: huntressIntegrations.partnerId,
        name: huntressIntegrations.name,
        accountId: huntressIntegrations.accountId,
        apiBaseUrl: huntressIntegrations.apiBaseUrl,
        isActive: huntressIntegrations.isActive,
        lastSyncAt: huntressIntegrations.lastSyncAt,
        lastSyncStatus: huntressIntegrations.lastSyncStatus,
        lastSyncError: huntressIntegrations.lastSyncError,
        lastSyncAgents: huntressIntegrations.lastSyncAgents,
        lastSyncIncidents: huntressIntegrations.lastSyncIncidents,
        lastSyncOrgs: huntressIntegrations.lastSyncOrgs,
        createdAt: huntressIntegrations.createdAt,
        updatedAt: huntressIntegrations.updatedAt,
        hasApiKey: sql<boolean>`(${huntressIntegrations.apiKeyEncrypted} is not null and ${huntressIntegrations.apiKeyEncrypted} != '')`,
        hasWebhookSecret: sql<boolean>`(${huntressIntegrations.webhookSecretEncrypted} is not null)`,
        hasAccountKey: sql<boolean>`(${huntressIntegrations.accountKeyEncrypted} is not null and ${huntressIntegrations.accountKeyEncrypted} != '')`
      })
      .from(huntressIntegrations)
      .where(and(
        eq(huntressIntegrations.partnerId, partnerResult.partnerId),
        eq(huntressIntegrations.isActive, true)
      ))
      .limit(1);

    if (!integration) {
      return c.json({ data: null });
    }

    if (auth.scope === 'organization') {
      const orgResult = resolveOrgId(auth, query.orgId ?? requestedOrgId(c));
      if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);
      const [mapping] = await db
        .select({ id: huntressOrgMappings.id })
        .from(huntressOrgMappings)
        .where(and(
          eq(huntressOrgMappings.integrationId, integration.id),
          eq(huntressOrgMappings.orgId, orgResult.orgId)
        ))
        .limit(1);
      if (!mapping) return c.json({ data: null, mapped: false });
    }

    return c.json({ data: integration });
  }
);

huntressRoutes.post(
  '/integration',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('json', upsertIntegrationSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    const partnerResult = requirePartnerManager(auth, body.partnerId ?? requestedPartnerId(c));
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    // Turning the integration off goes through DELETE /integration, which also
    // clears the stored secrets. An inactive row that kept them would be a
    // disconnected integration that still holds usable secrets (#12691).
    if (body.isActive === false) {
      return c.json({ error: 'To disconnect Huntress, use DELETE /huntress/integration' }, 400);
    }

    // An edit keeps the stored secrets it is not given, so it must not act on a
    // row a disconnect cleared after this request read it. Lock the active row
    // for the rest of the request (a disconnect waits for it, or has already
    // committed and the row is no longer active). An edit that saw the row active and then
    // lost it answers 409 instead of writing the old secrets back (#12691).
    const [seen] = await db
      .select({ id: huntressIntegrations.id })
      .from(huntressIntegrations)
      .where(and(
        eq(huntressIntegrations.partnerId, partnerResult.partnerId),
        eq(huntressIntegrations.isActive, true)
      ))
      .limit(1);
    const [existing] = seen
      ? await db
        .select()
        .from(huntressIntegrations)
        .where(and(eq(huntressIntegrations.id, seen.id), eq(huntressIntegrations.isActive, true)))
        .for('no key update')
      : [];
    if (seen && !existing) {
      return c.json({ error: HUNTRESS_DISCONNECTED_DURING_SAVE }, 409);
    }

    if (!existing && !body.apiKey) {
      return c.json({ error: 'apiKey is required when creating a Huntress integration' }, 400);
    }

    // Reconnect: with no active integration, reactivate the partner's most
    // recently disconnected row so its history and org mappings stay attached
    // (#12691). `existing` stays undefined, so the payload below is built like a
    // first connect and no secret stored on the old row is carried over.
    const reconnectTarget = existing ? null : await findReconnectableHuntressIntegration(partnerResult.partnerId);

    const apiKeyEncrypted = body.apiKey
      ? encryptSecret(body.apiKey)
      : existing?.apiKeyEncrypted ?? null;
    if (!apiKeyEncrypted) {
      return c.json({
        error: body.apiKey
          ? 'Failed to encrypt Huntress API key. Please contact support.'
          : 'API key is missing from the existing integration. Please provide a new API key.'
      }, body.apiKey ? 500 : 400);
    }

    const webhookSecretEncrypted = body.webhookSecret !== undefined
      ? encryptSecret(body.webhookSecret)
      : (existing?.webhookSecretEncrypted ?? null);

    const accountKeyEncrypted = body.accountKey
      ? encryptSecret(body.accountKey, { aad: 'huntress_integrations.account_key_encrypted' })
      : (existing?.accountKeyEncrypted ?? null);

    const payload = {
      partnerId: partnerResult.partnerId,
      name: body.name,
      apiKeyEncrypted,
      accountId: body.accountId ?? existing?.accountId ?? null,
      accountKeyEncrypted,
      apiBaseUrl: body.apiBaseUrl ?? existing?.apiBaseUrl ?? 'https://api.huntress.io/v1',
      webhookSecretEncrypted,
      isActive: true,
      updatedAt: new Date(),
    };

    const returningColumns = {
      id: huntressIntegrations.id,
      partnerId: huntressIntegrations.partnerId,
      name: huntressIntegrations.name,
      accountId: huntressIntegrations.accountId,
      apiBaseUrl: huntressIntegrations.apiBaseUrl,
      isActive: huntressIntegrations.isActive,
      lastSyncAt: huntressIntegrations.lastSyncAt,
      lastSyncStatus: huntressIntegrations.lastSyncStatus,
      lastSyncError: huntressIntegrations.lastSyncError,
      createdAt: huntressIntegrations.createdAt,
      updatedAt: huntressIntegrations.updatedAt,
    };

    const saved = await writeOrActiveIndexConflict('huntress_integrations_partner_active_idx', () => existing
      ? db
        .update(huntressIntegrations)
        .set(payload)
        .where(and(eq(huntressIntegrations.id, existing.id), eq(huntressIntegrations.isActive, true)))
        .returning(returningColumns)
      : reconnectTarget
      ? db
        .update(huntressIntegrations)
        .set({ ...payload, lastSyncStatus: null, lastSyncError: null })
        .where(and(
          eq(huntressIntegrations.id, reconnectTarget.id),
          eq(huntressIntegrations.partnerId, partnerResult.partnerId),
          eq(huntressIntegrations.isActive, false)
        ))
        .returning(returningColumns)
      : db
        .insert(huntressIntegrations)
        .values({
          ...payload,
          createdBy: auth.user.id,
          createdAt: new Date(),
        })
        .returning(returningColumns));
    if (saved === 'conflict') {
      return c.json({ error: HUNTRESS_CONNECTED_CONCURRENTLY }, 409);
    }

    const [integration] = saved;
    if (!integration) {
      // An edit holds the row lock, so it cannot lose the row here; the check
      // stays as a guard. A reconnect finds no row when a concurrent reconnect
      // reactivated it first.
      if (existing) return c.json({ error: HUNTRESS_DISCONNECTED_DURING_SAVE }, 409);
      if (reconnectTarget) return c.json({ error: HUNTRESS_CONNECTED_CONCURRENTLY }, 409);
      return c.json({ error: 'Failed to persist Huntress integration' }, 500);
    }

    // Provision (or reveal) the built-in Huntress deployment package for this partner.
    try {
      await ensureBuiltinPackage({ provider: 'huntress', partnerId: integration.partnerId });
    } catch (error) {
      console.error('[huntress] failed to provision built-in deployment package:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      // Non-fatal: integration is saved; the package can be re-provisioned on next connect.
    }

    let syncJobId: string | null = null;
    let syncWarning: string | null = null;
    if (integration.isActive) {
      try {
        syncJobId = await scheduleHuntressSync(integration.id);
      } catch (error) {
        console.error('[huntress] failed to schedule initial sync:', error);
        captureException(error instanceof Error ? error : new Error(String(error)));
        syncWarning = 'Initial sync could not be scheduled. Data will sync on the next scheduled cycle.';
      }
    }

    writeRouteAudit(c, {
      orgId: null,
      action: existing ? 'huntress.integration.update' : reconnectTarget ? 'huntress.integration.reconnect' : 'huntress.integration.create',
      resourceType: 'huntress_integration',
      resourceId: integration.id,
      resourceName: integration.name,
      details: {
        partnerId: integration.partnerId,
        active: integration.isActive,
        syncQueued: Boolean(syncJobId),
      }
    });

    return c.json({
      ...integration,
      hasApiKey: true,
      hasWebhookSecret: webhookSecretEncrypted !== null,
      hasAccountKey: accountKeyEncrypted !== null,
      syncJobId,
      ...(syncWarning ? { syncWarning } : {}),
    }, existing ? 200 : 201);
  }
);

// DELETE /integration — disconnect (#12691). Same gate as connecting: partner
// scope (or system with partnerId), organizations.write, MFA, full partner org
// access. Soft: the row and its synced history stay; it goes inactive and its
// API key, account key and webhook secret are cleared, so the webhook receiver
// refuses its deliveries.
const integrationDisconnectQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
});

huntressRoutes.delete(
  '/integration',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('query', integrationDisconnectQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const partnerResult = requirePartnerManager(auth, query.partnerId);
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    // The service checks the same capability before it writes; its refusal
    // is thrown before any statement runs, so it is answered here as 403.
    let integration: Awaited<ReturnType<typeof disconnectHuntressIntegration>>;
    try {
      integration = await disconnectHuntressIntegration(auth, partnerResult.partnerId);
    } catch (error) {
      if (error instanceof PartnerWideWriteDeniedError) return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
      throw error;
    }
    if (!integration) {
      return c.json({ error: 'No connected Huntress integration' }, 404);
    }

    writeRouteAudit(c, {
      orgId: null,
      action: 'huntress.integration.disconnect',
      resourceType: 'huntress_integration',
      resourceId: integration.id,
      resourceName: integration.name,
      details: { partnerId: integration.partnerId },
    });

    return c.json({ success: true, data: { id: integration.id, isActive: false } });
  }
);

huntressRoutes.post(
  '/sync',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('json', syncSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    const partnerResult = requirePartnerManager(auth, body.partnerId ?? requestedPartnerId(c));
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    const conditions: SQL[] = [
      eq(huntressIntegrations.partnerId, partnerResult.partnerId),
      eq(huntressIntegrations.isActive, true),
    ];
    if (body.integrationId) {
      conditions.push(eq(huntressIntegrations.id, body.integrationId));
    }

    const [integration] = await db
      .select({
        id: huntressIntegrations.id,
        partnerId: huntressIntegrations.partnerId,
        name: huntressIntegrations.name,
        isActive: huntressIntegrations.isActive,
      })
      .from(huntressIntegrations)
      .where(and(...conditions))
      .limit(1);

    if (!integration) {
      return c.json({ error: 'Huntress integration not found' }, 404);
    }

    if (!integration.isActive) {
      return c.json({ error: 'Integration is inactive. Activate it before syncing.' }, 400);
    }

    let jobId: string;
    try {
      jobId = await scheduleHuntressSync(integration.id);
    } catch (error) {
      console.error('[huntress] Failed to schedule sync:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      return c.json({ error: 'Failed to schedule sync. Please try again later.' }, 500);
    }

    writeRouteAudit(c, {
      orgId: null,
      action: 'huntress.integration.sync',
      resourceType: 'huntress_integration',
      resourceId: integration.id,
      resourceName: integration.name,
      details: { partnerId: integration.partnerId, jobId }
    });

    return c.json({
      queued: true,
      jobId,
      integrationId: integration.id,
    });
  }
);

huntressRoutes.get(
  '/organizations',
  requireScope('partner', 'system'),
  zValidator('query', organizationsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const partnerResult = requirePartnerManager(auth, query.partnerId ?? requestedPartnerId(c));
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    const integrationConditions: SQL[] = [
      eq(huntressIntegrations.partnerId, partnerResult.partnerId),
      eq(huntressIntegrations.isActive, true),
    ];
    if (query.integrationId) integrationConditions.push(eq(huntressIntegrations.id, query.integrationId));

    const [integration] = await db
      .select({ id: huntressIntegrations.id })
      .from(huntressIntegrations)
      .where(and(...integrationConditions))
      .limit(1);

    if (!integration) return c.json({ data: [], integrationId: null });

    const rows = await db
      .select({
        huntressOrgId: huntressOrgMappings.huntressOrgId,
        huntressOrgName: huntressOrgMappings.huntressOrgName,
        huntressOrgKey: huntressOrgMappings.huntressOrgKey,
        huntressAccountId: huntressOrgMappings.huntressAccountId,
        agentsCount: huntressOrgMappings.agentsCount,
        incidentsCount: huntressOrgMappings.incidentsCount,
        mappedOrgId: huntressOrgMappings.orgId,
        mappedOrgName: organizations.name,
        lastSeenAt: huntressOrgMappings.lastSeenAt,
        updatedAt: huntressOrgMappings.updatedAt,
      })
      .from(huntressOrgMappings)
      .leftJoin(organizations, eq(huntressOrgMappings.orgId, organizations.id))
      .where(eq(huntressOrgMappings.integrationId, integration.id))
      .orderBy(huntressOrgMappings.huntressOrgName, huntressOrgMappings.huntressOrgId);

    return c.json({ data: rows, integrationId: integration.id });
  }
);

huntressRoutes.post(
  '/organizations/map',
  requireScope('partner', 'system'),
  requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action),
  requireMfa(),
  zValidator('json', organizationMapSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const [integration] = await db
      .select({
        id: huntressIntegrations.id,
        partnerId: huntressIntegrations.partnerId,
      })
      .from(huntressIntegrations)
      .where(and(
        eq(huntressIntegrations.id, body.integrationId),
        eq(huntressIntegrations.isActive, true)
      ))
      .limit(1);

    if (!integration) return c.json({ error: 'Huntress integration not found' }, 404);

    const partnerResult = requirePartnerManager(auth, integration.partnerId);
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    if (body.orgId !== null) {
      if (!auth.canAccessOrg(body.orgId)) {
        return c.json({ error: 'Access to target organization denied' }, 403);
      }

      const [targetOrg] = await db
        .select({ id: organizations.id, partnerId: organizations.partnerId, type: organizations.type })
        .from(organizations)
        .where(eq(organizations.id, body.orgId))
        .limit(1);
      if (!targetOrg || targetOrg.partnerId !== integration.partnerId) {
        return c.json({ error: 'Target organization does not belong to this partner' }, 403);
      }
      // Neither Breeze-managed org is a mapping target: canAccessOrg is true
      // for the holding org under system scope, and the Quick Support org is
      // in every partner member's accessible set.
      const managedOrg = managedOrgRefusalForType(targetOrg.type);
      if (managedOrg) {
        return c.json(managedOrg, 409);
      }
    }

    const updated = await db
      .update(huntressOrgMappings)
      .set({ orgId: body.orgId, updatedAt: new Date() })
      .where(and(
        eq(huntressOrgMappings.integrationId, body.integrationId),
        eq(huntressOrgMappings.partnerId, integration.partnerId),
        eq(huntressOrgMappings.huntressOrgId, body.huntressOrgId)
      ))
      .returning({
        huntressOrgId: huntressOrgMappings.huntressOrgId,
        mappedOrgId: huntressOrgMappings.orgId,
      });

    if (updated.length === 0) {
      return c.json({ error: 'Huntress organization mapping not found. Run sync first to discover organizations.' }, 404);
    }

    writeRouteAudit(c, {
      orgId: body.orgId,
      action: body.orgId ? 'huntress.organization.map' : 'huntress.organization.unmap',
      resourceType: 'huntress_org_mapping',
      resourceName: body.huntressOrgId,
      details: { integrationId: body.integrationId, partnerId: integration.partnerId }
    });

    return c.json({ data: updated[0] });
  }
);

huntressRoutes.get(
  '/status',
  requireScope('partner', 'system'),
  zValidator('query', statusQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const partnerResult = requirePartnerManager(auth, query.partnerId ?? requestedPartnerId(c));
    if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);

    const requestedOrg = query.orgId ?? requestedOrgId(c);
    const orgResult = requestedOrg || auth.scope === 'organization'
      ? resolveOrgId(auth, requestedOrg)
      : null;
    if (orgResult && 'error' in orgResult) {
      return c.json({ error: orgResult.error }, orgResult.status);
    }
    const scopedOrgId = orgResult && 'orgId' in orgResult ? orgResult.orgId : null;

    const [integration] = await db
      .select({
        id: huntressIntegrations.id,
        partnerId: huntressIntegrations.partnerId,
        name: huntressIntegrations.name,
        isActive: huntressIntegrations.isActive,
        lastSyncAt: huntressIntegrations.lastSyncAt,
        lastSyncStatus: huntressIntegrations.lastSyncStatus,
        lastSyncError: huntressIntegrations.lastSyncError,
        lastSyncAgents: huntressIntegrations.lastSyncAgents,
        lastSyncIncidents: huntressIntegrations.lastSyncIncidents,
        lastSyncOrgs: huntressIntegrations.lastSyncOrgs,
      })
      .from(huntressIntegrations)
      .where(and(
        eq(huntressIntegrations.partnerId, partnerResult.partnerId),
        eq(huntressIntegrations.isActive, true)
      ))
      .limit(1);

    if (!integration) {
      return c.json({
        integration: null,
        coverage: {
          totalAgents: 0,
          mappedAgents: 0,
          unmappedAgents: 0,
          offlineAgents: 0,
        },
        incidents: {
          open: 0,
          bySeverity: [],
          byStatus: [],
        }
      });
    }

    if (scopedOrgId) {
      const [mapping] = await db
        .select({ id: huntressOrgMappings.id })
        .from(huntressOrgMappings)
        .where(and(
          eq(huntressOrgMappings.integrationId, integration.id),
          eq(huntressOrgMappings.orgId, scopedOrgId)
        ))
        .limit(1);
      if (!mapping) {
        return c.json({
          integration,
          mapped: false,
          coverage: {
            totalAgents: 0,
            mappedAgents: 0,
            unmappedAgents: 0,
            offlineAgents: 0,
          },
          incidents: {
            open: 0,
            bySeverity: [],
            byStatus: [],
          }
        });
      }
    }

    const agentConditions: SQL[] = [eq(huntressAgents.integrationId, integration.id)];
    const incidentConditions: SQL[] = [eq(huntressIncidents.integrationId, integration.id)];
    if (scopedOrgId) {
      agentConditions.push(eq(huntressAgents.orgId, scopedOrgId));
      incidentConditions.push(eq(huntressIncidents.orgId, scopedOrgId));
    } else {
      const agentOrgCondition = auth.orgCondition(huntressAgents.orgId);
      const incidentOrgCondition = auth.orgCondition(huntressIncidents.orgId);
      if (agentOrgCondition) agentConditions.push(agentOrgCondition);
      if (incidentOrgCondition) incidentConditions.push(incidentOrgCondition);
    }

    try {
      const [
        [totalAgents],
        [mappedAgents],
        [offlineAgents],
        [openIncidents],
        bySeverity,
        byStatus,
      ] = await Promise.all([
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressAgents)
          .where(and(...agentConditions)),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressAgents)
          .where(and(...agentConditions, isNotNull(huntressAgents.deviceId))),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressAgents)
          .where(
            and(
              ...agentConditions,
              sql`coalesce(lower(${huntressAgents.status}), '') in (${sql.raw(offlineStatusSqlList())})`
            )
          ),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressIncidents)
          .where(
            and(
              ...incidentConditions,
              sql`coalesce(lower(${huntressIncidents.status}), '') not in (${sql.raw(resolvedStatusSqlList())})`
            )
          ),
        db
          .select({
            severity: huntressIncidents.severity,
            count: sql<number>`count(*)::int`
          })
          .from(huntressIncidents)
          .where(and(...incidentConditions))
          .groupBy(huntressIncidents.severity)
          .orderBy(desc(sql`count(*)`)),
        db
          .select({
            status: huntressIncidents.status,
            count: sql<number>`count(*)::int`
          })
          .from(huntressIncidents)
          .where(and(...incidentConditions))
          .groupBy(huntressIncidents.status)
          .orderBy(desc(sql`count(*)`)),
      ]);

      const totalAgentsCount = Number(totalAgents?.count ?? 0);
      const mappedAgentsCount = Number(mappedAgents?.count ?? 0);

      return c.json({
        integration,
        mapped: true,
        coverage: {
          totalAgents: totalAgentsCount,
          mappedAgents: mappedAgentsCount,
          unmappedAgents: Math.max(totalAgentsCount - mappedAgentsCount, 0),
          offlineAgents: Number(offlineAgents?.count ?? 0),
        },
        incidents: {
          open: Number(openIncidents?.count ?? 0),
          bySeverity,
          byStatus,
        }
      });
    } catch (error) {
      console.error('[huntress] Failed to fetch status:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      return c.json({ error: 'Failed to fetch integration status' }, 500);
    }
  }
);

huntressRoutes.get(
  '/incidents',
  requireScope('organization', 'partner', 'system'),
  // Populates `permissions` in context (the site-scope narrowing below depends
  // on it) and gates device-telemetry reads behind DEVICES_READ.
  requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action),
  zValidator('query', listIncidentsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const requestedOrg = query.orgId ?? requestedOrgId(c);
    const orgResult = requestedOrg || auth.scope === 'organization'
      ? resolveOrgId(auth, requestedOrg)
      : null;
    if (orgResult && 'error' in orgResult) {
      return c.json({ error: orgResult.error }, orgResult.status);
    }
    const scopedOrgId = orgResult && 'orgId' in orgResult ? orgResult.orgId : null;
    const requestedPartner = query.partnerId ?? requestedPartnerId(c);
    if (requestedPartner && auth.scope === 'organization') {
      const partnerResult = resolvePartnerId(auth, requestedPartner);
      if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);
    }

    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;

    const conditions: SQL[] = [];
    if (scopedOrgId) {
      conditions.push(eq(huntressIncidents.orgId, scopedOrgId));
    } else {
      const orgCondition = auth.orgCondition(huntressIncidents.orgId);
      if (orgCondition) conditions.push(orgCondition);
    }

    if (!scopedOrgId && (requestedPartner || auth.scope === 'partner')) {
      const partnerResult = resolvePartnerId(auth, requestedPartner);
      if ('error' in partnerResult) return c.json({ error: partnerResult.error }, partnerResult.status);
      const integrations = await db
        .select({ id: huntressIntegrations.id })
        .from(huntressIntegrations)
        // Disconnected integrations included: their incidents stay readable (#12691).
        .where(eq(huntressIntegrations.partnerId, partnerResult.partnerId));
      const integrationIds = integrations.map((integration) => integration.id);
      if (integrationIds.length === 0) {
        return c.json({ data: [], total: 0, limit, offset });
      }
      conditions.push(inArray(huntressIncidents.integrationId, integrationIds));
    } else if (!scopedOrgId && auth.scope === 'system' && !query.integrationId) {
      return c.json({ error: 'partnerId, orgId, or integrationId is required for system scope' }, 400);
    }

    if (query.integrationId) conditions.push(eq(huntressIncidents.integrationId, query.integrationId));
    if (query.status) conditions.push(eq(huntressIncidents.status, query.status));
    if (query.severity) conditions.push(eq(huntressIncidents.severity, query.severity));
    if (query.deviceId) {
      // Only a device still in the incident's org matches: a stored link to a
      // device that has since moved to another org does not.
      conditions.push(eq(huntressIncidents.deviceId, query.deviceId));
      conditions.push(sql`exists (select 1 from ${devices} where ${devices.id} = ${huntressIncidents.deviceId} and ${devices.orgId} = ${huntressIncidents.orgId})`);
    }
    if (query.search) {
      const pattern = `%${escapeLike(query.search)}%`;
      conditions.push(ilike(huntressIncidents.title, pattern));
    }
    // Site is an app-layer-only authz axis — Postgres RLS does NOT defend it.
    // A site-restricted caller (org user with `permissions.allowedSiteIds`)
    // must not read incident detail/hostnames for devices in sites outside
    // their allowlist. `deviceId` is NULLABLE (provider-level incidents are not
    // device-bound), so we keep null-device rows visible and only exclude rows
    // attributed to foreign-site devices. Mirrors browserSecurity.ts (PR #864/#868).
    const perms = c.get('permissions') as UserPermissions | undefined;
    if (perms?.allowedSiteIds && scopedOrgId) {
      const orgDevices = await db
        .select({ id: devices.id, siteId: devices.siteId })
        .from(devices)
        .where(eq(devices.orgId, scopedOrgId));
      const allowedDeviceIds = orgDevices
        .filter((d) => typeof d.siteId === 'string' && canAccessSite(perms, d.siteId))
        .map((d) => d.id);

      if (query.deviceId && !allowedDeviceIds.includes(query.deviceId)) {
        return c.json({ error: 'Device not found or access denied' }, 403);
      }

      // Keep provider-level (null-device) rows; exclude foreign-site devices.
      // With an empty allowedDeviceIds, `inArray(..., [])` matches nothing, so
      // only the null-device branch remains — exactly the intended behavior.
      conditions.push(
        or(
          isNull(huntressIncidents.deviceId),
          inArray(huntressIncidents.deviceId, allowedDeviceIds)
        )!
      );
    }

    const where = conditions.length > 0 ? and(...conditions) : undefined;

    try {
      const [rows, [countRow]] = await Promise.all([
        db
          .select({
            id: huntressIncidents.id,
            orgId: huntressIncidents.orgId,
            integrationId: huntressIncidents.integrationId,
            // The joined device, which is only ever one in the incident's own
            // org: a link stored before the device left that org reads as none.
            deviceId: devices.id,
            deviceHostname: devices.hostname,
            deviceDisplayName: devices.displayName,
            huntressIncidentId: huntressIncidents.huntressIncidentId,
            severity: huntressIncidents.severity,
            category: huntressIncidents.category,
            title: huntressIncidents.title,
            description: huntressIncidents.description,
            recommendation: huntressIncidents.recommendation,
            status: huntressIncidents.status,
            reportedAt: huntressIncidents.reportedAt,
            resolvedAt: huntressIncidents.resolvedAt,
            details: huntressIncidents.details,
            createdAt: huntressIncidents.createdAt,
            updatedAt: huntressIncidents.updatedAt,
          })
          .from(huntressIncidents)
          .leftJoin(devices, and(
            eq(huntressIncidents.deviceId, devices.id),
            eq(devices.orgId, huntressIncidents.orgId)
          ))
          .where(where)
          .orderBy(desc(huntressIncidents.reportedAt), desc(huntressIncidents.createdAt), desc(huntressIncidents.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressIncidents)
          .where(where),
      ]);

      const activeIds = await activeIntegrationIds('huntress', rows.map((row) => row.integrationId));
      return c.json({
        data: rows.map((row) => ({ ...row, integrationDisconnected: !activeIds.has(row.integrationId) })),
        total: Number(countRow?.count ?? 0),
        limit,
        offset,
      });
    } catch (error) {
      console.error('[huntress] Failed to fetch incidents:', error);
      captureException(error instanceof Error ? error : new Error(String(error)));
      return c.json({ error: 'Failed to fetch incidents' }, 500);
    }
  }
);
