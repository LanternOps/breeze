/**
 * Documentation (Weavestream) integration routes: /api/v1/documentation
 *
 * Partner-scoped, modeled on the native CIPP / Pax8 integrations.
 * One Weavestream connection per partner; each Breeze org maps to one
 * Weavestream company through documentation_company_mappings.
 *
 * Phases 1 + 2:
 *  1. Connection card + client mapping (Breeze org -> Weavestream company).
 *  2. Read-only browse of Files, Security, Backup, Passwords, and KBs
 *     through the mapped company. Breeze is the control surface;
 *     Weavestream is the store. No writes to Weavestream happen here.
 * Phase 3 (driver sync) and Phase 4 (reveal/copy audit) are follow-ons.
 */
import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  authMiddleware,
  requireMfa,
  requirePermission,
  requireScope,
  withAuthDbAccessContext,
  type AuthContext,
} from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../services/partnerWideAccess';
import {
  documentationCompanyMappings,
  documentationIntegrations,
  organizations,
} from '../db/schema';
import {
  decryptDocumentationApiKey,
  encryptDocumentationApiKey,
  fetchDocumentationCompanies,
  fetchDocumentationSection,
  isDocumentationSection,
  type DocumentationSection,
} from '../services/documentationClient';

export const documentationRoutes = new Hono();

const readPerm = requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action);
const writePerm = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);
const partnerScopes = requireScope('partner', 'system');

const connectionSchema = z.object({
  baseUrl: z.string().url().max(500).optional(),
  apiKey: z.string().min(1).max(5000).optional(),
  isActive: z.boolean().optional(),
});

const mappingSchema = z.object({
  weavestreamCompanyId: z.string().min(1).max(128),
  weavestreamCompanyName: z.string().min(1).max(255).optional(),
  orgId: z.string().guid().nullable(),
  ignored: z.boolean().optional(),
});

function partnerIdOf(auth: AuthContext, requested?: string): { partnerId: string } | { error: string; status: 400 | 403 } {
  if (auth.scope === 'partner') {
    if (!auth.partnerId) return { error: 'Partner context required', status: 403 };
    return { partnerId: auth.partnerId };
  }
  if (auth.scope === 'system') {
    if (!requested) return { error: 'partnerId is required for system scope', status: 400 };
    return { partnerId: requested };
  }
  return { error: 'Documentation integrations are managed at partner scope', status: 403 };
}

function requirePartnerWideWrite(auth: AuthContext): string | null {
  if (canManagePartnerWidePolicies(auth)) return null;
  return PARTNER_WIDE_WRITE_DENIED_MESSAGE;
}

async function findAnyConnection(auth: AuthContext, partnerId: string) {
  return withAuthDbAccessContext(auth, async () => {
    const [row] = await db
      .select()
      .from(documentationIntegrations)
      .where(eq(documentationIntegrations.partnerId, partnerId))
      .limit(1);
    return row ?? null;
  });
}

documentationRoutes.use('*', authMiddleware);

documentationRoutes.get('/connection', partnerScopes, readPerm, async (c) => {
  const auth = c.get('auth') as AuthContext;
  const resolved = partnerIdOf(auth, c.req.query('partnerId'));
  if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
  const conn = await findAnyConnection(auth, resolved.partnerId);
  if (!conn) return c.json({ connected: false });
  return c.json({
    connected: true,
    baseUrl: conn.baseUrl,
    isActive: conn.isActive,
    hasApiKey: Boolean(conn.apiKeyEncrypted),
    lastTestedAt: conn.lastTestedAt,
    lastTestStatus: conn.lastTestStatus,
    lastTestError: conn.lastTestError,
  });
});

