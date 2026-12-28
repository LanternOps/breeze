import {
  M365_PERMISSION_PROFILES,
  type CanonicalAppRoleAssignment,
  type M365ApplicationGrant,
} from '@breeze/shared/m365';
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { isM365TenantSyncEnabled } from '../config/env';
import { zValidator } from '../lib/validation';
import {
  authMiddleware,
  requireMfa,
  requirePermission,
  type AuthContext,
} from '../middleware/auth';
import {
  deriveGrantHealth,
  type GrantHealthState,
  cancelCustomerGraphReadTenantConfirmation,
  continueCustomerGraphReadConsent,
  disconnectCustomerGraphReadConnection,
  initiateCustomerGraphReadConsent,
  initiateCustomerGraphReadUpgradeConsent,
  listCustomerGraphReadConnections,
  readPendingCustomerGraphReadTenantConfirmation,
  retestCustomerGraphReadConnection,
  type CustomerGraphReadConnectionSnapshot,
  type GrantHealth,
} from '../services/m365ControlPlane/connectionService';
import { buildM365ConsentBindingCookie } from '../services/m365ControlPlane/browserBinding';
import type { M365Availability } from '../services/m365ControlPlane/availability';
import { isM365CustomerGraphReadOnboardingEnabledForOrg, m365CustomerGraphReadOnboardingAvailability } from '../services/m365ControlPlane/runtimeConfig';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../services/partnerWideAccess';
import { PERMISSIONS } from '../services/permissions';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import {
  M365_CUSTOMER_GRAPH_READ_OUTCOMES,
  recordM365CustomerGraphReadEvent,
  type M365CustomerGraphReadOutcome,
} from '../services/m365ControlPlane/metrics';
import { ON_DEMAND_SYNC_DOMAINS, requestOnDemandSync } from '../services/m365Sync/lifecycle';
import { consumeOnDemandSyncSlot, releaseOnDemandSyncSlot } from '../services/m365Sync/onDemandLimiter';
import { loadSyncSummary, type M365SyncSummary } from '../services/m365Sync/summary';

import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';
const PROFILE_ID = 'customer-graph-read' as const;
const PROFILE_DISPLAY_NAME = 'Customer Graph Read';
const profileManifest = M365_PERMISSION_PROFILES[PROFILE_ID];
const requireOrgsRead = requirePermission(
  PERMISSIONS.ORGS_READ.resource,
  PERMISSIONS.ORGS_READ.action,
);
const requireOrgsWrite = requirePermission(
  PERMISSIONS.ORGS_WRITE.resource,
  PERMISSIONS.ORGS_WRITE.action,
);
const idParam = z.object({ id: z.string().uuid() });
const CANONICAL_ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SAFE_OUTCOMES = new Set<string>(M365_CUSTOMER_GRAPH_READ_OUTCOMES);
const GRANT_DRIFT_OUTCOMES = new Set<M365CustomerGraphReadOutcome>([
  'grant_missing', 'grant_unexpected', 'manifest_stale',
]);

function connectionOutcome(
  value: CustomerGraphReadConnectionSnapshot,
): M365CustomerGraphReadOutcome {
  if (value.status === 'active') return 'active';
  if (value.status === 'revoked') return 'revoked';
  if (value.lastErrorCode && SAFE_OUTCOMES.has(value.lastErrorCode)) {
    return value.lastErrorCode as M365CustomerGraphReadOutcome;
  }
  if (value.status === 'degraded') return 'degraded';
  return 'executor_unavailable';
}

export interface CustomerGraphReadConnectionDto {
  id: string;
  tenantId: string | null;
  clientId: string | null;
  displayName: string | null;
  status: CustomerGraphReadConnectionSnapshot['status'];
  /**
   * Derived health, not stored status. `manifest-stale` is the state the
   * upgrade-consent banner keys off: the connection is executing fine on the
   * grants it has, but the code manifest has moved on (spec §2.2).
   */
  grantHealth: GrantHealthState;
  /** Manifest version stored on the row. */
  manifestVersion: number;
  /** Manifest version this build requires. */
  currentManifestVersion: number;
  observedGrants: CanonicalAppRoleAssignment[];
  missingGrants: CanonicalAppRoleAssignment[];
  unexpectedGrants: CanonicalAppRoleAssignment[];
  grantsVerifiedAt: string | null;
  lastVerifiedAt: string | null;
  lastErrorCode: string | null;
}

