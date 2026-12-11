/**
 * Helper Auth Middleware
 *
 * Authenticates Breeze Helper (tray) requests using the helper-scoped
 * bearer token (brz_ prefix). Extracted from routes/helper/index.ts for
 * reuse (e.g. extension /helper/* routes); behavior unchanged.
 */

import type { MiddlewareHandler } from 'hono';
import { createHash } from 'crypto';
import { and, eq } from 'drizzle-orm';
import { captureException } from '../services/sentry';
import { db, runOutsideDbContext, withSystemDbAccessContext, withDbAccessContext, withDbTransaction, type DbAccessContext } from '../db';
import { devices, organizations } from '../db/schema';
import { isSelfManagedDbContextRoute } from './selfManagedDbContextRoutes';
import type { AuthContext } from './auth';
import { matchAgentTokenHash } from './agentAuth';
import { evaluateDeviceCredentialLifecycle } from './deviceCredentialLifecycle';
import { PARKED_DEVICE_REFUSAL } from './agentAuthParked';
import { isUnassignedPoolOrgType } from '../services/unassignedPool/orgType';
import { buildHelperConfigUpdate, type HelperSettings } from '../services/helperSettings';
import { isPrincipalToken, lookupLivePrincipalToken, type HelperPrincipalRow } from '../services/helperPrincipalTokens';
import { getServiceManagementMode, type ServiceManagementMode } from '../services/serviceManagement';
import { assistRequestsAvailability, deviceSignsInPerPerson } from '../services/assistRequests/availability';
import { assistRequestsStage } from '../services/assistRollout';
import { recordAgentCredentialUse } from '../services/agentCredentialUse';
import { helperBearerDeviceLookup, helperDeviceColumns } from '../services/deviceCredentialLookup';
import { HELPER_SOURCE_LIMIT, enforceCredentialLookupSourceLimit } from '../services/credentialLookupSourceLimit';
import type { PromptIdentitySupport } from '@breeze/shared/promptCatalog';

export interface HelperDevice {
  id: string;
  agentId: string;
  ownershipEpoch: number;
  serviceManagementMode: ServiceManagementMode | null;
  orgId: string;
  siteId: string;
  hostname: string;
  osType: string;
  osVersion: string;
  agentVersion: string;
  assistIdentityEnforcedAt: Date | null;
  assistPrincipalProtocolVersion: number;
}

declare module 'hono' {
  interface ContextVariableMap {
    helperDevice: HelperDevice;
    allowAssistPrincipal: boolean;
    helperPrincipal: Pick<HelperPrincipalRow, 'id' | 'principalKey' | 'principalKind' | 'displayUsername'> | null;
    /** Effective Helper enabled setting for the device, resolved by helperAuth. */
    helperEnabled: boolean;
    /** The device's effective Helper settings (#13240: the Assist fields for /helper/config). */
    helperSettings: HelperSettings;
    helperPromptPartnerName?: string;
    /** The partner's support contact for the assistant prompt. `null`: none on file. Unset: the lookup failed. */
    helperPromptSupport?: PromptIdentitySupport | null;
    /** Read-only recheck used by the personal chat tool at display time. */
    helperCanProposeRequest?: () => Promise<boolean>;
  }
}

/**
 * Answer for every helper route (core and extension /helper/*) when the
 * device's effective Helper setting is off. No route is exempt: no Helper
 * client polls a status route, and the agent stops and uninstalls the Helper
 * from the same setting on its next heartbeat. The code lets a client tell
 * this refusal apart from a credential failure.
 */
export const HELPER_DISABLED_REFUSAL = {
  error: 'Breeze Helper is disabled for this device by policy',
  code: 'helper_disabled',
} as const;

/**
 * Authenticate helper requests using the helper-scoped bearer token.
 * Similar to agentAuthMiddleware but sets helperDevice context
 * and creates a synthetic AuthContext for the streaming session manager.
 */
