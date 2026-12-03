import { and, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { db } from '../db';
import { organizations } from '../db/schema';
import { zValidator } from '../lib/validation';
import { authMiddleware, requireInteractiveSession, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { writeRouteAudit } from '../services/auditEvents';
import { buildHeader, getSignKey, getVerifyKey } from '../services/jwt';
import { PERMISSIONS } from '../services/permissions';
import { canMutateOrgWideGovernance } from '../services/siteCeilingAccess';
import { eligibleSoftwarePolicyRolloutOrg, previewAdditiveSoftwarePolicies } from '../services/softwarePolicyRollout';

const ISSUER = 'breeze';
const AUDIENCE = 'breeze-additive-software-policy-preview';
const PREVIEW_TTL_SECONDS = 15 * 60;

export const softwarePolicyRolloutRoutes = new Hono();
softwarePolicyRolloutRoutes.use('*', authMiddleware);
softwarePolicyRolloutRoutes.use('*', requireScope('organization', 'partner', 'system'));

const requireOrganizationWrite = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);
const requireDeviceRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireDeviceExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);
const requirePamManagePolicy = requirePermission(PERMISSIONS.PAM_MANAGE_POLICY.resource, PERMISSIONS.PAM_MANAGE_POLICY.action);
const orgParamSchema = z.object({ orgId: z.string().guid() });
const previewQuerySchema = z.object({ offset: z.coerce.number().int().min(0).optional() });

function canManageRollout(c: Context, orgId: string): boolean {
  const auth = c.get('auth');
  return auth.canAccessOrg(orgId)
    && canMutateOrgWideGovernance(auth)
    && !Array.isArray(c.get('permissions')?.allowedSiteIds);
}

async function createPreviewToken(orgId: string, userId: string, fingerprint: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const signKey = getSignKey();
  return new SignJWT({ orgId, fingerprint })
    .setProtectedHeader(buildHeader(signKey.kid))
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(userId)
    .setIssuedAt(now)
    .setExpirationTime(now + PREVIEW_TTL_SECONDS)
    .sign(signKey.key);
}

async function readPreviewFingerprint(token: string, orgId: string, userId: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, getVerifyKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
      subject: userId,
      algorithms: ['HS256'],
      requiredClaims: ['exp', 'iat'],
    });
    if (payload.orgId !== orgId || typeof payload.fingerprint !== 'string') return null;
    return payload.fingerprint;
  } catch {
    return null;
  }
}

function stalePreview(c: Context) {
  return c.json({
    error: 'The impact preview has expired or changed. Review a new preview before enabling additive software policies.',
    code: 'STALE_ADDITIVE_SOFTWARE_POLICY_PREVIEW',
  }, 409);
}

softwarePolicyRolloutRoutes.get(
  '/:orgId/preview',
  requireInteractiveSession(),
  requireOrganizationWrite,
  requireDeviceRead,
  requirePamManagePolicy,
  zValidator('param', orgParamSchema),
  zValidator('query', previewQuerySchema),
  async (c) => {
    const { orgId } = c.req.valid('param');
    if (!canManageRollout(c, orgId)) return c.json({ error: 'Organization-wide access is required' }, 403);

    const { offset } = c.req.valid('query');
    const preview = await previewAdditiveSoftwarePolicies(orgId, offset);
    if (!preview) return c.json({ error: 'Organization not found' }, 404);

    const { fingerprint, ...data } = preview;
    const previewToken = data.enabled ? null : await createPreviewToken(orgId, c.get('auth').user.id, fingerprint);
    c.header('Cache-Control', 'no-store');
    return c.json({ ...data, previewToken, previewVersion: fingerprint });
  },
);

softwarePolicyRolloutRoutes.post(
  '/:orgId/enable',
  requireInteractiveSession(),
  requireOrganizationWrite,
  requireDeviceRead,
  requirePamManagePolicy,
  requireDeviceExecute,
  requireMfa(),
  zValidator('param', orgParamSchema),
  zValidator('json', z.object({ previewToken: z.string().min(1).max(2048) })),
  async (c) => {
    const { orgId } = c.req.valid('param');
    if (!canManageRollout(c, orgId)) return c.json({ error: 'Organization-wide access is required' }, 403);

    const { previewToken } = c.req.valid('json');
    const fingerprint = await readPreviewFingerprint(previewToken, orgId, c.get('auth').user.id);
    if (!fingerprint) return stalePreview(c);

    const preview = await previewAdditiveSoftwarePolicies(orgId);
    if (!preview) return c.json({ error: 'Organization not found' }, 404);
    if (preview.enabled) return c.json({ enabled: true });
    if (preview.fingerprint !== fingerprint) return stalePreview(c);

    const [updated] = await db.update(organizations)
      .set({ additiveSoftwarePoliciesEnabled: true, updatedAt: new Date() })
      .where(and(eligibleSoftwarePolicyRolloutOrg(orgId), eq(organizations.additiveSoftwarePoliciesEnabled, false)))
      .returning({ id: organizations.id });
    if (!updated) {
      const [current] = await db.select({ enabled: organizations.additiveSoftwarePoliciesEnabled })
        .from(organizations).where(eligibleSoftwarePolicyRolloutOrg(orgId)).limit(1);
      if (!current) return c.json({ error: 'Organization not found' }, 404);
      if (!current.enabled) return stalePreview(c);
      return c.json({ enabled: true });
    }

    writeRouteAudit(c, {
      orgId,
      action: 'organization.additive_software_policies_enabled',
      resourceType: 'organization',
      resourceId: orgId,
      details: preview.summary,
    });
    return c.json({ enabled: true });
  },
);