export interface CustomerGraphReadEnvelope {
  profile: {
    id: typeof PROFILE_ID;
    displayName: string;
    // Was a hard-coded literal, which stops compiling the moment the manifest
    // moves. The manifest is the single source; the DTO reports it.
    manifestVersion: number;
    requiredGrants: M365ApplicationGrant[];
  };
  onboardingEnabled: boolean;
  onboardingAvailability: M365Availability;
  connection: CustomerGraphReadConnectionDto | null;
  /** W05: tenant sync is available in this deployment. Gates the Sync now button. */
  syncEnabled: boolean;
  /** W05: per-domain freshness plus entity counts. Null when the flag is off or nothing is seeded. */
  sync: M365SyncSummary | null;
}

type ConnectionWithHealth = CustomerGraphReadConnectionSnapshot & { grantHealth?: GrantHealth };

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toConnectionDto(value: ConnectionWithHealth): CustomerGraphReadConnectionDto {
  const health = value.grantHealth
    ?? deriveGrantHealth(value, profileManifest);
  return {
    id: value.id,
    tenantId: value.tenantId,
    clientId: value.clientId === '' ? null : value.clientId,
    displayName: value.displayName,
    status: value.status,
    grantHealth: health.state,
    manifestVersion: value.permissionManifestVersion,
    currentManifestVersion: profileManifest.version,
    observedGrants: [...health.observedGrants],
    missingGrants: [...health.missingGrants],
    unexpectedGrants: [...health.unexpectedGrants],
    grantsVerifiedAt: iso(value.grantsVerifiedAt),
    lastVerifiedAt: iso(value.lastVerifiedAt),
    lastErrorCode: value.lastErrorCode,
  };
}

async function envelope(
  orgId: string,
  connection: ConnectionWithHealth | null,
): Promise<CustomerGraphReadEnvelope> {
  const syncEnabled = isM365TenantSyncEnabled();
  return {
    profile: {
      id: PROFILE_ID,
      displayName: PROFILE_DISPLAY_NAME,
      manifestVersion: profileManifest.version,
      requiredGrants: [...(profileManifest.applicationPermissionAssignments ?? [])],
    },
    onboardingEnabled: isM365CustomerGraphReadOnboardingEnabledForOrg(orgId),
    // Which switch is off (#9319); onboardingEnabled stays for compatibility.
    onboardingAvailability: m365CustomerGraphReadOnboardingAvailability(orgId),
    connection: connection ? toConnectionDto(connection) : null,
    syncEnabled,
    // Envelope-level, not on the connection DTO (W01 owns that shape). Read on
    // the request's own DB context; rollup counts are filtered to the CURRENT
    // connection's tenant because history rows outlive a rebind.
    sync: syncEnabled ? await loadSyncSummary(orgId, connection?.tenantId ?? null) : null,
  };
}

type ConcreteOrg = { orgId: string } | { status: 404; error: string };

function parseOrganizationQuery(c: Context): { orgId: string } | Response {
  const params = new URL(c.req.url).searchParams;
  const values = c.req.queries('orgId') ?? [];
  if (
    [...params.keys()].some((key) => key !== 'orgId')
    || values.length !== 1
    || !CANONICAL_ORG_ID.test(values[0] ?? '')
  ) {
    return c.json({ error: 'Invalid organization request' }, 400);
  }
  return { orgId: values[0]! };
}

function resolveConcreteOrg(auth: AuthContext, requestedOrgId: string): ConcreteOrg {
  if (auth.scope === 'organization') {
    if (!auth.orgId || requestedOrgId !== auth.orgId) {
      return { status: 404, error: 'Organization not found' };
    }
    return { orgId: auth.orgId };
  }

  if (!auth.canAccessOrg(requestedOrgId)) {
    return { status: 404, error: 'Organization not found' };
  }
  return { orgId: requestedOrgId };
}

