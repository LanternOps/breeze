import { Hono, type Context, type Next } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { optionalQueryBoolean } from '@breeze/shared';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { db, withDbTransaction } from '../db';
import {
  contractLines,
  organizations,
  pax8CompanyMappings,
  pax8ContractLineLinks,
  pax8Integrations,
  pax8SubscriptionSnapshots,
} from '../db/schema';
import { authMiddleware, withAuthDbAccessContext, requireMfa, requirePermission, requireScope, type AuthContext } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import { writeRouteAudit } from '../services/auditEvents';
import { encryptSecret } from '../services/secretCrypto';
import { DEFAULT_PAX8_API_BASE_URL, DEFAULT_PAX8_TOKEN_URL } from '../services/pax8Client';
import { createPax8ClientForIntegration, linkPax8SubscriptionToContractLine, mapPax8Company, Pax8MapRefusedError, unlinkPax8Subscription } from '../services/pax8SyncService';
import { enqueuePax8Sync } from '../jobs/pax8SyncWorker';
import { captureException } from '../services/sentry';
import { pax8CompanyOrderReadiness } from '../services/pax8CompanyReadiness';
import { snapshotActiveCommitmentEvidence } from '../services/pax8OrderService';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../services/partnerWideAccess';
import { urlOriginChanged } from '../services/credentialOriginBinding';
import { escapeLike } from '../utils/sql';
import { chosenOrder, listSortParams, textOrder } from '../utils/listSort';
import { isPgUniqueViolation } from '../utils/pgErrors';
import {
  describeDisconnectedPax8,
  disconnectPax8Integration,
  lockReconnectablePax8,
  openOrderMessage,
  PAX8_NOT_CONNECTED,
} from './pax8Disconnect';
import { loadMappableOrgs } from '../services/mappableOrgs';
import {
  buildPax8CompanySuggestions,
  loadPax8CompanyRowsForMatch,
  mapPax8CompaniesBulk,
  Pax8BulkMapError,
  summarizePax8Companies,
  verifyPax8SuggestionSource,
  type Pax8BulkMapResult,
  type Pax8CompanyRowForMatch,
  type VerifiedPax8MapSource,
} from '../services/pax8CompanyMapping';

export const pax8Routes = new Hono();

type RouteAuth = Pick<AuthContext, 'scope' | 'partnerId' | 'orgId' | 'canAccessOrg' | 'accessibleOrgIds' | 'orgCondition'>;

function requestedPartnerId(c: { req: { query: (key: string) => string | undefined } }): string | undefined {
  return c.req.query('partnerId');
}

function resolvePartnerId(auth: RouteAuth, requested?: string): { partnerId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'partner') {
    if (!auth.partnerId) return { error: 'Partner context required', status: 403 };
    if (requested && requested !== auth.partnerId) return { error: 'Access to this partner denied', status: 403 };
    return { partnerId: auth.partnerId };
  }
  if (auth.scope === 'organization') {
    return { error: 'Pax8 billing integrations are managed at partner scope', status: 403 };
  }
  if (!requested) return { error: 'partnerId is required for system scope', status: 400 };
  return { partnerId: requested };
}

// Read endpoints require billing:manage intentionally: there is no separate
// billing-read permission, and Pax8 config/subscription data (vendor cost,
// credentials presence) is partner-sensitive, so we gate reads at the same
// level as writes rather than exposing it to broader billing-view roles.
const readPerm = requirePermission(PERMISSIONS.BILLING_MANAGE.resource, PERMISSIONS.BILLING_MANAGE.action);
const writePerm = requirePermission(PERMISSIONS.BILLING_MANAGE.resource, PERMISSIONS.BILLING_MANAGE.action);
const partnerScopes = requireScope('partner', 'system');

const integrationQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
});

const upsertIntegrationSchema = z.object({
  partnerId: z.string().guid().optional(),
  name: z.string().min(1).max(200),
  clientId: z.string().min(1).max(5000).optional(),
  clientSecret: z.string().min(1).max(5000).optional(),
  apiBaseUrl: z.string().url().max(300).optional(),
  tokenUrl: z.string().url().max(300).optional(),
  webhookSecret: z.string().min(1).max(5000).optional(),
  isActive: z.boolean().optional(),
});

const syncSchema = z.object({
  partnerId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
});

const companyQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
});

const companyMapSchema = z.object({
  integrationId: z.string().guid(),
  pax8CompanyId: z.string().min(1).max(64),
  orgId: z.string().guid().nullable(),
  ignored: z.boolean().optional(),
  source: z.enum(['manual', 'suggestion']).optional(),
});

