import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db, withDbTransaction } from '../../db';
import { readWithPartnerAxisVisibility } from '../../db/partnerAxisRead';
import { clientAiOrgPolicies, clientAiTenantMappings } from '../../db/schema/clientAi';
import { organizations, partners } from '../../db/schema/orgs';
import { authMiddleware, requireMfa, requirePermission } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { PERMISSIONS } from '../../services/permissions';
import { CLIENT_AI_ENTRA_CLIENT_ID } from '../../config/env';
import { resolveScopedOrgId } from '../c2c/helpers';
import { getOrgPolicy } from '../../services/clientAiPolicy';
import {
  AI_TRANSCRIPT_RETENTION_ENFORCE,
  clientStubPredicate,
  countTranscriptPreview,
  transcriptCutoffIso,
} from '../../services/aiTranscriptRetentionPredicates';
import { transcriptPreviewDaysSchema } from '../../services/aiDataPolicy';
import { isPgUniqueViolation } from '../../utils/pgErrors';
import { lockPortalEntraOrgMappings } from '../../services/portalEntraTenantProof';
import { auditPortalPasswordFallback } from '../../services/portalPasswordFallback';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { putPolicySchema, putTenantMappingSchema } from './schemas';
import { onlyRetryablePatternCheckIssues } from '@breeze/shared/validators';
import { clientAiAdminAddinRoutes } from './adminAddins';
import { clientAiAdminOrgRoutes } from './adminOrgs';
import { clientAiAdminSessionRoutes } from './adminSessions';
import { clientAiAdminUsageRoutes } from './adminUsage';
import { clientAiAdminTemplateRoutes } from './adminTemplates';

import { managedOrgRefusal } from '../../services/unassignedPool/protectedOrg';
/**
 * MSP-facing admin surface for Breeze AI for Office (spec §9, consumed by the
 * Plan-4 dashboard): tenant mapping + per-org policy. Mirrors routes/m365.ts:
 * group authMiddleware, feature 404 gate, ORGS_READ/ORGS_WRITE permissions,
 * MFA on every mapping and policy mutation, writeRouteAudit on writes.
 *
 * The tenant mapping and the policy apply to the whole organization, so their
 * writes also require a caller with no site or exact-device restriction
 * (`canMutateOrgWideGovernance`).
 *
 * Org access: resolveScopedOrgId(auth, :orgId) returns null when the caller
 * cannot access the org → respond 404 (never reveal cross-tenant existence).
 */

export const clientAiAdminRoutes = new Hono();

const requireOrgsRead = requirePermission(
  PERMISSIONS.ORGS_READ.resource,
  PERMISSIONS.ORGS_READ.action
);
const requireOrgsWrite = requirePermission(
  PERMISSIONS.ORGS_WRITE.resource,
  PERMISSIONS.ORGS_WRITE.action
);

clientAiAdminRoutes.use('*', authMiddleware);

// Whole group is dark unless the add-in app registration is configured.
// Secondary defense-in-depth: a partner whose AI for Office entitlement is
// disabled cannot reach the admin config surface. System callers (no partnerId)
// are not partner-scoped and pass this layer unconditionally.
// Both answer the same 404 and sentence; the code tells the page which switch it is.
clientAiAdminRoutes.use('*', async (c, next) => {
  if (!CLIENT_AI_ENTRA_CLIENT_ID) {
    return c.json({ error: 'Breeze AI for Office is not enabled', code: 'client_ai_not_configured' }, 404);
  }
  const auth = c.get('auth');
  if (auth?.partnerId) {
    const partnerId = auth.partnerId;
    // Read under a SYSTEM context (#2822). This group applies authMiddleware
    // only — no requireScope — and every route below routes through
    // resolveScopedOrgId, which explicitly supports ORGANIZATION scope. An
    // org-scoped caller carries a non-null auth.partnerId but
    // accessiblePartnerIds = [], so the ambient-context read returned zero rows
    // and this gate 404'd the entire /client-ai/admin surface for every
    // org-scoped user even when their partner's entitlement was ON — a fail-
    // closed outage indistinguishable from the genuine "not enabled" response.
    // Pinned to the verified JWT's partnerId, so this does not widen which
    // partner is legible.
    const [partner] = await readWithPartnerAxisVisibility(() =>
      db
        .select({ aiForOfficeEnabled: partners.aiForOfficeEnabled })
        .from(partners)
        .where(eq(partners.id, partnerId))
        .limit(1)
    );
    if (!partner?.aiForOfficeEnabled) {
      return c.json({ error: 'Breeze AI for Office is not enabled', code: 'client_ai_partner_not_enabled' }, 404);
    }
  }
  await next();
});