function mutationOrg(c: Context): ConcreteOrg | Response {
  const auth = c.get('auth') as AuthContext;
  const parsed = parseOrganizationQuery(c);
  if (parsed instanceof Response) return parsed;
  const resolved = resolveConcreteOrg(auth, parsed.orgId);
  if (!('orgId' in resolved)) {
    return c.json(
      { error: resolved.status === 404 ? 'Connection not found' : resolved.error },
      resolved.status,
    );
  }
  if (auth.scope === 'partner' && !canManagePartnerWidePolicies(auth)) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }
  return resolved;
}

function lifecycleFailure(c: Context, error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : null;
  if (code === 'connection_not_found'
    || code === 'connection_not_executable'
    || code === 'stale_attempt'
    || code === 'tenant_already_bound') {
    return c.json({ error: 'Connection not found' }, 404);
  }
  if (code === 'manifest_current') {
    // Reachable by racing the banner (two tabs, double click). Saying so beats
    // the generic message, because the correct next step is "reload", not
    // "retry".
    return c.json({ error: 'The connection already uses the current permission manifest' }, 409);
  }
  return c.json({ error: 'Connection operation could not be completed' }, 409);
}

export const m365CustomerGraphReadRoutes = new Hono();

m365CustomerGraphReadRoutes.use('*', authMiddleware);

m365CustomerGraphReadRoutes.get('/connections', requireOrgsRead, async (c) => {
  const parsed = parseOrganizationQuery(c);
  if (parsed instanceof Response) return parsed;
  const resolved = resolveConcreteOrg(c.get('auth'), parsed.orgId);
  if (!('orgId' in resolved)) return c.json({ error: resolved.error }, resolved.status);
  const connections = await listCustomerGraphReadConnections(resolved.orgId);
  return c.json(await envelope(resolved.orgId, connections[0] ?? null));
});