/** Bulk review confirm. `expectedOrgId` is the org the reviewer saw (null = unmapped). */
const companyBulkMapSchema = z.object({
  integrationId: z.string().guid(),
  items: z.array(z.object({
    pax8CompanyId: z.string().min(1).max(64),
    orgId: z.string().guid(),
    expectedOrgId: z.string().guid().nullable(),
  }))
    .min(1)
    .max(200)
    .refine((items) => new Set(items.map((item) => item.pax8CompanyId)).size === items.length, 'Duplicate company'),
});

const SUBSCRIPTION_SORTS = ['product', 'company', 'status', 'quantity', 'lastSeen'] as const;

const subscriptionQuerySchema = z.object({
  partnerId: z.string().guid().optional(),
  integrationId: z.string().guid().optional(),
  orgId: z.string().guid().optional(),
  unmappedOnly: optionalQueryBoolean,
  /** Part of a product, vendor or company name. */
  search: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  ...listSortParams(SUBSCRIPTION_SORTS),
});

const linkSchema = z.object({
  integrationId: z.string().guid(),
  subscriptionSnapshotId: z.string().guid(),
  contractLineId: z.string().guid(),
  syncEnabled: z.boolean().default(false),
});

const unlinkSchema = z.object({
  integrationId: z.string().guid(),
  subscriptionSnapshotId: z.string().guid(),
});

// Defense-in-depth partner scoping for the integration-id lookups in
// /companies/map and /subscriptions/link. Forced RLS already filters a foreign
// partner's row to 0 rows for partner-scope callers, but we also pin the
// partner_id in the query so a future contextless refactor (cf. the silent
// 0-row read class, #1375/#1591) can't turn these into cross-partner reads.
// System scope intentionally omits the filter (cross-partner is allowed there).
function integrationScopeConditions(auth: RouteAuth, integrationId: string): SQL[] {
  const conditions: SQL[] = [
    eq(pax8Integrations.id, integrationId),
    eq(pax8Integrations.isActive, true),
  ];
  if (auth.scope === 'partner' && auth.partnerId) {
    conditions.push(eq(pax8Integrations.partnerId, auth.partnerId));
  }
  return conditions;
}

async function findActiveIntegration(partnerId: string, integrationId?: string) {
  const conditions: SQL[] = [
    eq(pax8Integrations.partnerId, partnerId),
    eq(pax8Integrations.isActive, true),
  ];
  if (integrationId) conditions.push(eq(pax8Integrations.id, integrationId));
  const [integration] = await db
    .select({
      id: pax8Integrations.id,
      partnerId: pax8Integrations.partnerId,
      name: pax8Integrations.name,
      apiBaseUrl: pax8Integrations.apiBaseUrl,
      tokenUrl: pax8Integrations.tokenUrl,
      isActive: pax8Integrations.isActive,
      lastSyncAt: pax8Integrations.lastSyncAt,
      lastSyncStatus: pax8Integrations.lastSyncStatus,
      lastSyncError: pax8Integrations.lastSyncError,
      createdAt: pax8Integrations.createdAt,
      updatedAt: pax8Integrations.updatedAt,
      hasClientId: sql<boolean>`(${pax8Integrations.clientIdEncrypted} is not null and ${pax8Integrations.clientIdEncrypted} != '')`,
      hasClientSecret: sql<boolean>`(${pax8Integrations.clientSecretEncrypted} is not null and ${pax8Integrations.clientSecretEncrypted} != '')`,
      hasWebhookSecret: sql<boolean>`(${pax8Integrations.webhookSecretEncrypted} is not null and ${pax8Integrations.webhookSecretEncrypted} != '')`,
    })
    .from(pax8Integrations)
    .where(and(...conditions))
    .limit(1);
  return integration ?? null;
}

pax8Routes.use('*', authMiddleware);
pax8Routes.use('*', async (c: Context, next: Next) => {
  const auth = c.get('auth') as AuthContext;
  if (!canManagePartnerWidePolicies(auth)) {
    const error = auth.scope === 'organization'
      ? 'Pax8 billing integrations are managed at partner scope'
      : PARTNER_WIDE_WRITE_DENIED_MESSAGE;
    return c.json({ error }, 403);
  }
  return next();
});