documentationRoutes.put(
  '/connection',
  partnerScopes,
  writePerm,
  requireMfa(),
  zValidator('json', connectionSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const denied = requirePartnerWideWrite(auth);
    if (denied) return c.json({ error: denied }, 403);
    const resolved = partnerIdOf(auth, c.req.query('partnerId'));
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const body = c.req.valid('json');

    const existing = await findAnyConnection(auth, resolved.partnerId);
    const baseUrl = body.baseUrl ?? existing?.baseUrl;
    if (!baseUrl) return c.json({ error: 'baseUrl is required' }, 400);
    // Changing the origin invalidates a stored key minted for the old one.
    if (existing && body.baseUrl && body.baseUrl !== existing.baseUrl && !body.apiKey) {
      return c.json({ error: 'apiKey must be re-entered when changing baseUrl' }, 400);
    }
    let apiKeyEncrypted = existing?.apiKeyEncrypted ?? null;
    if (body.apiKey) {
      apiKeyEncrypted = encryptDocumentationApiKey(body.apiKey);
      if (!apiKeyEncrypted) return c.json({ error: 'Failed to encrypt Weavestream API key' }, 500);
    }
    if (!apiKeyEncrypted) return c.json({ error: 'apiKey is required' }, 400);

    await withAuthDbAccessContext(auth, async () => {
      if (existing) {
        await db
          .update(documentationIntegrations)
          .set({
            baseUrl,
            apiKeyEncrypted: apiKeyEncrypted!,
            isActive: body.isActive ?? existing.isActive,
            updatedAt: new Date(),
          })
          .where(eq(documentationIntegrations.id, existing.id));
      } else {
        await db.insert(documentationIntegrations).values({
          partnerId: resolved.partnerId,
          baseUrl,
          apiKeyEncrypted: apiKeyEncrypted!,
          isActive: body.isActive ?? true,
        });
      }
    });
    return c.json({ ok: true });
  },
);

documentationRoutes.post('/connection/test', partnerScopes, writePerm, requireMfa(), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const denied = requirePartnerWideWrite(auth);
  if (denied) return c.json({ error: denied }, 403);
  const resolved = partnerIdOf(auth, c.req.query('partnerId'));
  if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
  const conn = await findAnyConnection(auth, resolved.partnerId);
  if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
  if (!conn.apiKeyEncrypted) return c.json({ error: 'No Weavestream API key saved' }, 400);
  const apiKey = decryptDocumentationApiKey(conn.apiKeyEncrypted);
  if (!apiKey) return c.json({ error: 'Failed to decrypt Weavestream API key' }, 500);
  try {
    const companies = await fetchDocumentationCompanies(conn.baseUrl, apiKey);
    await withAuthDbAccessContext(auth, async () => {
      await db
        .update(documentationIntegrations)
        .set({ lastTestedAt: new Date(), lastTestStatus: 'ok', lastTestError: null, updatedAt: new Date() })
        .where(eq(documentationIntegrations.id, conn.id));
    });
    return c.json({ ok: true, companies: companies.length });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await withAuthDbAccessContext(auth, async () => {
      await db
        .update(documentationIntegrations)
        .set({ lastTestedAt: new Date(), lastTestStatus: 'error', lastTestError: message, updatedAt: new Date() })
        .where(eq(documentationIntegrations.id, conn.id));
    });
    return c.json({ ok: false, error: message }, 502);
  }
});

documentationRoutes.get('/companies', partnerScopes, readPerm, async (c) => {
  const auth = c.get('auth') as AuthContext;
  const resolved = partnerIdOf(auth, c.req.query('partnerId'));
  if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
  const { mappings, orgs } = await withAuthDbAccessContext(auth, async () => {
    const mappings = await db
      .select({
        id: documentationCompanyMappings.id,
        weavestreamCompanyId: documentationCompanyMappings.weavestreamCompanyId,
        weavestreamCompanyName: documentationCompanyMappings.weavestreamCompanyName,
        orgId: documentationCompanyMappings.orgId,
        ignored: documentationCompanyMappings.ignored,
      })
      .from(documentationCompanyMappings)
      .where(eq(documentationCompanyMappings.partnerId, resolved.partnerId));
    const orgs = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(
        and(
          eq(organizations.partnerId, resolved.partnerId),
          isNull(organizations.deletedAt),
          sql`${organizations.status} NOT IN ('archived', 'purging', 'merging')`,
          sql`${organizations.type} = 'customer'`,
        ),
      );
    return { mappings, orgs };
  });
  return c.json({ mappings, orgs });
});