m365CustomerGraphReadRoutes.post(
  '/connections/customer-graph-read/consent',
  requireOrgsWrite,
  requireMfa(),
  async (c) => {
    // Org-wide governance: a customer Graph connection covers the
    // organization's WHOLE Entra tenant — establishing, upgrading, retesting,
    // syncing or severing it has no per-site slice to narrow a site-restricted
    // caller to. `organizations:write` + MFA are not enough
    // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
    if (!canMutateOrgWideGovernance(c.get('auth'))) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = mutationOrg(c);
    if (resolved instanceof Response) return resolved;
    if (!('orgId' in resolved)) return c.json({ error: 'Connection not found' }, 404);
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(resolved.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    if (!isM365CustomerGraphReadOnboardingEnabledForOrg(resolved.orgId)) {
      return c.json({ error: 'Customer Graph Read onboarding is not enabled' }, 404);
    }
    try {
      const correlationId = randomUUID();
      const initiated = await initiateCustomerGraphReadConsent({
        orgId: resolved.orgId,
        actorId: c.get('auth').user.id,
      });
      // Identity-first (#7910): the service returns the identity-phase
      // binding (tenant pinned for a bound row / upgrade, null for
      // /organizations); the route only signs it into the cookie.
      c.header('Set-Cookie', buildM365ConsentBindingCookie(initiated.binding), { append: true });
      const auth = c.get('auth');
      recordM365CustomerGraphReadEvent(c, {
        event: 'm365.customer_graph_read.consent_initiated',
        orgId: resolved.orgId,
        connectionId: initiated.connection.id,
        profile: PROFILE_ID,
        consentAttemptId: initiated.connection.consentAttemptId,
        manifestVersion: profileManifest.version,
        outcome: 'initiated',
        correlationId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      });
      // Key kept for the W2 web cards (they validate only the Microsoft host).
      return c.json({ adminConsentUrl: initiated.authorizationUrl });
    } catch (error) {
      return lifecycleFailure(c, error);
    }
  },
);

/**
 * Confirm-tenant interstitial (#7913 W03). After an /organizations identity
 * sign-in the callback parks the VERIFIED tenant server-side and sends the
 * operator back to the card, which shows it and asks for an explicit
 * confirm before Microsoft's consent screen. Same gates as starting consent:
 * organizations:write + MFA + org-wide governance + the partner-wide write
 * gate + onboarding. None of these routes accepts a tenant — it only ever
 * comes from the parked session, which is bound to this org, profile,
 * current attempt and calling user. Every miss is the same 404.
 */
function confirmTenantGate(c: Context): { orgId: string } | Response {
  if (!canMutateOrgWideGovernance(c.get('auth'))) {
    return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
  }
  const resolved = mutationOrg(c);
  if (resolved instanceof Response) return resolved;
  if (!('orgId' in resolved)) return c.json({ error: 'Connection not found' }, 404);
  if (!isM365CustomerGraphReadOnboardingEnabledForOrg(resolved.orgId)) {
    return c.json({ error: 'Connection not found' }, 404);
  }
  return resolved;
}

m365CustomerGraphReadRoutes.get(
  '/connections/customer-graph-read/consent/pending',
  requireOrgsWrite,
  requireMfa(),
  async (c) => {
    const resolved = confirmTenantGate(c);
    if (resolved instanceof Response) return resolved;
    const pending = await readPendingCustomerGraphReadTenantConfirmation({
      orgId: resolved.orgId,
      actorId: c.get('auth').user.id,
    });
    if (!pending) return c.json({ error: 'Connection not found' }, 404);
    return c.json({
      tenantId: pending.tenantId,
      administratorUsername: pending.administratorUsername,
      expiresAt: pending.expiresAt.toISOString(),
    });
  },
);

m365CustomerGraphReadRoutes.post(
  '/connections/customer-graph-read/consent/continue',
  requireOrgsWrite,
  requireMfa(),
  async (c) => {
    const resolved = confirmTenantGate(c);
    if (resolved instanceof Response) return resolved;
    // Neither Breeze-managed org is a target: canAccessOrg is true for the
    // holding org under system scope, and the Quick Support org is in every
    // partner member's accessible set.
    const managedOrg = await managedOrgRefusal(resolved.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    const auth = c.get('auth');
    try {
      const continued = await continueCustomerGraphReadConsent({
        orgId: resolved.orgId,
        actorId: auth.user.id,
      });
      c.header('Set-Cookie', buildM365ConsentBindingCookie(continued.binding), { append: true });
      recordM365CustomerGraphReadEvent(c, {
        event: 'm365.customer_graph_read.tenant_confirmed',
        orgId: resolved.orgId,
        connectionId: continued.connection.id,
        profile: PROFILE_ID,
        consentAttemptId: continued.connection.consentAttemptId,
        manifestVersion: profileManifest.version,
        outcome: 'tenant_confirmed',
        correlationId: randomUUID(),
        verifiedTenantId: continued.verifiedTenantId,
        verifiedAdministratorObjectId: continued.verifiedAdministratorObjectId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      });
      return c.json({ adminConsentUrl: continued.consentUrl });
    } catch (error) {
      return lifecycleFailure(c, error);
    }
  },
);

m365CustomerGraphReadRoutes.post(
  '/connections/customer-graph-read/consent/cancel',
  requireOrgsWrite,
  requireMfa(),
  async (c) => {
    const resolved = confirmTenantGate(c);
    if (resolved instanceof Response) return resolved;
    const auth = c.get('auth');
    try {
      const connection = await cancelCustomerGraphReadTenantConfirmation({
        orgId: resolved.orgId,
        actorId: auth.user.id,
      });
      recordM365CustomerGraphReadEvent(c, {
        event: 'm365.customer_graph_read.verification_failed',
        orgId: resolved.orgId,
        connectionId: connection.id,
        profile: PROFILE_ID,
        consentAttemptId: connection.consentAttemptId,
        manifestVersion: profileManifest.version,
        outcome: 'consent_cancelled',
        correlationId: randomUUID(),
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      });
      return c.json({ connection: toConnectionDto(connection) });
    } catch (error) {
      return lifecycleFailure(c, error);
    }
  },
);

/**
 * Starts a manifest upgrade on an existing connection (spec §2.2). Unlike the
 * consent route above, this one does not move the connection to
 * pending-consent — reads keep working on the grants the customer already
 * approved for the whole duration of the Microsoft round trip, including if
 * the administrator abandons it.
 */
m365CustomerGraphReadRoutes.post(
  '/connections/:id/upgrade-consent',
  requireOrgsWrite,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    // Org-wide governance: a customer Graph connection covers the
    // organization's WHOLE Entra tenant — establishing, upgrading, retesting,
    // syncing or severing it has no per-site slice to narrow a site-restricted
    // caller to. `organizations:write` + MFA are not enough
    // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
    if (!canMutateOrgWideGovernance(c.get('auth'))) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = mutationOrg(c);
    if (resolved instanceof Response) return resolved;
    if (!('orgId' in resolved)) return c.json({ error: 'Connection not found' }, 404);
    const managedOrg = await managedOrgRefusal(resolved.orgId);
    if (managedOrg) return c.json(managedOrg, 409);
    const { id } = c.req.valid('param');
    try {
      const correlationId = randomUUID();
      const initiated = await initiateCustomerGraphReadUpgradeConsent({
        connectionId: id,
        orgId: resolved.orgId,
        auth: c.get('auth'),
      });
      // Identity-first (#7910): the service returns the identity-phase
      // binding (tenant pinned for a bound row / upgrade, null for
      // /organizations); the route only signs it into the cookie.
      c.header('Set-Cookie', buildM365ConsentBindingCookie(initiated.binding), { append: true });
      const auth = c.get('auth');
      recordM365CustomerGraphReadEvent(c, {
        event: 'm365.customer_graph_read.upgrade_consent_initiated',
        orgId: resolved.orgId,
        connectionId: initiated.connection.id,
        profile: PROFILE_ID,
        consentAttemptId: initiated.connection.consentAttemptId,
        manifestVersion: profileManifest.version,
        outcome: 'initiated',
        correlationId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      });
      // Key kept for the W2 web cards (they validate only the Microsoft host).
      return c.json({ adminConsentUrl: initiated.authorizationUrl });
    } catch (error) {
      return lifecycleFailure(c, error);
    }
  },
);

m365CustomerGraphReadRoutes.post(
  '/connections/:id/retest',
  requireOrgsWrite,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    // Org-wide governance: a customer Graph connection covers the
    // organization's WHOLE Entra tenant — establishing, upgrading, retesting,
    // syncing or severing it has no per-site slice to narrow a site-restricted
    // caller to. `organizations:write` + MFA are not enough
    // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
    if (!canMutateOrgWideGovernance(c.get('auth'))) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = mutationOrg(c);
    if (resolved instanceof Response) return resolved;
    if (!('orgId' in resolved)) return c.json({ error: 'Connection not found' }, 404);
    const { id } = c.req.valid('param');
    try {
      const correlationId = randomUUID();
      const connection = await retestCustomerGraphReadConnection({
        id,
        orgId: resolved.orgId,
        auth: c.get('auth'),
        correlationId,
      });
      const auth = c.get('auth');
      const outcome = connectionOutcome(connection);
      const eventInput = {
        orgId: resolved.orgId,
        connectionId: connection.id,
        profile: PROFILE_ID,
        consentAttemptId: connection.consentAttemptId,
        manifestVersion: connection.permissionManifestVersion,
        outcome,
        correlationId,
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      } as const;
      recordM365CustomerGraphReadEvent(c, {
        ...eventInput,
        event: 'm365.customer_graph_read.retested',
      });
      if (GRANT_DRIFT_OUTCOMES.has(outcome)) {
        recordM365CustomerGraphReadEvent(c, {
          ...eventInput,
          event: 'm365.customer_graph_read.grant_drift_detected',
        });
      }
      return c.json({ connection: toConnectionDto(connection) });
    } catch (error) {
      return lifecycleFailure(c, error);
    }
  },
);