function toMappingResponse(row: typeof clientAiTenantMappings.$inferSelect) {
  return {
    id: row.id,
    orgId: row.orgId,
    entraTenantId: row.entraTenantId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ── Tenant mapping ────────────────────────────────────────────────────────────

clientAiAdminRoutes.get('/orgs/:orgId/tenant-mapping', requireOrgsRead, async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.param('orgId'));
  if (!orgId) return c.json({ error: 'Organization not found' }, 404);

  const [row] = await db
    .select()
    .from(clientAiTenantMappings)
    .where(eq(clientAiTenantMappings.orgId, orgId))
    .limit(1);

  return c.json({ mapping: row ? toMappingResponse(row) : null });
});

clientAiAdminRoutes.put(
  '/orgs/:orgId/tenant-mapping',
  requireOrgsWrite,
  requireMfa(),
  zValidator('json', putTenantMappingSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const orgId = resolveScopedOrgId(auth, c.req.param('orgId'));
    if (!orgId) return c.json({ error: 'Organization not found' }, 404);
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    const { entraTenantId } = c.req.valid('json');
    const now = new Date();

    let row: typeof clientAiTenantMappings.$inferSelect | undefined;
    let before: { entraTenantId: string; provenAt: Date | null } | undefined;
    try {
      // Savepoint so the caught unique violation cannot poison the request
      // transaction and turn the 409 into a 500 at commit (#11203).
      [row] = await withDbTransaction(async () => {
        // This upsert can CREATE the org's mapping. An org merge's FOR UPDATE
        // cannot lock that row in advance, so take the per-org lock the merge
        // holds for both its orgs (portal registration W4, plan D8 / OD7).
        // Without it, a mapping created for an unmapped survivor mid-merge
        // would make keep-survivor drop the loser's proven mapping. Released
        // with the savepoint if the upsert fails, else held to request commit.
        await lockPortalEntraOrgMappings([orgId]);
        // Under the org lock: whether this upsert repoints a PROVEN mapping,
        // whose proof the repoint trigger then clears (#11582).
        [before] = await db
          .select({ entraTenantId: clientAiTenantMappings.entraTenantId, provenAt: clientAiTenantMappings.provenAt })
          .from(clientAiTenantMappings)
          .where(eq(clientAiTenantMappings.orgId, orgId))
          .limit(1);
        return db
          .insert(clientAiTenantMappings)
          .values({
            orgId,
            entraTenantId: entraTenantId.toLowerCase(),
            createdBy: auth.user?.id ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: clientAiTenantMappings.orgId,
            set: { entraTenantId: entraTenantId.toLowerCase(), updatedAt: now },
          })
          .returning();
      });
    } catch (err) {
      // client_ai_tenant_mappings_tenant_uniq: the tenant is already mapped to
      // a DIFFERENT org. Deliberately opaque — do not reveal which org.
      if (isPgUniqueViolation(err, 'client_ai_tenant_mappings_tenant_uniq')) {
        return c.json({ error: 'tenant_already_mapped' }, 409);
      }
      throw err;
    }

    if (!row) return c.json({ error: 'Failed to save tenant mapping' }, 500);

    writeRouteAudit(c, {
      orgId,
      action: 'client_ai.tenant_mapping.upsert',
      resourceType: 'client_ai_tenant_mapping',
      resourceId: row.id,
      resourceName: row.entraTenantId,
      details: { entraTenantId: row.entraTenantId },
    });
    // The proof was on the old tenant and the trigger cleared it: portal
    // Microsoft sign-in falls back to password for this org (W4 D2, #11582).
    if (before?.provenAt && !row.provenAt) {
      await auditPortalPasswordFallback(c, { orgId, tenantId: before.entraTenantId, cause: 'ai_for_office_mapping_changed' });
    }

    return c.json({ mapping: toMappingResponse(row) });
  }
);

clientAiAdminRoutes.delete(
  '/orgs/:orgId/tenant-mapping',
  requireOrgsWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const orgId = resolveScopedOrgId(auth, c.req.param('orgId'));
    if (!orgId) return c.json({ error: 'Organization not found' }, 404);

    const [row] = await db
      .delete(clientAiTenantMappings)
      .where(eq(clientAiTenantMappings.orgId, orgId))
      .returning();

    if (row) {
      writeRouteAudit(c, {
        orgId,
        action: 'client_ai.tenant_mapping.delete',
        resourceType: 'client_ai_tenant_mapping',
        resourceId: row.id,
        resourceName: row.entraTenantId,
      });
      // The row carried the portal tenant proof (D1): Microsoft sign-in falls back (#11582).
      if (row.provenAt) {
        await auditPortalPasswordFallback(c, { orgId, tenantId: row.entraTenantId, cause: 'ai_for_office_mapping_removed' });
      }
    }

    return c.json({ mapping: null });
  }
);

// ── Policy ────────────────────────────────────────────────────────────────────