documentationRoutes.get('/companies/discover', partnerScopes, readPerm, async (c) => {
  const auth = c.get('auth') as AuthContext;
  const resolved = partnerIdOf(auth, c.req.query('partnerId'));
  if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
  const conn = await findAnyConnection(auth, resolved.partnerId);
  if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
  if (!conn.apiKeyEncrypted) return c.json({ error: 'No Weavestream API key saved' }, 400);
  const apiKey = decryptDocumentationApiKey(conn.apiKeyEncrypted);
  if (!apiKey) return c.json({ error: 'Failed to decrypt Weavestream API key' }, 500);
  try {
    const companies = await fetchDocumentationCompanies(conn.baseUrl, apiKey);
    return c.json({ companies });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});

documentationRoutes.put(
  '/mappings',
  partnerScopes,
  writePerm,
  requireMfa(),
  zValidator('json', mappingSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const denied = requirePartnerWideWrite(auth);
    if (denied) return c.json({ error: denied }, 403);
    const resolved = partnerIdOf(auth, c.req.query('partnerId'));
    if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
    const body = c.req.valid('json');
    const conn = await findAnyConnection(auth, resolved.partnerId);
    if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);

    await withAuthDbAccessContext(auth, async () => {
      const existing = await db
        .select({ id: documentationCompanyMappings.id })
        .from(documentationCompanyMappings)
        .where(
          and(
            eq(documentationCompanyMappings.integrationId, conn.id),
            eq(documentationCompanyMappings.weavestreamCompanyId, body.weavestreamCompanyId),
          ),
        )
        .limit(1);
      if (existing[0]) {
        await db
          .update(documentationCompanyMappings)
          .set({
            orgId: body.orgId ?? null,
            ignored: body.ignored ?? false,
            weavestreamCompanyName: body.weavestreamCompanyName ?? undefined,
            updatedAt: new Date(),
          })
          .where(eq(documentationCompanyMappings.id, existing[0].id));
      } else {
        await db.insert(documentationCompanyMappings).values({
          integrationId: conn.id,
          partnerId: resolved.partnerId,
          weavestreamCompanyId: body.weavestreamCompanyId,
          weavestreamCompanyName: body.weavestreamCompanyName,
          orgId: body.orgId ?? null,
          ignored: body.ignored ?? false,
        });
      }
    });
    return c.json({ ok: true });
  },
);

documentationRoutes.get('/browse/:section', partnerScopes, readPerm, async (c) => {
  const auth = c.get('auth') as AuthContext;
  const resolved = partnerIdOf(auth, c.req.query('partnerId'));
  if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
  const section = c.req.param('section');
  if (!section || !isDocumentationSection(section)) return c.json({ error: `Unknown documentation section: ${section}` }, 400);
  const orgId = c.req.query('orgId');
  if (!orgId) return c.json({ error: 'orgId query parameter is required' }, 400);

  const conn = await findAnyConnection(auth, resolved.partnerId);
  if (!conn) return c.json({ error: 'No Weavestream connection' }, 404);
  if (!conn.apiKeyEncrypted) return c.json({ error: 'No Weavestream API key saved' }, 400);
  const apiKey = decryptDocumentationApiKey(conn.apiKeyEncrypted);
  if (!apiKey) return c.json({ error: 'Failed to decrypt Weavestream API key' }, 500);

  const mapping = await withAuthDbAccessContext(auth, async () => {
    const [row] = await db
      .select({ weavestreamCompanyId: documentationCompanyMappings.weavestreamCompanyId })
      .from(documentationCompanyMappings)
      .where(
        and(
          eq(documentationCompanyMappings.integrationId, conn.id),
          eq(documentationCompanyMappings.orgId, orgId),
          eq(documentationCompanyMappings.ignored, false),
        ),
      )
      .limit(1);
    return row ?? null;
  });
  if (!mapping) return c.json({ error: 'No Weavestream company mapped to this client' }, 404);

  try {
    const items = await fetchDocumentationSection(
      conn.baseUrl,
      apiKey,
      mapping.weavestreamCompanyId,
      section as DocumentationSection,
    );
    return c.json({ section, orgId, companyId: mapping.weavestreamCompanyId, items });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
});