pax8Routes.get('/integration', partnerScopes, readPerm, zValidator('query', integrationQuerySchema), async (c) => {
  const auth = c.get('auth');
  const query = c.req.valid('query');
  const partner = resolvePartnerId(auth, query.partnerId ?? requestedPartnerId(c));
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  const integration = await findActiveIntegration(partner.partnerId);
  if (integration) return c.json({ data: integration });
  const disconnected = await describeDisconnectedPax8(partner.partnerId);
  return c.json({ data: null, ...(disconnected ? { disconnected } : {}) });
});

/** The save itself, in one transaction of its own. Unique index and lock settle what happens at the same moment. */
async function storeConnection(
  auth: AuthContext,
  partnerId: string,
  input: z.infer<typeof upsertIntegrationSchema>,
): Promise<
  | { refusal: string }
  | { integration: typeof pax8Integrations.$inferSelect | undefined; change: 'create' | 'update' | 'reconnect' }
> {
  // Locked, so that this save cannot write back credentials that a disconnect erases.
  const [existing] = await db
    .select()
    .from(pax8Integrations)
    .where(and(eq(pax8Integrations.partnerId, partnerId), eq(pax8Integrations.isActive, true)))
    .limit(1)
    .for('update');

  if (!existing && (!input.clientId || !input.clientSecret)) {
    return { refusal: 'clientId and clientSecret are required when creating a Pax8 integration' };
  }

  // After a disconnect the same row is switched on again: the mapping hangs on it.
  const previous = existing ? null : await lockReconnectablePax8(partnerId);
  const apiBaseUrl = input.apiBaseUrl ?? (existing ?? previous)?.apiBaseUrl ?? DEFAULT_PAX8_API_BASE_URL;
  const tokenUrl = input.tokenUrl ?? (existing ?? previous)?.tokenUrl ?? DEFAULT_PAX8_TOKEN_URL;
  const originChanged = existing && (
    urlOriginChanged(existing.apiBaseUrl, apiBaseUrl)
    || urlOriginChanged(existing.tokenUrl, tokenUrl)
  );
  const tokenConfigurationChanged = Boolean(existing && (
    existing.apiBaseUrl !== apiBaseUrl
    || existing.tokenUrl !== tokenUrl
    || input.clientId !== undefined
    || input.clientSecret !== undefined
  ));
  if (originChanged && (!input.clientId || !input.clientSecret)) {
    return { refusal: 'clientId and clientSecret must be re-entered when changing a Pax8 API or token origin' };
  }

  const clientIdEncrypted = input.clientId ? encryptSecret(input.clientId) : existing?.clientIdEncrypted ?? null;
  const clientSecretEncrypted = input.clientSecret ? encryptSecret(input.clientSecret) : existing?.clientSecretEncrypted ?? null;
  if (!clientIdEncrypted || !clientSecretEncrypted) {
    return { refusal: 'Pax8 credentials are missing or could not be encrypted' };
  }

  const webhookSecretEncrypted = input.webhookSecret !== undefined
    ? encryptSecret(input.webhookSecret)
    : existing?.webhookSecretEncrypted ?? null;
  const payload = {
    partnerId,
    name: input.name,
    clientIdEncrypted,
    clientSecretEncrypted,
    apiBaseUrl,
    tokenUrl,
    webhookSecretEncrypted,
    isActive: true,
    // A cached bearer token belongs to the endpoint/client tuple that minted
    // it. Clear it in the same row update so neither the test route nor a new
    // sync can carry an old tuple's token to a replacement API origin.
    ...(tokenConfigurationChanged || previous
      ? { accessTokenEncrypted: null, accessTokenExpiresAt: null }
      : {}),
    updatedAt: new Date(),
  };

  if (existing) {
    const [integration] = await db.update(pax8Integrations).set(payload).where(eq(pax8Integrations.id, existing.id)).returning();
    return { integration, change: 'update' };
  }
  if (previous) {
    const [integration] = await db.update(pax8Integrations)
      .set({ ...payload, lastSyncStatus: null, lastSyncError: null })
      .where(eq(pax8Integrations.id, previous.id))
      .returning();
    return { integration, change: 'reconnect' };
  }
  const [integration] = await db.insert(pax8Integrations).values({
    ...payload,
    createdBy: auth.user.id,
    createdAt: new Date(),
  }).returning();
  return { integration, change: 'create' };
}