/**
 * On-demand tenant sync (spec §5.2). Same middleware chain as retest
 * (organizations:write + MFA + concrete-org resolution incl. the partner-wide
 * write gate), then — in this order, each deliberate:
 *  1. the flag: a disabled feature 404s like disabled onboarding and never
 *     consumes a rate-limit slot;
 *  2. the connection: resolved before the limiter, so probing a wrong or
 *     non-executable id cannot lock a technician out for 15 minutes;
 *  3. the per-org Redis slot (fail-closed): 429 with a Retry-After header;
 *  4. the claim, which is given back to the limiter if it never reached the
 *     queue.
 * Sign-in activity is not requested: its Graph limit is app-wide, so one
 * "Sync now" must not spend the region's budget.
 */
m365CustomerGraphReadRoutes.post(
  '/connections/:id/sync',
  requireOrgsWrite,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    // Org-wide governance: a customer Graph connection covers the
    // organization's WHOLE Entra tenant — establishing, upgrading, retesting,
    // syncing or severing it has no per-site slice to narrow a site-restricted
    // caller to. `organizations:write` + MFA are not enough
    // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
    if (!canMutateOrgWideGovernance(c.get('auth'))) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = mutationOrg(c);
    if (resolved instanceof Response) return resolved;
    if (!('orgId' in resolved)) return c.json({ error: 'Connection not found' }, 404);
    if (!isM365TenantSyncEnabled()) {
      return c.json({ error: 'Microsoft 365 tenant sync is not enabled' }, 404);
    }
    const { id } = c.req.valid('param');

    const connections = await listCustomerGraphReadConnections(resolved.orgId);
    const connection = connections.find((value) => value.id === id) ?? null;
    if (!connection || !(connection.status === 'active' || connection.status === 'degraded')) {
      return c.json({ error: 'Connection not found' }, 404);
    }

    const slot = await consumeOnDemandSyncSlot(resolved.orgId);
    if (!slot.allowed) {
      c.header('Retry-After', String(slot.retryAfterSeconds));
      return c.json({
        error: 'A tenant sync was requested recently. Try again shortly.',
        retryAfter: slot.retryAfterSeconds,
      }, 429);
    }

    try {
      await requestOnDemandSync({ orgId: resolved.orgId, connectionId: connection.id });
    } catch (error) {
      await releaseOnDemandSyncSlot(resolved.orgId);
      console.error(`[m365CustomerGraphRead] on-demand sync request failed for org=${resolved.orgId}:`, error);
      return lifecycleFailure(c, error);
    }

    const auth = c.get('auth');
    recordM365CustomerGraphReadEvent(c, {
      event: 'm365.customer_graph_read.sync_requested',
      orgId: resolved.orgId,
      connectionId: connection.id,
      profile: PROFILE_ID,
      consentAttemptId: connection.consentAttemptId,
      manifestVersion: connection.permissionManifestVersion,
      outcome: 'initiated',
      correlationId: randomUUID(),
      actorId: auth.user.id,
      actorEmail: auth.user.email,
    });
    return c.json({ requested: true, domains: [...ON_DEMAND_SYNC_DOMAINS] });
  },
);