clientAiAdminRoutes.get('/orgs/:orgId/policy', requireOrgsRead, async (c) => {
  const auth = c.get('auth');
  const orgId = resolveScopedOrgId(auth, c.req.param('orgId'));
  if (!orgId) return c.json({ error: 'Organization not found' }, 404);

  const policy = await getOrgPolicy(orgId);
  // The editor says whose policy it changes.
  const [org] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return c.json({ policy, orgName: org?.name ?? null });
});

/**
 * Preview of the client-AI transcript window (#4342 W4): how many of the
 * org's client (AI for Office) sessions are past window N today, counted with
 * the retention job's own predicate. Same auth and org resolution as the
 * policy GET above (ORGS_READ; inaccessible org → 404). Request path only:
 * the count runs under the caller's RLS, never a system escape.
 */
clientAiAdminRoutes.get(
  '/orgs/:orgId/policy/transcript-retention-preview',
  requireOrgsRead,
  zValidator('query', z.object({ days: transcriptPreviewDaysSchema })),
  async (c) => {
    const auth = c.get('auth');
    const orgId = resolveScopedOrgId(auth, c.req.param('orgId'));
    if (!orgId) return c.json({ error: 'Organization not found' }, 404);
    const { days } = c.req.valid('query');
    const now = new Date();
    const { eligible, capped } = await countTranscriptPreview(
      clientStubPredicate(orgId, transcriptCutoffIso(days, now), now),
    );
    return c.json({ eligible, capped, enforced: AI_TRANSCRIPT_RETENTION_ENFORCE });
  }
);

clientAiAdminRoutes.put(
  '/orgs/:orgId/policy',
  requireOrgsWrite,
  requireMfa(),
  zValidator('json', putPolicySchema, (result, c) => {
    // DLP custom-rule checks share a per-turn time budget across requests.
    // A refusal only because it was spent says nothing about the patterns:
    // answer "try again", not a validation error.
    if (!result.success && onlyRetryablePatternCheckIssues(result.error.issues)) {
      c.header('Retry-After', '1');
      return c.json({ error: 'Pattern checks are busy. Try again in a moment.', code: 'pattern_check_busy' }, 503);
    }
  }),
  async (c) => {
    const auth = c.get('auth');
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const orgId = resolveScopedOrgId(auth, c.req.param('orgId'));
    if (!orgId) return c.json({ error: 'Organization not found' }, 404);
    const managedOrg = await managedOrgRefusal(orgId);
    if (managedOrg) return c.json(managedOrg, 409);

    const body = c.req.valid('json');
    const now = new Date();

    // Only persist the knobs the caller provided; DB defaults fill the rest on
    // first insert, existing values survive on update.
    const set: Partial<typeof clientAiOrgPolicies.$inferInsert> = { updatedAt: now };
    if (body.enabled !== undefined) set.enabled = body.enabled;
    if (body.userAccess !== undefined) set.userAccess = body.userAccess;
    if (body.selectedUserIds !== undefined) set.selectedUserIds = body.selectedUserIds;
    if (body.allowedProviders !== undefined) set.allowedProviders = body.allowedProviders;
    if (body.writeMode !== undefined) set.writeMode = body.writeMode;
    if (body.writeApproval !== undefined) set.writeApproval = body.writeApproval;
    if (body.dlpConfig !== undefined) set.dlpConfig = body.dlpConfig;
    if (body.dailyBudgetCents !== undefined) set.dailyBudgetCents = body.dailyBudgetCents;
    if (body.monthlyBudgetCents !== undefined) set.monthlyBudgetCents = body.monthlyBudgetCents;
    if (body.perUserMessagesPerMinute !== undefined)
      set.perUserMessagesPerMinute = body.perUserMessagesPerMinute;
    if (body.orgMessagesPerHour !== undefined) set.orgMessagesPerHour = body.orgMessagesPerHour;
    if (body.retentionDays !== undefined) set.retentionDays = body.retentionDays;
    if (body.branding !== undefined) set.branding = body.branding;

    await db
      .insert(clientAiOrgPolicies)
      .values({ orgId, ...set })
      .onConflictDoUpdate({ target: clientAiOrgPolicies.orgId, set })
      .returning();

    const changedKeys = Object.keys(set).filter((k) => k !== 'updatedAt');
    writeRouteAudit(c, {
      orgId,
      action: 'client_ai.policy.update',
      resourceType: 'client_ai_org_policy',
      details: { changedKeys },
    });

    const policy = await getOrgPolicy(orgId);
    return c.json({ policy });
  }
);

// ── Plan-4 dashboard sub-routers (inherit group auth + dark-gate above) ──────
clientAiAdminRoutes.route('/', clientAiAdminOrgRoutes);
clientAiAdminRoutes.route('/', clientAiAdminAddinRoutes);
clientAiAdminRoutes.route('/', clientAiAdminSessionRoutes);
clientAiAdminRoutes.route('/', clientAiAdminUsageRoutes);
clientAiAdminRoutes.route('/', clientAiAdminTemplateRoutes);