pax8Routes.post('/integration', partnerScopes, writePerm, requireMfa(), zValidator('json', upsertIntegrationSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const partner = resolvePartnerId(auth, body.partnerId ?? requestedPartnerId(c));
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  if (body.isActive === false) {
    return c.json({ error: 'Use POST /pax8/integration/disconnect to disconnect Pax8' }, 400);
  }

  let stored: Awaited<ReturnType<typeof storeConnection>>;
  try {
    // Committed when this returns, so the worker finds the connection it is asked to sync.
    stored = await withAuthDbAccessContext(auth, () => storeConnection(auth, partner.partnerId, body));
  } catch (err) {
    if (!isPgUniqueViolation(err, 'pax8_integrations_partner_active_idx')) throw err;
    return c.json({ error: 'Somebody else has just connected Pax8. Reload the page to see the connection.' }, 409);
  }
  if ('refusal' in stored) return c.json({ error: stored.refusal }, 400);
  const { integration, change } = stored;
  if (!integration) return c.json({ error: 'Failed to persist Pax8 integration' }, 500);

  let syncJobId: string | null = null;
  let syncWarning: string | null = null;
  if (integration.isActive) {
    try {
      syncJobId = await enqueuePax8Sync(integration.id);
    } catch (err) {
      console.error('[pax8] failed to schedule initial sync:', err);
      captureException(err instanceof Error ? err : new Error(String(err)));
      syncWarning = 'Initial sync could not be scheduled. Data will sync on the next scheduled cycle.';
    }
  }

  writeRouteAudit(c, {
    orgId: null,
    action: `pax8.integration.${change}`,
    resourceType: 'pax8_integration',
    resourceId: integration.id,
    resourceName: integration.name,
    details: { partnerId: integration.partnerId, syncQueued: Boolean(syncJobId) },
  });

  return c.json({
    id: integration.id,
    partnerId: integration.partnerId,
    name: integration.name,
    apiBaseUrl: integration.apiBaseUrl,
    tokenUrl: integration.tokenUrl,
    isActive: integration.isActive,
    lastSyncAt: integration.lastSyncAt,
    lastSyncStatus: integration.lastSyncStatus,
    lastSyncError: integration.lastSyncError,
    hasClientId: true,
    hasClientSecret: true,
    hasWebhookSecret: Boolean(integration.webhookSecretEncrypted),
    syncJobId,
    ...(syncWarning ? { syncWarning } : {}),
  }, change === 'update' ? 200 : 201);
});

pax8Routes.post('/integration/disconnect', partnerScopes, writePerm, requireMfa(), zValidator('query', integrationQuerySchema), async (c) => {
  const auth = c.get('auth');
  const partner = resolvePartnerId(auth, c.req.valid('query').partnerId);
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);

  const outcome = await disconnectPax8Integration(auth, partner.partnerId);
  if (outcome.status === 'order_open') {
    return c.json({ error: openOrderMessage(outcome.order), code: 'PAX8_ORDER_OPEN', ...outcome.order }, 409);
  }
  if (outcome.status === 'disconnected') {
    writeRouteAudit(c, {
      orgId: null,
      action: 'pax8.integration.disconnect',
      resourceType: 'pax8_integration',
      resourceId: outcome.integration.id,
      resourceName: outcome.integration.name,
      details: { partnerId: outcome.integration.partnerId },
    });
  }
  return c.json({ success: true, changed: outcome.status === 'disconnected' });
});

