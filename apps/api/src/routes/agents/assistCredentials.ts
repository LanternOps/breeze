import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { db, withDbAccessContext } from '../../db';
import { zValidator } from '../../lib/validation';
import type { devices } from '../../db/schema';
import { checkDeviceStatus, checkDeviceTokenSuspension } from '../../middleware/deviceCredentialLifecycle';
import { selectOwnDeviceRowForUpdate } from '../../services/agentOwnDeviceRow';
import { deviceMayMint } from '../../services/assistRollout';
import {
  mintPrincipalToken, PRINCIPAL_KEY_MAX_LENGTH, PRINCIPAL_KINDS, principalKeyMatchesKind, principalRateLimitSuffix, revokePrincipalTokens,
} from '../../services/helperPrincipalTokens';
import { buildHelperConfigUpdate } from '../../services/helperSettings';
import { rateLimiter, type RateLimitResult } from '../../services/rate-limit';
import { getRedis } from '../../services/redis';

export const assistCredentialRoutes = new Hono();
const MINT_WINDOW_SECONDS = 3600;

function mintRateLimited(c: Context, scope: 'owner' | 'device', limit: RateLimitResult) {
  const waitMs = (limit.resetAt?.getTime() ?? NaN) - Date.now();
  // If the refund failed, expiry of the oldest entry may still leave the bucket full.
  const seconds = Number.isFinite(waitMs) && !limit.entries?.length
    ? Math.max(1, Math.ceil(waitMs / 1000))
    : MINT_WINDOW_SECONDS;
  return c.json({ code: 'rate_limited', scope }, 429, { 'Retry-After': String(seconds) });
}

const mintBody = z.object({
  principalKey: z.string().max(PRINCIPAL_KEY_MAX_LENGTH),
  principalKind: z.enum(PRINCIPAL_KINDS),
  displayUsername: z.string().max(256).optional(),
  winSessionId: z.number().int().min(0).max(2147483647).optional(),
}).refine(body => principalKeyMatchesKind(body.principalKey, body.principalKind), {
  path: ['principalKey'], message: 'Principal key must match the account kind',
});

const authorizeAgent: MiddlewareHandler = async (c, next) => {
  const agent = c.get('agent');
  if (!agent || agent.agentId !== c.req.param('id')) return c.json({ error: 'Device not found' }, 404);
  if (agent.role !== 'agent' || agent.tenantDraining || agent.deviceUninstallDraining || agent.isPreAssignment) {
    return c.json({ error: 'Agent cannot manage Assist credentials' }, 403);
  }
  if (!agent.authTokenHash || c.get('agentTokenRotationRequired') || c.get('agentPendingTokenPresented')) {
    return c.json({ error: 'Current agent credential required' }, 401);
  }
  await next();
};

function withCurrentAgentDevice(c: Context, work: (device: typeof devices.$inferSelect) => Promise<Response>) {
  const agent = c.get('agent');
  return withDbAccessContext({
    scope: 'organization',
    orgId: agent.orgId,
    accessibleOrgIds: [agent.orgId],
    currentPartnerId: agent.partnerId,
    accessiblePartnerIds: [],
  }, async () => {
    // This lock covers the current-hash comparison, revocation and insertion.
    const device = await selectOwnDeviceRowForUpdate(db, agent);
    if (!device) return c.json({ error: 'Device not found' }, 404);
    if (device.agentTokenHash !== agent.authTokenHash || checkDeviceTokenSuspension(device)) {
      return c.json({ error: 'Current agent credential required' }, 401);
    }
    if (checkDeviceStatus(device)) return c.json({ error: 'Device cannot manage Assist credentials' }, 403);
    return work(device);
  });
}

assistCredentialRoutes.post('/:id/assist-credentials', authorizeAgent, zValidator('json', mintBody), async c => {
  const agent = c.get('agent');
  const body = c.req.valid('json');
  const redis = getRedis();
  const deviceKey = `assist_mint:${agent.deviceId}`;
  const ownerKey = `${deviceKey}:${principalRateLimitSuffix(body.principalKey)}`;
  // A refused attempt must not extend the wait advertised by its bucket.
  const ownerLimit = await rateLimiter(redis, ownerKey, 6, MINT_WINDOW_SECONDS, 1, { refundOnReject: true });
  if (!ownerLimit.allowed) return mintRateLimited(c, 'owner', ownerLimit);
  const deviceLimit = await rateLimiter(redis, deviceKey, 60, MINT_WINDOW_SECONDS, 1, { refundOnReject: true });
  if (!deviceLimit.allowed) return mintRateLimited(c, 'device', deviceLimit);

  return withCurrentAgentDevice(c, async device => {
    if (!deviceMayMint(device, agent.partnerId)
      || !(await buildHelperConfigUpdate(device.id, device.orgId, { skipCacheRead: true, skipCacheWrite: true, revokeOnDisable: true })).enabled) {
      return c.json({ code: 'assist_identity_off' }, 403);
    }
    const issued = await mintPrincipalToken({
      deviceId: device.id, orgId: device.orgId, agentId: device.agentId, ownershipEpoch: device.ownershipEpoch,
      principalKey: body.principalKey, principalKind: body.principalKind,
      displayUsername: body.displayUsername ?? null, winSessionId: body.winSessionId ?? null,
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ issuanceId: issued.id, token: issued.token, expiresAt: issued.expiresAt.toISOString() }, 201);
  });
});

assistCredentialRoutes.post('/:id/assist-credentials/revoke', authorizeAgent,
  zValidator('json', z.object({ issuanceId: z.uuid(), reason: z.literal('session_ended') })), async c => {
    const body = c.req.valid('json');
    return withCurrentAgentDevice(c, async device => {
      await revokePrincipalTokens(device.id, body);
      return c.body(null, 204);
    });
  });