export const helperAuth: MiddlewareHandler = async (c, next) => {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Missing or invalid Authorization header' }, 401);
  }

  const token = authHeader.slice(7);
  if (!token.startsWith('brz_')) {
    return c.json({ error: 'Invalid agent token format' }, 401);
  }

  // `/api/v1/helper/` is outside the global per-IP limiter, so meter the
  // source before the system-context lookup a presented token triggers.
  const sourceRefusal = await enforceCredentialLookupSourceLimit(c, 'helper-auth', HELPER_SOURCE_LIMIT);
  if (sourceRefusal) return sourceRefusal;

  const tokenHash = createHash('sha256').update(token).digest('hex');

  const personal = isPrincipalToken(token);
  if (personal && !c.get('allowAssistPrincipal')) return c.json({ error: 'Invalid agent credentials' }, 401);

  const isChatTurn = c.req.method === 'POST' && /\/helper\/chat\/sessions(?:\/[^/]+\/messages)?\/?$/.test(c.req.path);
  const needsRequestMode = isChatTurn || /\/helper\/(?:config\/?$|requests(?:\/|$))/.test(c.req.path);
  // Core GET /helper/config (it opts into allowAssistPrincipal; extension
  // routes never do). Assist sends the device credential there, and the route
  // reports requests.state from the device's own per-person sign-in state.
  const isCoreConfigRead = c.get('allowAssistPrincipal') === true
    && c.req.method === 'GET' && /\/helper\/config\/?$/.test(c.req.path);
  const loadBinding = () => withSystemDbAccessContext(async () => {
    const principal = personal ? await lookupLivePrincipalToken(tokenHash) : null;
    if (personal && !principal) return null;

    // A per-person Assist token names its device; a device helper token is
    // found by its hash (each arm served by its own partial index).
    const [row] = principal
      ? await db
        .select(helperDeviceColumns)
        .from(devices)
        .innerJoin(organizations, eq(organizations.id, devices.orgId))
        .where(and(
          eq(devices.id, principal.deviceId),
          eq(devices.orgId, principal.orgId),
          eq(devices.agentId, principal.agentId),
          eq(devices.ownershipEpoch, principal.ownershipEpoch),
        ))
        .limit(1)
      : await helperBearerDeviceLookup(tokenHash);
    if (!row) return null;
    // The mode is read only when an answer depends on it: a per-person call on
    // a requests route, or the device credential on /config for a device that
    // signs people in per person inside the requests rollout.
    const needsMode = principal
      ? needsRequestMode
      : isCoreConfigRead && deviceSignsInPerPerson(row) && assistRequestsStage(row.partnerId ?? null);
    const serviceManagementMode = needsMode ? await getServiceManagementMode(row.partnerId) : null;
    return { device: row, principal, serviceManagementMode };
  });

  const binding = await loadBinding();
  if (!binding) return c.json({ error: 'Invalid agent credentials' }, 401);
  const { device, principal } = binding;
  if (!principal && !matchAgentTokenHash({
    agentTokenHash: device.helperTokenHash,
    previousTokenHash: device.previousHelperTokenHash,
    previousTokenExpiresAt: device.previousHelperTokenExpiresAt,
    pendingTokenHash: device.pendingHelperTokenHash,
    pendingTokenExpiresAt: device.pendingTokenExpiresAt,
    tokenHash,
  })) {
    return c.json({ error: 'Invalid agent credentials' }, 401);
  }

  // Shared device-credential lifecycle gate (middleware/deviceCredentialLifecycle.ts)
  // — the same predicates the agent REST middleware and the WS upgrade run.
  // Helper sessions are NOT an uninstall-delivery path (no drain surface, and no
  // decommissioned exception), so `allowDraining: false`: only a fully active
  // tenant keeps an interactive AI/remote Helper session, mirroring the WS
  // upgrade's refusal of a draining tenant.
  const lifecycle = await evaluateDeviceCredentialLifecycle(device, { allowDraining: false });
  if (lifecycle.denied) {
    switch (lifecycle.reason) {
      case 'decommissioned':
        return c.json({ error: 'Device has been decommissioned' }, 403);
      case 'quarantined':
        return c.json({ error: 'Device is quarantined pending admin approval' }, 403);
      // A suspended token and an inactive/severed tenant both return the SAME
      // opaque 401 as a stale credential (mirrors agentAuth): the Helper must
      // not be able to distinguish suspension from a bad token.
      default:
        return c.json({ error: 'Invalid agent credentials' }, 401);
    }
  }

  // Pre-assignment: a device parked in its partner's
  // holding org keeps credential rotation and lifecycle removal on the agent
  // REST surface and nothing else. A Helper session is interactive AI, tool and
  // remote surface, so the helper token issued at enrollment is refused until
  // the device is assigned. Same body as the agent REST refusal.
  if (isUnassignedPoolOrgType(device.organizationType)) {
    return c.json(PARKED_DEVICE_REFUSAL, 403);
  }

  // Principal requests resolve the authenticated device's effective policy
  // afresh so a cached enable cannot extend access after Assist is disabled.
  let helperEnabled: boolean;
  let settings: HelperSettings;
  try {
    settings = principal
      ? await withDbAccessContext(helperDbAccessContext(device), () => withDbTransaction(
        () => buildHelperConfigUpdate(device.id, device.orgId, { skipCacheRead: true, skipCacheWrite: true, revokeOnDisable: true }),
      ))
      : await withSystemDbAccessContext(() => buildHelperConfigUpdate(device.id, device.orgId, { revokeOnDisable: false }));
    helperEnabled = settings.enabled === true;
  } catch (err) {
    console.error('[helperAuth] failed to resolve effective helper settings:', err instanceof Error ? err.message : err);
    c.header('Retry-After', '30');
    return c.json({ error: 'Helper settings could not be loaded. Try again.' }, 503);
  }
  if (!helperEnabled) {
    return c.json(HELPER_DISABLED_REFUSAL, 403);
  }
  if (isChatTurn && principal && assistRequestsAvailability(binding, device.partnerId, settings, principal) === 'on') {
    c.set('helperCanProposeRequest', () => runOutsideDbContext(async () => {
      const live = await loadBinding();
      if (!live?.principal || live.principal.id !== principal.id || live.device.partnerId !== device.partnerId) return false;
      const lifecycle = await evaluateDeviceCredentialLifecycle(live.device, { allowDraining: false });
      if (lifecycle.denied || isUnassignedPoolOrgType(live.device.organizationType)) return false;
      const current = await withDbAccessContext(helperDbAccessContext(live.device), () =>
        buildHelperConfigUpdate(live.device.id, live.device.orgId, {
          skipCacheRead: true, skipCacheWrite: true, revokeOnDisable: false,
        }));
      return current.enabled && current.assistantEnabled !== false
        && assistRequestsAvailability(live, live.device.partnerId, current, live.principal) === 'on';
    }));
  }
  c.set('helperEnabled', helperEnabled);
  c.set('helperSettings', settings);
  c.set('helperPrincipal', principal && {
    id: principal.id, principalKey: principal.principalKey,
    principalKind: principal.principalKind, displayUsername: principal.displayUsername,
  });

  // #8318 §6.5: the helper credential counts as the install being alive, so
  // the reattach confirm's liveness read sees helper-only activity too.
  recordAgentCredentialUse(device.id);

  c.set('helperDevice', {
    id: device.id,
    agentId: device.agentId,
    ownershipEpoch: device.ownershipEpoch,
    serviceManagementMode: binding.serviceManagementMode,
    orgId: device.orgId,
    siteId: device.siteId,
    assistIdentityEnforcedAt: device.assistIdentityEnforcedAt,
    assistPrincipalProtocolVersion: device.assistPrincipalProtocolVersion,
    hostname: device.hostname,
    osType: device.osType,
    osVersion: device.osVersion,
    agentVersion: device.agentVersion,
  });

  // Set a synthetic auth context for the streaming session manager
  // Helper sessions use a synthetic "device" user identity
  const syntheticAuth: AuthContext = {
    // A Helper desktop session: authenticated by device credential, not by a
    // human login. `user.id` is the DEVICE id, so this context never denotes
    // a person even though it occupies the user slot.
    principal: { kind: 'helper', deviceId: device.id },
    user: {
      id: device.id, // Use device ID as the "user" ID for helper sessions
      email: `helper@${device.hostname}`,
      name: device.hostname,
      isPlatformAdmin: false,
    },
    token: {
      sub: device.id,
      email: `helper@${device.hostname}`,
      roleId: null,
      type: 'access' as const,
      scope: 'organization' as const,
      orgId: device.orgId,
      partnerId: null,
      iat: Math.floor(Date.now() / 1000),
      mfa: false,
    },
    partnerId: null,
    orgId: device.orgId,
    scope: 'organization',
    accessibleOrgIds: [device.orgId],
    orgCondition: (orgIdColumn) => eq(orgIdColumn, device.orgId),
    canAccessOrg: (orgId) => orgId === device.orgId,
    helperDeviceId: device.id,
    helperDevicePartnerId: device.partnerId,
  };

  c.set('auth', syntheticAuth);

  if (isChatTurn && settings.assistantEnabled !== false) {
    try {
      const { resolveDevicePromptIdentity } = await import('../services/promptIdentity');
      const identity = await resolveDevicePromptIdentity({ deviceId: device.id, orgId: device.orgId, partnerId: device.partnerId });
      if (identity.state === 'set' && identity.partnerName) c.set('helperPromptPartnerName', identity.partnerName);
      c.set('helperPromptSupport', identity.state === 'set' ? identity.support ?? null : null);
    } catch (error) {
      captureException(error, c, { service: 'helperPromptIdentity', orgId: device.orgId });
    }
  }

  // #3127 — the chat message-send route owns its DB context (it waits on a
  // blocked turn between two short ones; see selfManagedDbContextRoutes.ts), so
  // it must not inherit a request transaction held across that wait.
  if (isSelfManagedDbContextRoute(c.req.method, c.req.path)) {
    await next();
    return;
  }

  await withDbAccessContext(helperDbAccessContext(device), async () => {
    await next();
  });
};

/**
 * The org-scoped DB access context every helper request runs under. Exported so
 * a self-managed helper route re-enters exactly this context for each of its
 * short DB phases instead of re-deriving it by hand.
 */
export function helperDbAccessContext(
  device: { orgId: string; partnerId: string | null | undefined },
): DbAccessContext {
  return {
    scope: 'organization',
    orgId: device.orgId,
    accessibleOrgIds: [device.orgId],
    // Helper tokens have NO partner-AXIS access. This array gates
    // `breeze_has_partner_access`, which admits WRITES to partner-owned rows;
    // it stays empty, exactly as the agent sibling keeps it (agentAuth.ts) and
    // as the AuthContext design note requires (`helperDevicePartnerId` in
    // middleware/auth.ts: Helper tokens must never activate partner-wide RLS
    // branches). `currentPartnerId` below is a strictly separate, read-only
    // axis — do not merge the two. The partner-LLM BYOK read that needs the
    // partner runs under its own system context.
    accessiblePartnerIds: [],
    // Own partner — read-visibility of partner-wide catalog rows.
    currentPartnerId: device.partnerId ?? null,
  };
}