m365CustomerGraphReadRoutes.post(
  '/connections/:id/disconnect',
  requireOrgsWrite,
  requireMfa(),
  zValidator('param', idParam),
  async (c) => {
    // Org-wide governance: a customer Graph connection covers the
    // organization's WHOLE Entra tenant — establishing, upgrading, retesting,
    // syncing or severing it has no per-site slice to narrow a site-restricted
    // caller to. `organizations:write` + MFA are not enough
    // (services/siteCeilingAccess.ts, contract-site-ceiling-gate).
    if (!canMutateOrgWideGovernance(c.get('auth'))) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }
    const resolved = mutationOrg(c);
    if (resolved instanceof Response) return resolved;
    if (!('orgId' in resolved)) return c.json({ error: 'Connection not found' }, 404);
    const { id } = c.req.valid('param');
    try {
      const connection = await disconnectCustomerGraphReadConnection({
        id,
        orgId: resolved.orgId,
        actorId: c.get('auth').user.id,
      });
      const auth = c.get('auth');
      recordM365CustomerGraphReadEvent(c, {
        event: 'm365.customer_graph_read.disconnected',
        orgId: resolved.orgId,
        connectionId: connection.id,
        profile: PROFILE_ID,
        consentAttemptId: connection.consentAttemptId,
        manifestVersion: connection.permissionManifestVersion,
        outcome: 'revoked',
        correlationId: randomUUID(),
        actorId: auth.user.id,
        actorEmail: auth.user.email,
      });
      return c.json({ connection: toConnectionDto(connection) });
    } catch (error) {
      return lifecycleFailure(c, error);
    }
  },
);