pax8Routes.post('/integration/test', partnerScopes, writePerm, requireMfa(), zValidator('json', syncSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const partner = resolvePartnerId(auth, body.partnerId ?? requestedPartnerId(c));
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  const integration = await withAuthDbAccessContext(auth, () => findActiveIntegration(partner.partnerId, body.integrationId));
  if (!integration) return c.json(PAX8_NOT_CONNECTED, 404);
  try {
    const { client } = await withAuthDbAccessContext(auth, () => createPax8ClientForIntegration(integration.id));
    // Pax8 is called with no transaction held: this route owns its DB context.
    const result = await client.testConnection();
    return c.json({ success: true, data: result });
  } catch (err) {
    return c.json({ success: false, error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

pax8Routes.post('/sync', partnerScopes, writePerm, requireMfa(), zValidator('json', syncSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const partner = resolvePartnerId(auth, body.partnerId ?? requestedPartnerId(c));
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  const integration = await findActiveIntegration(partner.partnerId, body.integrationId);
  if (!integration) return c.json(PAX8_NOT_CONNECTED, 404);
  try {
    const jobId = await enqueuePax8Sync(integration.id);
    writeRouteAudit(c, {
      orgId: null,
      action: 'pax8.integration.sync',
      resourceType: 'pax8_integration',
      resourceId: integration.id,
      resourceName: integration.name,
      details: { partnerId: integration.partnerId, jobId },
    });
    return c.json({ queued: true, jobId, integrationId: integration.id });
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    return c.json({ error: 'Failed to schedule Pax8 sync' }, 500);
  }
});

pax8Routes.get('/companies', partnerScopes, readPerm, zValidator('query', companyQuerySchema), async (c) => {
  const auth = c.get('auth');
  const query = c.req.valid('query');
  const partner = resolvePartnerId(auth, query.partnerId ?? requestedPartnerId(c));
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  const integration = await findActiveIntegration(partner.partnerId, query.integrationId);
  if (!integration) return c.json({ data: [], integrationId: null });

  const rows = await db
    .select({
      pax8CompanyId: pax8CompanyMappings.pax8CompanyId,
      pax8CompanyName: pax8CompanyMappings.pax8CompanyName,
      status: pax8CompanyMappings.status,
      mappedOrgId: pax8CompanyMappings.orgId,
      mappedOrgName: organizations.name,
      ignored: pax8CompanyMappings.ignored,
      lastSeenAt: pax8CompanyMappings.lastSeenAt,
      updatedAt: pax8CompanyMappings.updatedAt,
      createdAt: pax8CompanyMappings.createdAt,
      metadata: pax8CompanyMappings.metadata,
    })
    .from(pax8CompanyMappings)
    .leftJoin(organizations, eq(pax8CompanyMappings.orgId, organizations.id))
    .where(eq(pax8CompanyMappings.integrationId, integration.id))
    .orderBy(pax8CompanyMappings.pax8CompanyName, pax8CompanyMappings.pax8CompanyId);
  // Suggestions are read-only: nothing here writes a mapping.
  const orgs = await loadMappableOrgs(db, partner.partnerId);
  const matchRows: Pax8CompanyRowForMatch[] = rows.map((row) => ({
    pax8CompanyId: row.pax8CompanyId,
    pax8CompanyName: row.pax8CompanyName,
    mappedOrgId: row.mappedOrgId,
    ignored: row.ignored,
    createdAt: row.createdAt,
  }));
  const suggestions = buildPax8CompanySuggestions(matchRows, orgs);
  return c.json({
    data: rows.map(({ metadata, createdAt, ...row }) => ({
      ...row,
      firstSeenAt: createdAt ? createdAt.toISOString() : null,
      suggestion: suggestions.get(row.pax8CompanyId) ?? null,
      ...pax8CompanyOrderReadiness(row.status, metadata),
    })),
    integrationId: integration.id,
    summary: summarizePax8Companies(matchRows, suggestions, new Date()),
  });
});

pax8Routes.post('/companies/map', partnerScopes, writePerm, requireMfa(), zValidator('json', companyMapSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const [integration] = await db
    .select({ id: pax8Integrations.id, partnerId: pax8Integrations.partnerId, name: pax8Integrations.name })
    .from(pax8Integrations)
    .where(and(...integrationScopeConditions(auth, body.integrationId)))
    .limit(1);
  if (!integration) return c.json(PAX8_NOT_CONNECTED, 404);
  const partner = resolvePartnerId(auth, integration.partnerId);
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  if (body.orgId && !auth.canAccessOrg(body.orgId)) return c.json({ error: 'Access to target organization denied' }, 403);

  // The lookups and the write run in one savepoint, so a refused map is answered
  // here as a 400 instead of failing the request transaction on commit. Any
  // other failure is unexpected and goes to the error handler as a 500.
  let outcome: { mapped: Awaited<ReturnType<typeof mapPax8Company>>; previousOrgId: string | null; verified: VerifiedPax8MapSource };
  try {
    outcome = await withDbTransaction(async () => {
      const [previous] = await db
        .select({ orgId: pax8CompanyMappings.orgId })
        .from(pax8CompanyMappings)
        .where(and(
          eq(pax8CompanyMappings.integrationId, integration.id),
          eq(pax8CompanyMappings.partnerId, integration.partnerId),
          eq(pax8CompanyMappings.pax8CompanyId, body.pax8CompanyId),
        ))
        .limit(1);

      let verified = verifyPax8SuggestionSource(undefined, body.pax8CompanyId, body.orgId, new Map());
      if (body.source === 'suggestion' && body.orgId) {
        const companyRows = await loadPax8CompanyRowsForMatch(integration.id, integration.partnerId);
        const orgs = await loadMappableOrgs(db, integration.partnerId);
        verified = verifyPax8SuggestionSource(
          body.source,
          body.pax8CompanyId,
          body.orgId,
          buildPax8CompanySuggestions(companyRows, orgs),
        );
      }

      const mapped = await mapPax8Company({
        integrationId: integration.id,
        partnerId: integration.partnerId,
        pax8CompanyId: body.pax8CompanyId,
        orgId: body.orgId,
        ignored: body.ignored,
      });
      return { mapped, previousOrgId: previous?.orgId ?? null, verified };
    });
  } catch (err) {
    if (err instanceof Pax8MapRefusedError) return c.json({ error: err.message }, 400);
    throw err;
  }

  const { mapped, previousOrgId, verified } = outcome;
  writeRouteAudit(c, {
    // An unmap is filed under the org that lost the company.
    orgId: body.orgId ?? previousOrgId,
    action: body.orgId ? 'pax8.company.map' : 'pax8.company.unmap',
    resourceType: 'pax8_company_mapping',
    resourceName: body.pax8CompanyId,
    details: {
      integrationId: integration.id,
      partnerId: integration.partnerId,
      ignored: body.ignored ?? false,
      previousOrgId,
      source: verified.source,
      matchTier: verified.matchTier,
      matchKey: verified.matchKey,
    },
  });
  return c.json({ data: mapped });
});

pax8Routes.post('/companies/map-bulk', partnerScopes, writePerm, requireMfa(), zValidator('json', companyBulkMapSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const [integration] = await db
    .select({ id: pax8Integrations.id, partnerId: pax8Integrations.partnerId, name: pax8Integrations.name })
    .from(pax8Integrations)
    .where(and(...integrationScopeConditions(auth, body.integrationId)))
    .limit(1);
  if (!integration) return c.json(PAX8_NOT_CONNECTED, 404);
  const partner = resolvePartnerId(auth, integration.partnerId);
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);

  // Every target is authorized before anything is read for writing.
  const denied = body.items.filter((item) => !auth.canAccessOrg(item.orgId)).map((item) => item.pax8CompanyId);
  if (denied.length > 0) {
    return c.json({ error: 'Access to target organization denied', pax8CompanyIds: denied }, 403);
  }

  let results: Pax8BulkMapResult[];
  try {
    results = await mapPax8CompaniesBulk({
      integrationId: integration.id,
      partnerId: integration.partnerId,
      items: body.items,
    });
  } catch (err) {
    if (err instanceof Pax8BulkMapError) {
      return c.json({ error: err.message, code: err.code, pax8CompanyIds: err.pax8CompanyIds }, err.status);
    }
    throw err;
  }

  for (const result of results) {
    writeRouteAudit(c, {
      orgId: result.orgId,
      action: 'pax8.company.map',
      resourceType: 'pax8_company_mapping',
      resourceName: result.pax8CompanyId,
      details: {
        integrationId: integration.id,
        partnerId: integration.partnerId,
        ignored: false,
        previousOrgId: result.previousOrgId,
        source: result.source,
        matchTier: result.matchTier,
        matchKey: result.matchKey,
      },
    });
  }
  return c.json({ data: { mapped: results.length } });
});

pax8Routes.get('/subscriptions', partnerScopes, readPerm, zValidator('query', subscriptionQuerySchema), async (c) => {
  const auth = c.get('auth');
  const query = c.req.valid('query');
  const partner = resolvePartnerId(auth, query.partnerId ?? requestedPartnerId(c));
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);
  // The order that was used, so that a page can tell it from an older server, which ignores the question.
  const ordered = query.sort ? { sort: query.sort, order: query.order ?? 'asc' } : {};
  const integration = await findActiveIntegration(partner.partnerId, query.integrationId);
  if (!integration) return c.json({ data: [], integrationId: null, pagination: { page: query.page, limit: query.limit, total: 0 }, ...ordered });

  // What the search finds, whoever may see it; `visible` narrows that to the caller's rows.
  const found: SQL[] = [eq(pax8SubscriptionSnapshots.integrationId, integration.id)];
  if (query.search) {
    const pattern = `%${escapeLike(query.search)}%`;
    found.push(sql`(${pax8SubscriptionSnapshots.productName} ilike ${pattern} or ${pax8SubscriptionSnapshots.vendorName} ilike ${pattern} or ${pax8CompanyMappings.pax8CompanyName} ilike ${pattern})`);
  }
  const unmapped = sql`${pax8SubscriptionSnapshots.orgId} is null`;
  const visible: SQL[] = [];
  let leavesOutUnmapped = false;
  if (query.orgId) {
    if (!auth.canAccessOrg(query.orgId)) return c.json({ error: 'Access to organization denied' }, 403);
    visible.push(eq(pax8SubscriptionSnapshots.orgId, query.orgId));
  } else if (!query.unmappedOnly) {
    // No specific orgId requested and not filtering to unmapped (NULL-org) rows:
    // apply the caller's org allowlist so a partner member cannot enumerate
    // subscription snapshots (including unitPrice/unitCost/margin) for orgs
    // outside their accessibleOrgIds. System-scope callers get undefined (no
    // filter), which is the intended "see all" behaviour for operators.
    const orgFilter = auth.orgCondition(pax8SubscriptionSnapshots.orgId);
    if (orgFilter !== undefined) {
      visible.push(orgFilter);
      leavesOutUnmapped = true;
    }
  }
  if (query.unmappedOnly) visible.push(unmapped);

  const companyOfSubscription = and(
    eq(pax8SubscriptionSnapshots.integrationId, pax8CompanyMappings.integrationId),
    eq(pax8SubscriptionSnapshots.pax8CompanyId, pax8CompanyMappings.pax8CompanyId),
  );
  const readPage = (offset: number, limit: number) => db
    .select({
      id: pax8SubscriptionSnapshots.id,
      pax8SubscriptionId: pax8SubscriptionSnapshots.pax8SubscriptionId,
      pax8CompanyId: pax8SubscriptionSnapshots.pax8CompanyId,
      pax8CompanyName: pax8CompanyMappings.pax8CompanyName,
      orgId: pax8SubscriptionSnapshots.orgId,
      productId: pax8SubscriptionSnapshots.productId,
      productName: pax8SubscriptionSnapshots.productName,
      vendorName: pax8SubscriptionSnapshots.vendorName,
      vendorSkuId: pax8SubscriptionSnapshots.vendorSkuId,
      status: pax8SubscriptionSnapshots.status,
      billingTerm: pax8SubscriptionSnapshots.billingTerm,
      quantity: pax8SubscriptionSnapshots.quantity,
      quantityKnown: pax8SubscriptionSnapshots.quantityKnown,
      unitPrice: pax8SubscriptionSnapshots.unitPrice,
      unitCost: pax8SubscriptionSnapshots.unitCost,
      currencyCode: pax8SubscriptionSnapshots.currencyCode,
      lastSeenAt: pax8SubscriptionSnapshots.lastSeenAt,
      contractLineId: pax8ContractLineLinks.contractLineId,
      breezeQuantity: contractLines.manualQuantity,
      syncEnabled: pax8ContractLineLinks.syncEnabled,
      lastObservedQuantity: pax8ContractLineLinks.lastObservedQuantity,
      lastObservedAt: pax8ContractLineLinks.lastObservedAt,
      raw: pax8SubscriptionSnapshots.raw,
      total: sql<number>`count(*) over ()`,
    })
    .from(pax8SubscriptionSnapshots)
    .leftJoin(pax8CompanyMappings, companyOfSubscription)
    .leftJoin(pax8ContractLineLinks, eq(pax8SubscriptionSnapshots.id, pax8ContractLineLinks.subscriptionSnapshotId))
    .leftJoin(contractLines, and(
      eq(pax8ContractLineLinks.contractLineId, contractLines.id),
      eq(pax8ContractLineLinks.orgId, contractLines.orgId),
      eq(pax8SubscriptionSnapshots.orgId, contractLines.orgId),
    ))
    .where(and(...found, ...visible))
    // The id breaks ties: one sync gives many rows the same time, and without it pages would overlap.
    .orderBy(...chosenOrder({
      // A product and a company without a name are shown with their id.
      product: textOrder(sql`coalesce(${pax8SubscriptionSnapshots.productName}, ${pax8SubscriptionSnapshots.productId}, ${pax8SubscriptionSnapshots.pax8SubscriptionId})`),
      company: textOrder(sql`coalesce(${pax8CompanyMappings.pax8CompanyName}, ${pax8SubscriptionSnapshots.pax8CompanyId})`),
      status: textOrder(pax8SubscriptionSnapshots.status),
      // Where Pax8 reported no quantity, the column holds a 0 in its place.
      quantity: sql`CASE WHEN ${pax8SubscriptionSnapshots.quantityKnown} THEN ${pax8SubscriptionSnapshots.quantity} END`,
      lastSeen: pax8SubscriptionSnapshots.lastSeenAt,
    }, query), desc(pax8SubscriptionSnapshots.lastSeenAt), desc(pax8SubscriptionSnapshots.id))
    .limit(limit)
    .offset(offset);

  const rows = await readPage((query.page - 1) * query.limit, query.limit);
  // A page past the end has no row to carry the count.
  const counted = rows[0] ?? (query.page > 1 ? (await readPage(0, 1))[0] : undefined);
  // How many more the same search finds under `unmappedOnly`, so that the page can say what it leaves out.
  const [leftOut] = leavesOutUnmapped
    ? await db
      .select({ total: sql<number>`count(*)` })
      .from(pax8SubscriptionSnapshots)
      .leftJoin(pax8CompanyMappings, companyOfSubscription)
      .where(and(...found, unmapped))
    : [];

  return c.json({
    data: rows.map(({ raw, total: _total, ...row }) => ({
      ...row,
      ...snapshotActiveCommitmentEvidence(raw),
    })),
    integrationId: integration.id,
    pagination: { page: query.page, limit: query.limit, total: Number(counted?.total ?? 0) },
    ...(leftOut ? { unmappedTotal: Number(leftOut.total) } : {}),
    ...ordered,
  });
});

pax8Routes.post('/subscriptions/link', partnerScopes, writePerm, requireMfa(), zValidator('json', linkSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const [integration] = await db
    .select({ id: pax8Integrations.id, partnerId: pax8Integrations.partnerId, name: pax8Integrations.name })
    .from(pax8Integrations)
    .where(and(...integrationScopeConditions(auth, body.integrationId)))
    .limit(1);
  if (!integration) return c.json(PAX8_NOT_CONNECTED, 404);
  const partner = resolvePartnerId(auth, integration.partnerId);
  if ('error' in partner) return c.json({ error: partner.error }, partner.status);

  const [line] = await db
    .select({ orgId: contractLines.orgId })
    .from(contractLines)
    .where(eq(contractLines.id, body.contractLineId))
    .limit(1);
  if (!line || !auth.canAccessOrg(line.orgId)) return c.json({ error: 'Access to contract line denied' }, 403);

  try {
    const link = await linkPax8SubscriptionToContractLine({
      integrationId: integration.id,
      partnerId: integration.partnerId,
      subscriptionSnapshotId: body.subscriptionSnapshotId,
      contractLineId: body.contractLineId,
      syncEnabled: body.syncEnabled,
    });
    writeRouteAudit(c, {
      orgId: line.orgId,
      action: 'pax8.subscription.link_contract_line',
      resourceType: 'pax8_subscription_snapshot',
      resourceId: body.subscriptionSnapshotId,
      details: {
        integrationId: integration.id,
        partnerId: integration.partnerId,
        contractLineId: body.contractLineId,
        syncEnabled: body.syncEnabled,
      },
    });
    return c.json({ data: link });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

pax8Routes.delete('/subscriptions/link', partnerScopes, writePerm, requireMfa(), zValidator('json', unlinkSchema), async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');
  const [integration] = await db
    .select({ id: pax8Integrations.id, partnerId: pax8Integrations.partnerId })
    .from(pax8Integrations)
    .where(and(...integrationScopeConditions(auth, body.integrationId)))
    .limit(1);
  if (!integration) return c.json(PAX8_NOT_CONNECTED, 404);

  // Authorize on the subscription snapshot's org (unlink keys on the
  // subscription, and the link row may already be gone, so there is no contract
  // line to gate on). Also confirm the snapshot belongs to this integration.
  const [snapshot] = await db
    .select({ orgId: pax8SubscriptionSnapshots.orgId, integrationId: pax8SubscriptionSnapshots.integrationId })
    .from(pax8SubscriptionSnapshots)
    .where(eq(pax8SubscriptionSnapshots.id, body.subscriptionSnapshotId))
    .limit(1);
  if (!snapshot || snapshot.integrationId !== integration.id) return c.json({ error: 'Pax8 subscription not found' }, 404);
  if (snapshot.orgId && !auth.canAccessOrg(snapshot.orgId)) return c.json({ error: 'Access to subscription denied' }, 403);

  const result = await unlinkPax8Subscription({
    integrationId: integration.id,
    subscriptionSnapshotId: body.subscriptionSnapshotId,
  });
  writeRouteAudit(c, {
    orgId: snapshot.orgId ?? undefined,
    action: 'pax8.subscription.unlink_contract_line',
    resourceType: 'pax8_subscription_snapshot',
    resourceId: body.subscriptionSnapshotId,
    details: { integrationId: integration.id },
  });
  return c.json({ data: result });
});
