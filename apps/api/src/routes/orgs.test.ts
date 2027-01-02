import { png } from '../__tests__/helpers/syntheticLogos';
import { findPartnerOwnedGroupIds } from '../services/deviceGroupOwnership';
vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deviceGroupOwnership')>()),
  findPartnerOwnedGroupIds: vi.fn(async () => [] as string[]),
}));
const { ensureDefaultProfile } = vi.hoisted(() => ({ ensureDefaultProfile: vi.fn(async () => ({ id: 'default-profile' })) }));
vi.mock('../services/billingProfileService', () => ({ ensureDefaultProfile }));
import { deleteSiteOwnedTopologyAlerts, lockSiteForDelete } from '../services/siteOwnedAlerts';
const { isHoldingOrg, managedOrgRefusal } = vi.hoisted(() => ({
  isHoldingOrg: vi.fn(async (_orgId: string) => false),
  managedOrgRefusal: vi.fn(async (_orgId: string): Promise<{ error: string; code: string } | null> => null),
}));
vi.mock('../services/unassignedPool/protectedOrg', () => ({ isHoldingOrg, managedOrgRefusal }));
import { countMfaPolicyLockouts, lockMfaPolicySettings } from '../services/mfaPolicyActivation';
vi.mock('../services/mfaPolicyActivation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/mfaPolicyActivation')>()),
  lockMfaPolicySettings: vi.fn().mockResolvedValue(undefined),
  countMfaPolicyLockouts: vi.fn().mockResolvedValue(0),
}));
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const trustServing = vi.hoisted(() => ({ scheduleServingRefreshForPartner: vi.fn() }));
vi.mock('../services/trustPage/servingSet', () => trustServing);
import { Hono } from 'hono';
import { orgRoutes, createOrganizationSchema, updateOrganizationSchema } from './orgs';
import { invalidateAgentOrgSettingsCaches } from '../services/agentOrgSettingsCache';
import { PORTAL_CUSTOM_CSS_MAX_LENGTH } from '@breeze/shared';

beforeEach(() => {
  defaultAssigneeSettingsErrorMock.mockReset();
  defaultAssigneeSettingsErrorMock.mockResolvedValue(null);
  listAssignableMock.mockReset();
});

const partnerRequiresSso = vi.hoisted(() => vi.fn(async (_partnerId: string) => false));
vi.mock('./auth/ssoPolicy', () => ({ partnerRequiresSso }));
vi.mock('../services', () => ({}));

// #13578 — the own-organization read gate resolves an organization user's
// role itself (no organizations:read to probe). `none` simulates no role in the
// org; `allowedSiteIds` a site-restricted user.
const ownOrgPermissionsState = vi.hoisted(() => ({ none: false, allowedSiteIds: undefined as string[] | undefined }));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: vi.fn(async () => (ownOrgPermissionsState.none
    ? null
    : { permissions: [], partnerId: null, orgId: 'org-123', roleId: 'role-org-admin', scope: 'organization', allowedSiteIds: ownOrgPermissionsState.allowedSiteIds })),
}));

const { isAssignableInboundDefaultUserMock, listAssignableMock, defaultAssigneeSettingsErrorMock } = vi.hoisted(() => ({
  isAssignableInboundDefaultUserMock: vi.fn(),
  listAssignableMock: vi.fn(),
  defaultAssigneeSettingsErrorMock: vi.fn(),
}));
vi.mock('../services/inboundEmail/defaultAssigneeEligibility', () => ({
  isAssignableInboundDefaultUser: isAssignableInboundDefaultUserMock,
  listAssignableInboundDefaultUsers: listAssignableMock,
  defaultAssigneeSettingsError: defaultAssigneeSettingsErrorMock,
}));

vi.mock('../services/sentry', () => ({
  captureException: vi.fn(),
  isSentryEnabled: vi.fn().mockReturnValue(false)
}));

vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  writeRouteAudit: vi.fn(),
}));

vi.mock('../oauth/partnerScopePolicy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../oauth/partnerScopePolicy')>()),
  clearPartnerScopePolicyCache: vi.fn(),
}));

vi.mock('../services/clientIp', () => ({
  getTrustedClientIpOrUndefined: vi.fn()
}));

// PATCH /partners/me fans a partner-wide aiBudgets change out to every org's
// budget evaluation (#4388 W02) — mocked so these route tests pin the CALL,
// not the queue/worker machinery (covered by jobs/aiBudgetAlertDelivery.test.ts).
vi.mock('../jobs/aiBudgetAlertDelivery', () => ({
  enqueueAiBudgetEvaluationForPartner: vi.fn().mockResolvedValue(undefined),
}));

// GET /orgs/sites rides the org's resolved enrollment defaults along for the
// Add Device modal (#2776). Mocked so these route tests don't depend on the
// org⋈partner settings join.
vi.mock('../services/enrollmentDefaults', () => ({
  getEnrollmentDefaultsForOrg: vi.fn(async () => ({
    ttlMinutes: 10080,
    deviceCount: 25,
    maxTtlMinutes: 43200
  }))
}));

// PR #7117 T3 — site delete removes the site's owned topology alerts under a
// site row lock first; the SQL itself is proven against real Postgres in
// __tests__/integration/siteDeleteTopologyAlerts.integration.test.ts.
vi.mock('../services/siteOwnedAlerts', () => ({
  lockSiteForDelete: vi.fn(async () => true),
  deleteSiteOwnedTopologyAlerts: vi.fn(async () => 0),
}));

// #6475 — GET /organizations/:id/effective-settings folds in the interactive
// AI approval timeout via its own resolver/service, imported as a fresh named
// import (getAiApprovalTimeout) that a pre-#6475 db mock factory never had to
// satisfy. Mocked so effective-settings tests pin the CALL/response shaping,
// not the partner-axis read machinery (covered by aiApprovalTimeout.test.ts).
vi.mock('../services/aiApprovalTimeout', () => ({
  getAiApprovalTimeout: vi.fn(async () => null),
}));

// Archived orgs are read through a dedicated READ ONLY DB context (Wave 4
// Task 3), which needs a real transaction — mocked here so these route tests
// pin the CALL (partner pinning, when it fires) rather than the DB machinery.
// The archived-context guarantees themselves are proven against real Postgres
// in __tests__/integration/orgArchiveReadContext.integration.test.ts.
// `archiveLifecycleCondition` / `isArchiveLifecycleRow` are pure predicates
// with no DB machinery behind them, and the list route's system-scope
// exclusion is asserted on their COMPILED SQL below — so they pass through
// from the real module rather than being stubbed.
vi.mock('../services/archivedOrgReads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/archivedOrgReads')>()),
  listArchivedOrgs: vi.fn(async () => ({ orgs: [], truncated: false })),
  loadArchivedOrg: vi.fn(async () => null)
}));

// Per-org selection boundary (Wave 4 review fix I-1). The mock mirrors the
// real resolver's fail-closed rules (its own suite is
// services/partnerOrgSelection.test.ts) so existing 'all'-access cases need no
// wiring, and a 'selected' case only sets `selectedOrgIds`.
const { selectedOrgIds } = vi.hoisted(() => ({ selectedOrgIds: { current: [] as string[] } }));
vi.mock('../services/partnerOrgSelection', () => ({
  resolvePartnerOrgReach: vi.fn(async (auth: any) => {
    if (!auth.partnerId) return { kind: 'none' };
    if (auth.partnerOrgAccess === 'all') return { kind: 'allOfPartner' };
    if (auth.partnerOrgAccess === 'selected') return { kind: 'selection', orgIds: selectedOrgIds.current };
    return { kind: 'none' };
  }),
  partnerMemberMayReachOrg: vi.fn(async (auth: any, orgId: string) => {
    if (auth.partnerOrgAccess === 'all') return true;
    if (auth.partnerOrgAccess === 'selected') return selectedOrgIds.current.includes(orgId);
    return false;
  })
}));

vi.mock('../services/ipAllowlist', () => ({
  clearPartnerAllowlistCache: vi.fn(),
  ipAllowlistMode: vi.fn(() => 'enforce'),
  readPartnerAllowlist: vi.fn(async () => [])
}));

vi.mock('../services/tenantLifecycle', () => ({
  revokePartnerTenantAccess: vi.fn().mockResolvedValue({
    apiKeysRevoked: 0,
    userSessionsRevoked: 0,
    oauthGrantsRevoked: 0,
    oauthRefreshTokensRevoked: 0,
    agentTokensSuspended: 0,
    enrollmentKeysInvalidated: 0
  }),
  revokeOrganizationTenantAccess: vi.fn().mockResolvedValue({
    apiKeysRevoked: 0,
    userSessionsRevoked: 0,
    oauthGrantsRevoked: 0,
    oauthRefreshTokensRevoked: 0,
    agentTokensSuspended: 0,
    enrollmentKeysInvalidated: 0
  }),
  // The status write runs inside the revocation's transaction, so the double
  // must RUN the callback it is handed.
  revokeOrganizationTenantAccessAroundStatusChange: vi.fn(
    async (_orgId: string, applyStatusChange: () => Promise<unknown>) => {
      const statusChange = await applyStatusChange();
      return {
        statusChange,
        revocation: statusChange === undefined ? null : {
          apiKeysRevoked: 0,
          userSessionsRevoked: 0,
          oauthGrantsRevoked: 0,
          oauthRefreshTokensRevoked: 0,
          agentTokensSuspended: 0,
          enrollmentKeysInvalidated: 0
        }
      };
    }
  ),
  restorePartnerTenantAccess: vi.fn().mockResolvedValue({ agentTokensRestored: 0 }),
  restoreOrganizationTenantAccess: vi.fn().mockResolvedValue({ agentTokensRestored: 0 }),
  closeAgentConnectionsForInactivePartner: vi.fn().mockResolvedValue(undefined)
}));

// Spread the REAL module so its exported settings-key constants come from the
// one source of truth (services/orgSettingsInternalKeys.ts imports them, and
// re-declaring them here as literals would leave this suite green through a
// rename while every consumer broke). Only the side-effecting functions below
// are stubbed.
vi.mock('../services/tenantOffboarding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/tenantOffboarding')>()),
  beginOrganizationOffboarding: vi.fn().mockResolvedValue({
    revocation: {
      apiKeysRevoked: 0,
      userSessionsRevoked: 0,
      oauthGrantsRevoked: 0,
      oauthRefreshTokensRevoked: 0,
      agentTokensSuspended: 0,
      enrollmentKeysInvalidated: 0
    },
    devicesTargeted: 0,
    uninstallsQueued: 0,
    otherCommandsCancelled: 0
  }),
  beginPartnerOffboarding: vi.fn().mockResolvedValue({
    revocation: {
      apiKeysRevoked: 0,
      userSessionsRevoked: 0,
      oauthGrantsRevoked: 0,
      oauthRefreshTokensRevoked: 0,
      agentTokensSuspended: 0,
      enrollmentKeysInvalidated: 0
    },
    devicesTargeted: 0,
    uninstallsQueued: 0,
    otherCommandsCancelled: 0
  }),
  // Offboarding entry through the routes: revocation, status write, then the
  // drain stamp and queued uninstalls.
  revokeOrganizationAccessForOffboarding: vi.fn().mockResolvedValue({
    apiKeysRevoked: 0,
    userSessionsRevoked: 0,
    oauthGrantsRevoked: 0,
    oauthRefreshTokensRevoked: 0,
    agentTokensSuspended: 0,
    enrollmentKeysInvalidated: 0
  }),
  revokePartnerAccessForOffboarding: vi.fn().mockResolvedValue({
    apiKeysRevoked: 0,
    userSessionsRevoked: 0,
    oauthGrantsRevoked: 0,
    oauthRefreshTokensRevoked: 0,
    agentTokensSuspended: 0,
    enrollmentKeysInvalidated: 0
  }),
  queueOrganizationOffboardingDrain: vi.fn().mockResolvedValue({
    revocation: {
      apiKeysRevoked: 0,
      userSessionsRevoked: 0,
      oauthGrantsRevoked: 0,
      oauthRefreshTokensRevoked: 0,
      agentTokensSuspended: 0,
      enrollmentKeysInvalidated: 0
    },
    devicesTargeted: 0,
    uninstallsQueued: 0,
    otherCommandsCancelled: 0
  }),
  queuePartnerOffboardingDrain: vi.fn().mockResolvedValue({
    revocation: {
      apiKeysRevoked: 0,
      userSessionsRevoked: 0,
      oauthGrantsRevoked: 0,
      oauthRefreshTokensRevoked: 0,
      agentTokensSuspended: 0,
      enrollmentKeysInvalidated: 0
    },
    devicesTargeted: 0,
    uninstallsQueued: 0,
    otherCommandsCancelled: 0
  }),
  abortOrganizationOffboarding: vi.fn().mockResolvedValue({ aborted: false, uninstallsCancelled: 0 }),
  // #3996 — the drain-ending status write is composed INTO the abort's own
  // transaction, so these doubles must RUN the callback they are handed; a
  // canned return value would leave every status route without its org/partner
  // row. The real ordering guarantee (lock, then write, then cancel) lives in
  // services/tenantOffboarding.test.ts and the integration suite.
  abortOrganizationOffboardingAroundStatusChange: vi.fn(
    async (_orgId: string, applyStatusChange: () => Promise<unknown>) => ({
      statusChange: await applyStatusChange(),
      abort: { aborted: false, uninstallsCancelled: 0 }
    })
  ),
  abortPartnerOffboardingAroundStatusChange: vi.fn(
    async (_partnerId: string, applyStatusChange: () => Promise<unknown>) => ({
      statusChange: await applyStatusChange(),
      abort: { aborted: false, uninstallsCancelled: 0 }
    })
  )
}));

vi.mock('../services/monitors/builtInMonitors', () => ({
  ensureBuiltInMonitorsForPartner: vi.fn(async () => ({ provisioned: true, monitorIds: [] })),
  ensureBuiltInMonitorsForAllPartners: vi.fn(async () => ({ provisioned: 0, skipped: 0, failed: 0 })),
}));
// #8053 — org/partner settings writes invalidate the agent heartbeat's per-org
// caches; the cache itself is covered in hotPathCache.test.ts.
// The contact mirror helpers run for real unless a test overrides them; the
// wrappers let a test see when they run and make one refuse.
vi.mock('../services/contacts/compat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/contacts/compat')>();
  return {
    ...actual,
    refuseBillingContactAddressChange: vi.fn(actual.refuseBillingContactAddressChange),
    refuseSiteContactAddressChange: vi.fn(actual.refuseSiteContactAddressChange),
    syncBillingContactRow: vi.fn(actual.syncBillingContactRow),
    syncSiteContactRow: vi.fn(actual.syncSiteContactRow),
    // The org row lock is a FOR NO KEY UPDATE read the db doubles here do not
    // model; tests assert when it is taken, not the statement.
    lockOrganizationForProjection: vi.fn(async () => undefined),
  };
});
vi.mock('../services/agentOrgSettingsCache', () => ({
  invalidateAgentOrgSettingsCaches: vi.fn(),
}));
vi.mock('../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve([]))
          })),
          limit: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(() => Promise.resolve([]))
      }))
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(() => Promise.resolve([]))
        }))
      }))
    })),
    delete: vi.fn(() => ({
      where: vi.fn(() => Promise.resolve())
    })),
    // Raw SQL. A site created WITH a contact mirrors it into `contacts`, and
    // every contact email/mobile writer records caller-verification
    // destination provenance (#6354), which takes a per-contact advisory lock
    // through `db.execute` before it reads.
    execute: vi.fn(() => Promise.resolve([])),
    // transaction: invoke the callback with a tx proxy that mirrors the db mock
    transaction: vi.fn(async (fn: (tx: any) => any) => {
      const tx = {
        insert: vi.fn(() => ({
          values: vi.fn(() => ({
            returning: vi.fn(() => Promise.resolve([]))
          }))
        })),
        // Site delete (#6000): the topology-investigation cleanup reads the
        // site's pinned sessions (none here) before deleting the site row.
        select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
        delete: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve())
        })),
        execute: vi.fn(() => Promise.resolve([]))
      };
      return fn(tx);
    })
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  // The audit org resolver (#11225) wraps its caught lookup in a savepoint
  // when a request transaction is held; with none here it is a pass-through.
  withDbTransactionIfHeld: vi.fn(async (fn: () => any) => fn()),
  // A partner reactivation writes a slug change in its own savepoint after
  // the restore.
  withDbTransaction: vi.fn(async (fn: () => any) => fn()),
  // PATCH /orgs/organizations/:id calls assertNotLocked, whose partner-axis
  // read now goes through readWithPartnerAxisVisibility (#2822). That helper
  // probes the ambient scope, so the factory must export it — `undefined`
  // (no ambient context) makes it take the escape, which these pass-through
  // stubs then flatten.
  getCurrentDbAccessContext: vi.fn(() => undefined)
}));

vi.mock('../services/ticketConfigService', () => ({
  seedSystemTicketStatuses: vi.fn().mockResolvedValue(undefined)
}));

// Bulk org/site import (#3242): the service is unit-tested in
// services/orgImport/orgImport.test.ts — these route tests only cover gating,
// validation, partner resolution, and the audit fan-out.
const orgImportMocks = vi.hoisted(() => ({
  previewOrgImport: vi.fn(),
  commitOrgImport: vi.fn(),
}));
vi.mock('../services/orgImport', () => ({
  previewOrgImport: orgImportMocks.previewOrgImport,
  commitOrgImport: orgImportMocks.commitOrgImport,
  MAX_IMPORT_ROWS: 1000,
}));

vi.mock('../db/schema', () => ({
  partners: {},
  // Site delete's topology-investigation cleanup (#6000) names these tables.
  aiSessions: {}, aiMessages: {}, aiToolExecutions: {}, aiActionPlans: {}, aiScreenshots: {},
  // #2879 — sentinel columns (same pattern as sites.id below) so the
  // suspended-org override tests can assert the UPDATE's WHERE re-asserts
  // eq(organizations.status,'suspended') / eq(organizations.partnerId,...)
  // via the eq spy. Real drizzle eq/isNull build SQL lazily, so plain-object
  // sentinels are safe — the mocked db never executes them.
  organizations: {
    id: { __column: 'organizations.id' },
    partnerId: { __column: 'organizations.partnerId' },
    // #3967 — the slug-clash probe interpolates this column into a raw
    // lower(...) comparison, so it needs a sentinel of its own.
    slug: { __column: 'organizations.slug' },
    status: { __column: 'organizations.status' },
    // #4166 — the archive-lifecycle predicate pairs `status = 'offboarding'`
    // with `offboarding_target = 'archive'`, and the system-scope list
    // exclusion is asserted on that compiled pair.
    offboardingTarget: { __column: 'organizations.offboardingTarget' },
    deletedAt: { __column: 'organizations.deletedAt' },
    createdAt: { __column: 'organizations.createdAt' }
  },
  // #2879 — the suspended-org lifecycle override re-reads the caller's raw
  // partner_users.org_ids selection under a system context.
  partnerUsers: { userId: {}, partnerId: {}, orgIds: {} },
  // Give sites.id a recognizable sentinel so the site-allowlist test can assert
  // inArray was called against the sites.id column specifically.
  sites: { id: { __column: 'sites.id' }, orgId: { __column: 'sites.orgId' } },
  // GET /orgs/sites enriches each site with a grouped device count (#1790).
  // #5315 — `status` and `orgId` are sentinels (same pattern as sites.id /
  // organizations.status) so the device-count tests can prove the
  // decommissioned filter is applied to devices.status and not to some other
  // column: an unrecognized chunk compiles to an opaque bound parameter, so
  // the sentinel OBJECT itself shows up in `params` and identifies the column.
  devices: {
    siteId: { __column: 'devices.siteId' },
    orgId: { __column: 'devices.orgId' },
    status: { __column: 'devices.status' },
    isEphemeral: { __column: 'devices.isEphemeral' },
  },
  // Agent version pins (issue #2124) validate against this table at save time.
  agentVersions: { id: {}, component: {}, version: {} }
}));

// Spy on inArray so the site-allowlist test can assert the GET /orgs/sites
// handler actually intersects the query with inArray(sites.id, allowedSiteIds).
// Keep every other drizzle-orm export real.
vi.mock('drizzle-orm', async (importActual) => {
  const actual = await importActual<typeof import('drizzle-orm')>();
  return {
    ...actual,
    // Return an opaque sentinel instead of building a real SQL fragment: the db
    // is fully mocked, so the return value is never executed, but the sentinel
    // columns ({ __column: ... }) aren't real Drizzle columns and would make the
    // real inArray throw on introspection.
    inArray: vi.fn((column: unknown, values: unknown) => ({ __inArray: { column, values } })),
    // #2879 — spy with the REAL implementation so tests can assert the
    // suspended-org lifecycle override re-asserts its WHERE predicates
    // (eq(organizations.status,'suspended') / eq(organizations.partnerId,...))
    // without changing any behavior for the rest of the file.
    eq: vi.fn(actual.eq),
    // #5075 W04 — same rationale as `eq` above: spy with the REAL
    // implementation so the PATCH /partners/me external-mode test can assert
    // that the PSA-connection probe really carries `isNull(psaConnections.orgId)`.
    // Without it the mocked `.where()` returns its canned row whatever it is
    // handed, so dropping the partner-wide half of the ownership filter would
    // not fail a single test.
    isNull: vi.fn(actual.isNull)
  };
});

// Mutable switch for the requirePermission mock so individual tests can
// simulate a caller whose role LACKS the gated permission (the real middleware
// 403s). `granted = false` denies everything; `denied` denies specific
// `resource:action` pairs so a test can withhold ONE permission (e.g.
// sites:write) while the rest stay granted. Hoisted because the vi.mock
// factory below references it. Reset to granted/empty in beforeEach.
// `throwStatus`, when set, makes the mock THROW an HTTPException with that
// status the way the real requirePermission does (it never returns a
// Response) — used by the #9528 gate tests, whose probe catches only a 403.
const permissionMockState = vi.hoisted(() => ({
  granted: true,
  denied: new Set<string>(),
  throwStatus: null as null | 401 | 403 | 500,
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      token: {},
      partnerId: 'partner-123',
      orgId: 'org-123',
      scope: 'system',
      accessibleOrgIds: null,
      orgCondition: () => undefined,
      canAccessOrg: () => true
    } as any);
    return next();
  }),
  requireScope: vi.fn((...scopes: string[]) => (c: any, next: any) => {
    const auth = c.get('auth');
    if (!scopes.includes(auth?.scope)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    return next();
  }),
  requirePartner: vi.fn((c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (permissionMockState.throwStatus !== null) {
      const { HTTPException } = await import('hono/http-exception');
      throw new HTTPException(permissionMockState.throwStatus, { message: 'Permission denied' });
    }
    if (!permissionMockState.granted || permissionMockState.denied.has(`${resource}:${action}`)) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requireInteractiveSession: vi.fn(() => async (_c: any, next: any) => next())
}));

import { eq, inArray, isNull, type SQL } from 'drizzle-orm';
// Real table object (this module is NOT part of the '../db/schema' barrel mock),
// so the ownership assertions below compare against the actual columns the
// route uses rather than a sentinel that could drift.
import { psaConnections } from '../db/schema/integrations';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, withDbTransaction, withSystemDbAccessContext } from '../db';
import * as contactCompat from '../services/contacts/compat';
import { ContactRecipientsChangedError } from '../services/contacts/reportRecipientAddress';
import { organizations, sites } from '../db/schema';
import { getEnrollmentDefaultsForOrg } from '../services/enrollmentDefaults';
import { getAiApprovalTimeout } from '../services/aiApprovalTimeout';
import { authMiddleware } from '../middleware/auth';
import { getUserPermissions } from '../services/permissions';
import { getTrustedClientIpOrUndefined } from '../services/clientIp';
import { clearPartnerAllowlistCache, readPartnerAllowlist } from '../services/ipAllowlist';
import { listArchivedOrgs, loadArchivedOrg } from '../services/archivedOrgReads';
import {
  closeAgentConnectionsForInactivePartner,
  restoreOrganizationTenantAccess,
  restorePartnerTenantAccess,
  revokeOrganizationTenantAccess,
  revokeOrganizationTenantAccessAroundStatusChange,
  revokePartnerTenantAccess,
} from '../services/tenantLifecycle';
import {
  abortOrganizationOffboarding,
  abortOrganizationOffboardingAroundStatusChange,
  abortPartnerOffboardingAroundStatusChange,
  queueOrganizationOffboardingDrain,
  queuePartnerOffboardingDrain,
  revokeOrganizationAccessForOffboarding,
  revokePartnerAccessForOffboarding,
} from '../services/tenantOffboarding';
import { captureException } from '../services/sentry';
import { seedSystemTicketStatuses } from '../services/ticketConfigService';
import { enqueueAiBudgetEvaluationForPartner } from '../jobs/aiBudgetAlertDelivery';
import { writeRouteAudit } from '../services/auditEvents';
import { clearPartnerScopePolicyCache } from '../oauth/partnerScopePolicy';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';

describe('org routes', () => {
  it.each(['PATCH', 'PUT'])('refuses partner group enrollment default without persisting (%s)', async (method) => {
    const groupId = '77777777-7777-4777-8777-777777777777';
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([groupId]);

    const res = await app.request('/orgs/organizations/org-123', {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({settings:{defaults:{deviceGroup:groupId}}}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [groupId] });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([groupId]);
  });

  let app: Hono;

  const setAuthContext = (overrides: Partial<{
    user: { id: string; email: string; name: string; isPlatformAdmin?: boolean };
    token: Record<string, unknown>;
    partnerId: string | null;
    orgId: string | null;
    scope: 'system' | 'partner' | 'organization';
    partnerOrgAccess: 'all' | 'selected' | 'none' | null;
    accessibleOrgIds: string[] | null;
    canAccessOrg: (orgId: string) => boolean;
    // Per-user site confinement. When provided (even as []), it is exposed via
    // c.get('permissions').allowedSiteIds, mirroring the production permissions
    // middleware. Omit for an unconfined user (allowedSiteIds undefined).
    allowedSiteIds: string[];
    // Request principal. Omitted by most tests (the route rarely reads it);
    // set it to exercise a principal-sensitive gate such as the #9528
    // name-level org list, which an automation principal must not reach.
    principal: { kind: string };
  }> = {}) => {
    const scope = overrides.scope ?? 'system';
    const accessibleOrgIds = 'accessibleOrgIds' in overrides
      ? overrides.accessibleOrgIds
      : scope === 'partner'
        ? ['org-1']
        : null;

    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User', ...overrides.user },
        token: overrides.token ?? {},
        partnerId: 'partnerId' in overrides ? overrides.partnerId : 'partner-123',
        orgId: 'orgId' in overrides ? overrides.orgId : 'org-123',
        scope,
        partnerOrgAccess: 'partnerOrgAccess' in overrides
          ? overrides.partnerOrgAccess
          : scope === 'partner' ? 'all' : null,
        accessibleOrgIds,
        ...('principal' in overrides ? { principal: overrides.principal } : {}),
        orgCondition: () => undefined,
        canAccessOrg: overrides.canAccessOrg ?? ((orgId: string) => {
          if (!Array.isArray(accessibleOrgIds)) return true;
          return accessibleOrgIds.includes(orgId);
        })
      } as any);
      c.set('permissions', {
        scope,
        allowedSiteIds: 'allowedSiteIds' in overrides ? overrides.allowedSiteIds : undefined
      } as any);
      return next();
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(countMfaPolicyLockouts).mockReset().mockResolvedValue(0);
    permissionMockState.granted = true;
    permissionMockState.denied.clear();
    permissionMockState.throwStatus = null;
    selectedOrgIds.current = [];
    isHoldingOrg.mockReset().mockResolvedValue(false);
    managedOrgRefusal.mockReset().mockResolvedValue(null);
    setAuthContext();
    siteDeleteTransaction();
    app = new Hono();
    app.route('/orgs', orgRoutes);
  });

  /**
   * Site delete (#6000 + PR #7117 T3) runs the owned-alert cleanup, the pinned
   * topology-session cleanup and the site delete in ONE db.transaction. Routes
   * a test's transaction through its own db doubles, except the session read,
   * which finds no pinned investigations.
   */
  const siteDeleteTxOver = (base: any) => ({
    ...base,
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
  });

  /** Site delete (#6000) runs its cleanup + delete in db.transaction; earlier tests override that mock. */
  const siteDeleteTransaction = () => vi.mocked(db.transaction).mockImplementation(async (fn: (tx: any) => any) => fn({
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn(() => Promise.resolve([])) })) })),
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })) })),
    delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) })),
  }));

  describe('unassigned-pool holding org is protected', () => {
    beforeEach(() => {
      isHoldingOrg.mockReset(); isHoldingOrg.mockResolvedValue(true);
      managedOrgRefusal.mockReset().mockResolvedValue({
        error: 'The unassigned-device holding area is managed by Breeze and cannot be changed here',
        code: 'ORG_PROTECTED',
      });
    });

    it.each([
      ['PATCH', '/orgs/organizations/pool-1', { name: 'x' }],
      ['PATCH', '/orgs/organizations/pool-1', { type: 'customer' }],
      ['PATCH', '/orgs/organizations/pool-1', { status: 'churned' }],
      ['PUT', '/orgs/organizations/pool-1', { name: 'x' }],
      ['DELETE', '/orgs/organizations/pool-1', undefined],
      ['POST', '/orgs/sites', { orgId: '11111111-1111-4111-8111-111111111111', name: 'x', timezone: 'UTC' }],
      ['PATCH', '/orgs/sites/55555555-5555-4555-8555-555555555555', { name: 'x' }],
      ['DELETE', '/orgs/sites/55555555-5555-4555-8555-555555555555', undefined],
    ])('%s %s → 409 ORG_PROTECTED with no write (system scope)', async (method, path, body) => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', orgId: 'pool-1', name: 's' }]) }) }),
      } as any);
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'ORG_PROTECTED' });
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });
  });

  describe('Quick Support org is protected from generic org and site writes', () => {
    beforeEach(() => {
      isHoldingOrg.mockReset().mockResolvedValue(false);
      managedOrgRefusal.mockReset().mockResolvedValue({
        error: 'The Quick Support organization is managed by Breeze and cannot be changed here',
        code: 'ORG_PROTECTED',
      });
    });

    it.each([
      ['PATCH', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { name: 'x' }],
      ['PATCH', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { type: 'customer' }],
      ['PATCH', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { status: 'suspended' }],
      ['PATCH', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { slug: 'renamed' }],
      ['PATCH', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { settings: {} }],
      ['PATCH', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { aiExternalProcessing: true }],
      ['PUT', '/orgs/organizations/11111111-1111-4111-8111-111111111111', { name: 'x' }],
      ['DELETE', '/orgs/organizations/11111111-1111-4111-8111-111111111111', undefined],
      ['POST', '/orgs/sites', { orgId: '11111111-1111-4111-8111-111111111111', name: 'x', timezone: 'UTC' }],
      ['PATCH', '/orgs/sites/55555555-5555-4555-8555-555555555555', { name: 'x' }],
      ['DELETE', '/orgs/sites/55555555-5555-4555-8555-555555555555', undefined],
    ])('%s %s → 409 ORG_PROTECTED with no write (selected-access partner member)', async (method, path, body) => {
      // A member limited to selected customers always carries the partner's
      // Quick Support org in its accessible set.
      setAuthContext({
        scope: 'partner',
        partnerOrgAccess: 'selected',
        accessibleOrgIds: ['11111111-1111-4111-8111-111111111111'],
        canAccessOrg: (orgId: string) => orgId === '11111111-1111-4111-8111-111111111111',
      });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', orgId: '11111111-1111-4111-8111-111111111111', name: 's' }]) }) }),
      } as any);
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'ORG_PROTECTED', error: expect.stringContaining('Quick Support') });
      expect(managedOrgRefusal).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
    });
  });

  describe('MFA policy activation safety', () => {
    const id = '00000000-0000-4000-8000-000000000167';
    const settings = { security: { allowedMethods: { totp: false, sms: false } } };

    it.each([
      ['PATCH', '/partners/me', 'partner'],
      ['PATCH', `/partners/${id}`, 'partner'],
      ['PATCH', `/organizations/${id}`, 'organization'],
      ['PUT', `/organizations/${id}`, 'organization'],
    ])('%s %s rejects newly stranded users before any write', async (method, path, kind) => {
      if (path === '/partners/me') setAuthContext({ scope: 'partner', partnerId: id });
      vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([{ id, partnerId: id, settings: {} }]), { limit: vi.fn().mockResolvedValue([{ id, settings: {} }]) })),
      }) } as any);
      vi.mocked(countMfaPolicyLockouts).mockResolvedValueOnce(2);
      const response = await app.request(`/orgs${path}`, { method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings, force: true }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'mfa_policy_would_lock_out_users', count: 2, countCapped: false });
      expect(lockMfaPolicySettings).toHaveBeenCalledWith({ kind, id });
      expect(countMfaPolicyLockouts).toHaveBeenCalledWith({ kind, id }, settings);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('inventory read failure fails closed before persistence', async () => {
      vi.mocked(db.select).mockReturnValue({ from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id, settings: {} }]) }),
      }) } as any);
      vi.mocked(countMfaPolicyLockouts).mockRejectedValueOnce(new Error('inventory unavailable'));
      const response = await app.request(`/orgs/partners/${id}`, { method: 'PATCH',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }),
      });
      expect(response.status).toBe(500);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('denied organization never reaches inventory or settings locks', async () => {
      setAuthContext({ scope: 'partner', partnerId: id, canAccessOrg: () => false });
      const response = await app.request(`/orgs/organizations/${id}`, { method: 'PATCH',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings }),
      });
      expect(response.status).toBe(404);
      expect(countMfaPolicyLockouts).not.toHaveBeenCalled();
      expect(lockMfaPolicySettings).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('GET /orgs/partners', () => {
    it('should return partners with pagination', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 2 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: 'partner-1' }, { id: 'partner-2' }])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/orgs/partners?page=1&limit=2');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(2);

      // The page query (second select) must use an explicit projection that
      // excludes internal metadata columns rather than the whole partners row.
      const pageProjection = vi.mocked(db.select).mock.calls[1]?.[0] as Record<string, unknown> | undefined;
      expect(pageProjection).toBeDefined();
      const keys = Object.keys(pageProjection!);
      expect(keys).toContain('id');
      expect(keys).toContain('name');
      expect(keys).toContain('status');
      for (const internal of [
        'signupIp', 'paymentMethodAttachedAt', 'stripeCustomerId', 'ssoConfig', 'mcpOriginIp',
        'billingCardholderName', 'billingCardFingerprint', 'billingSubscriptionStatus',
        'billingPaymentMethodsFirstSeenAt', 'billingPaymentMethodsLastSeenAt',
      ]) {
        expect(keys).not.toContain(internal);
      }
    });
  });

  describe('POST /orgs/partners', () => {
    it('refuses a default inbound assignee on a partner that has no members yet', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }) })
      } as any);
      defaultAssigneeSettingsErrorMock.mockResolvedValue('nope');

      const res = await app.request('/orgs/partners', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Partner', slug: 'newp', settings: { ticketing: { inbound: { defaultAssigneeUserId: '44444444-4444-4444-8444-444444444444' } } } })
      });

      expect(res.status).toBe(400);
      expect(defaultAssigneeSettingsErrorMock.mock.calls[0]![1]).toBeNull();
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it("returns 409 when the new slug collides with an existing partner's inbound local part", async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'other-partner' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Partner',
          slug: 'support'
        })
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'That partner identifier is already in use', code: 'CONFLICT' });
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('should create a partner and seed system ticket statuses', async () => {
      const partner = { id: 'partner-1', name: 'Partner', currencyCode: 'CAD' };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);
      vi.mocked(db.transaction).mockImplementation(async (fn: (tx: any) => any) => {
        const tx = {
          insert: vi.fn(() => ({
            values: vi.fn(() => ({
              returning: vi.fn().mockResolvedValue([partner])
            }))
          }))
        };
        return fn(tx);
      });

      const res = await app.request('/orgs/partners', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Partner',
          slug: 'partner'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('partner-1');
      expect(ensureDefaultProfile).toHaveBeenCalledWith('partner-1', 'CAD', expect.anything());
      // Verify seedSystemTicketStatuses was called with the new partner's id
      expect(vi.mocked(seedSystemTicketStatuses)).toHaveBeenCalledWith(
        expect.anything(), // tx
        'partner-1'
      );
    });

    // Issue #4520: this platform-admin path inserts partners directly instead of
    // going through createPartner(), so it used to miss the #3608 opt-out default
    // and fall back to the readers' absent-means-enabled behaviour.
    describe('new-partner default settings (#4520)', () => {
      const captureInsertedValues = () => {
        const captured: Record<string, unknown>[] = [];
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            })
          })
        } as any);
        vi.mocked(db.transaction).mockImplementation(async (fn: (tx: any) => any) => {
          const tx = {
            insert: vi.fn(() => ({
              values: vi.fn((vals: Record<string, unknown>) => {
                captured.push(vals);
                // Model the real `.returning(partnerPublicColumns())`, which
                // projects the PERSISTED row — settings included. That echo is
                // what tells an admin caller what actually landed.
                return {
                  returning: vi.fn().mockResolvedValue([
                    { id: 'partner-1', settings: vals.settings }
                  ])
                };
              })
            }))
          };
          return fn(tx);
        });
        return captured;
      };

      it('persists the cloud intent on direct system creation without granting paid entitlement', async () => {
        const captured = captureInsertedValues();
        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Partner', slug: 'partner', plan: 'enterprise', maxDevices: 1000 })
        });
        expect(res.status).toBe(201);
        expect(captured[0]?.purchaseSelection).toEqual({ intent: 'cloud' });
        expect(captured[0]).not.toHaveProperty('plan');
        expect(captured[0]).not.toHaveProperty('maxDevices');
      });

      it('writes settings.ticketing.inbound.enabled=false when the caller sends no settings', async () => {
        const captured = captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Partner', slug: 'partner' })
        });

        expect(res.status).toBe(201);
        expect(captured[0]?.settings).toEqual({
          ticketing: { inbound: { enabled: false } },
          security: { requireMfa: true }
        });
      });

      it('adds the default alongside caller-supplied settings without clobbering them', async () => {
        const captured = captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Partner',
            slug: 'partner',
            settings: {
              security: { ipAllowlist: ['10.0.0.0/8'] },
              ticketing: { inbound: { unknownSenderMode: 'triage' } }
            }
          })
        });

        expect(res.status).toBe(201);
        expect(captured[0]?.settings).toEqual({
          security: { ipAllowlist: ['10.0.0.0/8'], requireMfa: true },
          ticketing: { inbound: { unknownSenderMode: 'triage', enabled: false } }
        });
      });

      it('respects an explicit ticketing.inbound.enabled=true from the caller', async () => {
        const captured = captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Partner',
            slug: 'partner',
            settings: { ticketing: { inbound: { enabled: true } } }
          })
        });

        expect(res.status).toBe(201);
        expect(captured[0]?.settings).toEqual({
          ticketing: { inbound: { enabled: true } },
          security: { requireMfa: true }
        });
      });

      it('still folds the legacy allowedMfaMethods alias while applying the default', async () => {
        const captured = captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Partner',
            slug: 'partner',
            settings: { security: { allowedMfaMethods: { totp: true } } }
          })
        });

        expect(res.status).toBe(201);
        expect(captured[0]?.settings).toEqual({
          security: { allowedMethods: { totp: true }, requireMfa: true },
          ticketing: { inbound: { enabled: false } }
        });
      });

      // `settings` is `z.any()`, so a malformed value reaches the handler. It
      // cannot carry the flag, and the readers treat an untraversable path as
      // absent (= inbound ENABLED), so it is normalized rather than persisted.
      // The 201 body echoes the persisted row, so the caller is not left
      // guessing what landed — assert that end-to-end, not just the insert.
      it('normalizes a non-object settings value and echoes the result in the 201 body', async () => {
        const captured = captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Partner', slug: 'partner', settings: 'nonsense' })
        });

        expect(res.status).toBe(201);
        expect(captured[0]?.settings).toEqual({
          ticketing: { inbound: { enabled: false } },
          security: { requireMfa: true }
        });
        expect(await res.json()).toMatchObject({
          settings: { ticketing: { inbound: { enabled: false } }, security: { requireMfa: true } }
        });
      });

      // Spec D1: a platform admin creating a partner for a customer that has
      // opted out passes requireMfa:false explicitly and it must win.
      it('preserves an explicit security.requireMfa=false from the caller', async () => {
        const captured = captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Partner',
            slug: 'partner',
            settings: { security: { requireMfa: false } }
          })
        });

        expect(res.status).toBe(201);
        expect(captured[0]?.settings).toEqual({
          security: { requireMfa: false },
          ticketing: { inbound: { enabled: false } }
        });
      });

      it('echoes security.requireMfa=true in the 201 body when the caller omitted it', async () => {
        captureInsertedValues();

        const res = await app.request('/orgs/partners', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Partner', slug: 'partner' })
        });

        expect(res.status).toBe(201);
        expect(await res.json()).toMatchObject({ settings: { security: { requireMfa: true } } });
      });
    });
  });

  describe('GET /orgs/partners/:id', () => {
    it('should return a partner', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'Partner' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe('partner-1');

      // Explicit projection: internal metadata columns must not be selected.
      const projection = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(projection).toBeDefined();
      const keys = Object.keys(projection!);
      expect(keys).toContain('id');
      expect(keys).toContain('settings');
      for (const internal of [
        'signupIp', 'paymentMethodAttachedAt', 'stripeCustomerId', 'ssoConfig', 'mcpOriginIp',
        'billingCardholderName', 'billingCardFingerprint', 'billingSubscriptionStatus',
        'billingPaymentMethodsFirstSeenAt', 'billingPaymentMethodsLastSeenAt',
      ]) {
        expect(keys).not.toContain(internal);
      }
    });

    it('should return 404 when partner not found', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/missing');

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /orgs/partners/:id', () => {
    it('refuses a default inbound assignee the partner cannot assign (free-form settings)', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'partner-1', settings: { ticketing: { inbound: { defaultAssigneeUserId: null } } } }])
          })
        })
      } as any);
      defaultAssigneeSettingsErrorMock.mockResolvedValue('nope');
      const settings = { ticketing: { inbound: { defaultAssigneeUserId: '44444444-4444-4444-8444-444444444444' } } };

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings })
      });

      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('DEFAULT_ASSIGNEE_NOT_ASSIGNABLE');
      // Checked against THIS partner.
      expect(defaultAssigneeSettingsErrorMock).toHaveBeenCalledWith(expect.objectContaining(settings), 'partner-1');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('should reject empty updates', async () => {
      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    it('should update a partner', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'Updated' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe('Updated');
      // #3996 — a name-only patch ends no drain: no tenant-row lock, no
      // device enumeration. See the org-side twin of this assertion.
      expect(abortPartnerOffboardingAroundStatusChange).not.toHaveBeenCalled();
      // #8053 — no settings change, so the agent per-org caches are kept.
      expect(invalidateAgentOrgSettingsCaches).not.toHaveBeenCalled();
    });

    it("returns 409 when the updated slug collides with another partner's inbound local part", async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'other-partner' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'support' })
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'That partner identifier is already in use', code: 'CONFLICT' });
      expect(db.update).not.toHaveBeenCalled();
    });

    // #1318: a system-scoped wholesale settings write must mirror
    // settings.timezone into the first-class `partners.timezone` column the same
    // way PATCH /partners/me does, or resolveEffectiveTimezone (which reads the
    // column first) would silently desync.
    it('mirrors settings.timezone into the partners.timezone column on a system-scope write', async () => {
      const currentPartner = { id: 'partner-1', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);

      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: data.settings }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { timezone: 'America/New_York' } })
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.timezone).toBe('America/New_York');
      expect(capturedUpdateData.settings.timezone).toBe('America/New_York');
      // #8053 — a partner settings write feeds every org: all per-org caches drop.
      expect(invalidateAgentOrgSettingsCaches).toHaveBeenCalledWith();
    });

    // #1318 cosmetic: a lowercase 'utc' settings value canonicalizes to the
    // 'UTC' sentinel so the column never holds a non-canonical default.
    it('canonicalizes a lowercase utc settings tz to the UTC sentinel in the column', async () => {
      const currentPartner = { id: 'partner-1', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);

      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: data.settings }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { timezone: 'utc' } })
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.timezone).toBe('UTC');
    });

    // #1318: updatePartnerSchema uses `settings: z.any()`, so an invalid IANA
    // settings.timezone is NOT caught by zod here (unlike /partners/me). It must
    // be rejected with a 400 rather than silently persisted into the JSONB while
    // the column write is skipped — that is the column<->settings desync this PR
    // exists to prevent.
    it('rejects an invalid IANA settings.timezone on a system-scope write (no JSONB desync)', async () => {
      const currentPartner = { id: 'partner-1', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);

      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([currentPartner])
        })
      });
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { timezone: 'Mars/Olympus_Mons' } })
      });

      expect(res.status).toBe(400);
      // The garbage tz must never reach the DB: no update should be issued.
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('revokes tenant access (including the agent fleet) when a partner is suspended', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'suspended', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'suspended' })
      });

      expect(res.status).toBe(200);
      expect(revokePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
      expect(restorePartnerTenantAccess).not.toHaveBeenCalled();
    });

    it('restores the agent fleet when a partner is reactivated to active', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'active', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' })
      });

      expect(res.status).toBe(200);
      expect(restorePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
      expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
    });

    it('closes the agent connections under a partner set to pending, without revoking or restoring', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'pending', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'pending' })
      });

      expect(res.status).toBe(200);
      expect(closeAgentConnectionsForInactivePartner).toHaveBeenCalledTimes(1);
      expect(closeAgentConnectionsForInactivePartner).toHaveBeenCalledWith('partner-1');
      expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
      expect(restorePartnerTenantAccess).not.toHaveBeenCalled();
    });

    it.each(['active', 'suspended', 'churned', 'offboarding'] as const)(
      'a partner set to %s is handled by its own path, not the pending close',
      async (status) => {
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status, settings: {} }])
            })
          })
        } as any);

        const res = await app.request('/orgs/partners/partner-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status })
        });

        expect(res.status).toBe(200);
        expect(closeAgentConnectionsForInactivePartner).not.toHaveBeenCalled();
      },
    );

    it('a partner write without a status closes no agent connection', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'Renamed', status: 'active', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' })
      });

      expect(res.status).toBe(200);
      expect(closeAgentConnectionsForInactivePartner).not.toHaveBeenCalled();
    });

    // #2774 — partner offboarding drains rather than severs.
    it('begins the partner offboarding drain when status is set to offboarding', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'offboarding', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'offboarding' })
      });

      expect(res.status).toBe(200);
      expect(revokePartnerAccessForOffboarding).toHaveBeenCalledWith('partner-1');
      expect(queuePartnerOffboardingDrain).toHaveBeenCalledWith('partner-1', expect.anything(), expect.anything());
      expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
      expect(restorePartnerTenantAccess).not.toHaveBeenCalled();
    });

    function partnerUpdateReturning(rows: unknown[]) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue(rows)
        })
      });
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
      return setSpy;
    }

    function patchPartner(body: Record<string, unknown>) {
      // The slug pre-check finds no other partner holding the slug.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);
      return app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }

    it('enters offboarding as status write, then revocation, then drain queue', async () => {
      const setSpy = partnerUpdateReturning([{ id: 'partner-1', name: 'P', status: 'offboarding', settings: {} }]);

      const res = await patchPartner({ status: 'offboarding' });

      expect(res.status).toBe(200);
      const revoked = vi.mocked(revokePartnerAccessForOffboarding).mock.invocationCallOrder[0]!;
      const written = setSpy.mock.invocationCallOrder[0]!;
      const queued = vi.mocked(queuePartnerOffboardingDrain).mock.invocationCallOrder[0]!;
      expect(written).toBeLessThan(revoked);
      expect(revoked).toBeLessThan(queued);
    });

    it('revokes nothing and queues no offboarding drain when the status write matches no partner', async () => {
      partnerUpdateReturning([]);

      const res = await patchPartner({ status: 'offboarding' });

      expect(res.status).toBe(404);
      expect(revokePartnerAccessForOffboarding).not.toHaveBeenCalled();
      expect(queuePartnerOffboardingDrain).not.toHaveBeenCalled();
    });

    it('writes a reactivated partner\'s new slug in its own statement after the restore', async () => {
      const setSpy = partnerUpdateReturning([{ id: 'partner-1', name: 'P', status: 'active', slug: 'renamed', settings: {} }]);

      const res = await patchPartner({ status: 'active', slug: 'renamed' });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalledTimes(2);
      expect(setSpy.mock.calls[0]![0]).toMatchObject({ status: 'active' });
      expect(setSpy.mock.calls[0]![0]).not.toHaveProperty('slug');
      expect(setSpy.mock.calls[1]![0]).toMatchObject({ slug: 'renamed' });
      expect(setSpy.mock.calls[1]![0]).not.toHaveProperty('status');
      const restored = vi.mocked(restorePartnerTenantAccess).mock.invocationCallOrder[0]!;
      expect(restored).toBeLessThan(setSpy.mock.invocationCallOrder[1]!);
    });

    function partnerUpdateThenSlugFailure(row: unknown, slugError: unknown) {
      const setSpy = vi.fn()
        .mockReturnValueOnce({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([row]) })
        })
        .mockReturnValueOnce({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockRejectedValue(slugError) })
        });
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
      return setSpy;
    }

    it('answers 409, saying the other changes were applied, when a reactivated partner\'s slug was claimed meanwhile', async () => {
      const setSpy = partnerUpdateThenSlugFailure(
        { id: 'partner-1', name: 'P', status: 'active', settings: {} },
        Object.assign(new Error('duplicate key value'), { code: '23505', constraint: 'partners_slug_unique' }),
      );

      const res = await patchPartner({ status: 'active', slug: 'renamed' });

      expect(res.status).toBe(409);
      expect(setSpy).toHaveBeenCalledTimes(2);
      expect(restorePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining('the other changes were applied'),
        code: 'CONFLICT',
      });
    });

    it('answers 500, saying the other changes were applied, when a reactivated partner\'s slug write fails otherwise', async () => {
      partnerUpdateThenSlugFailure(
        { id: 'partner-1', name: 'P', status: 'active', settings: {} },
        Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      );

      const res = await patchPartner({ status: 'active', slug: 'renamed' });

      expect(res.status).toBe(500);
      expect(restorePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining('the other changes were applied'),
      });
    });

    it('answers 409 when the partner left offboarding before its drain could be queued', async () => {
      partnerUpdateReturning([{ id: 'partner-1', name: 'P', status: 'offboarding', settings: {} }]);
      vi.mocked(queuePartnerOffboardingDrain).mockResolvedValueOnce(null);

      const res = await patchPartner({ status: 'offboarding' });

      expect(res.status).toBe(409);
      expect(queuePartnerOffboardingDrain).toHaveBeenCalledWith('partner-1', expect.anything(), expect.anything());
    });

    it('keeps a slug change in the status write when nothing runs beside the status write', async () => {
      const setSpy = partnerUpdateReturning([{ id: 'partner-1', name: 'P', status: 'pending', slug: 'renamed', settings: {} }]);

      const res = await patchPartner({ status: 'pending', slug: 'renamed' });

      expect(res.status).toBe(200);
      expect(setSpy).toHaveBeenCalledTimes(1);
      expect(setSpy.mock.calls[0]![0]).toMatchObject({ status: 'pending', slug: 'renamed' });
    });

    it('aborts a partner drain before severing when forced to suspended', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'suspended', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'suspended' })
      });

      expect(res.status).toBe(200);
      // #3996 — the cancel must be composed INTO the status write's
      // transaction, not issued after it. Asserting the composed entry point
      // (and that the bare post-flip abort is NOT used) is what stops the old
      // two-step shape being reintroduced.
      expect(abortPartnerOffboardingAroundStatusChange).toHaveBeenCalledWith(
        'partner-1',
        expect.any(Function)
      );
      expect(revokePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
    });

    it('aborts a partner drain on reactivation so in-flight uninstalls cannot fire later', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'active', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' })
      });

      expect(res.status).toBe(200);
      expect(abortPartnerOffboardingAroundStatusChange).toHaveBeenCalledWith(
        'partner-1',
        expect.any(Function)
      );
      expect(restorePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
    });

    it('does not sever the fleet on a transient active->pending transition (preserves enrollment keys)', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', status: 'pending', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'pending' })
      });

      expect(res.status).toBe(200);
      expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
      expect(restorePartnerTenantAccess).not.toHaveBeenCalled();
    });

    it('rejects partner-scoped self-service users on broad partner update path', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/partners/partner-123', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxOrganizations: 999 })
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('should return 404 when partner not found', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/missing', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(404);
    });

    describe('settings.security.ipAllowlist (system scope)', () => {
      function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              }),
              limit: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', settings }])
            })
          })
        } as any);
      }

      function mockUpdateCapture() {
        let captured: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            captured = data;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', settings: data.settings }])
              })
            };
          })
        } as any);
        return () => captured;
      }

      function patchPartner(body: unknown) {
        return app.request('/orgs/partners/partner-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
      }

      it('rejects a malformed ipAllowlist entry with 400 (same validation as /partners/me)', async () => {
        const res = await patchPartner({ settings: { security: { ipAllowlist: ['not-an-ip'] } } });
        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('accepts valid entries and clears the partner allowlist cache', async () => {
        mockCurrentPartnerSelect({});
        mockUpdateCapture();

        const res = await patchPartner({ settings: { security: { ipAllowlist: ['203.0.113.0/24', '2001:db8::/32'] } } });

        expect(res.status).toBe(200);
        expect(clearPartnerAllowlistCache).toHaveBeenCalledWith('partner-1');
      });

      it('does not clear the allowlist cache when settings are untouched', async () => {
        mockUpdateCapture();

        const res = await patchPartner({ name: 'Renamed' });

        expect(res.status).toBe(200);
        expect(clearPartnerAllowlistCache).not.toHaveBeenCalled();
      });

      it('preserves an active allowlist when the incoming security object omits the key', async () => {
        mockCurrentPartnerSelect({ security: { ipAllowlist: ['203.0.113.0/24'], requireMfa: true } });
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { security: { requireMfa: false } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security.ipAllowlist).toEqual(['203.0.113.0/24']);
        expect(getCaptured().settings.security.requireMfa).toBe(false);
      });

      it('preserves an active allowlist when the incoming settings omit security entirely', async () => {
        mockCurrentPartnerSelect({ security: { ipAllowlist: ['203.0.113.0/24'] } });
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { branding: { primaryColor: '#ff0000' } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security.ipAllowlist).toEqual(['203.0.113.0/24']);
        expect(getCaptured().settings.branding).toEqual({ primaryColor: '#ff0000' });
      });

      it('clears the allowlist when the caller sends an explicit empty array', async () => {
        mockCurrentPartnerSelect({ security: { ipAllowlist: ['203.0.113.0/24'] } });
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { security: { ipAllowlist: [] } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security.ipAllowlist).toEqual([]);
        expect(clearPartnerAllowlistCache).toHaveBeenCalledWith('partner-1');
      });

      // settings.ai has one home: /ai/models/residency (W04 #7602). The system
      // wholesale write can neither erase nor set it.
      it('keeps the stored settings.ai when the incoming settings omit it', async () => {
        mockCurrentPartnerSelect({ ai: { residencyRequired: true } });
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { branding: { primaryColor: '#ff0000' } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.ai).toEqual({ residencyRequired: true });
        expect(getCaptured().settings.branding).toEqual({ primaryColor: '#ff0000' });
      });

      it('ignores an incoming settings.ai', async () => {
        mockCurrentPartnerSelect({ ai: { residencyRequired: true } });
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { ai: { residencyRequired: false } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.ai).toEqual({ residencyRequired: true });
      });

      it('cannot create settings.ai when none is stored', async () => {
        mockCurrentPartnerSelect({});
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { ai: { residencyRequired: true } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings).not.toHaveProperty('ai');
      });

      // settings.flows has one home: PUT /flows/limits (W05 #5220). The system
      // wholesale write can neither erase nor set it.
      it('keeps the stored settings.flows and ignores an incoming one', async () => {
        mockCurrentPartnerSelect({ flows: { monthlyRunsPerFlow: 500 } });
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { flows: { monthlyRunsPerFlow: 100_000 }, branding: { primaryColor: '#ff0000' } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.flows).toEqual({ monthlyRunsPerFlow: 500 });
      });

      it('cannot create settings.flows when none is stored', async () => {
        mockCurrentPartnerSelect({});
        const getCaptured = mockUpdateCapture();

        const res = await patchPartner({ settings: { flows: { monthlyRunsPerFlow: 1 } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings).not.toHaveProperty('flows');
      });
    });

    // SR2-05: the system-scoped wholesale settings write is a THIRD write path
    // (alongside the org-settings write and PATCH /partners/me) that must fold
    // the legacy `security.allowedMfaMethods` alias into the canonical
    // `security.allowedMethods` — updatePartnerSchema's `settings: z.any()`
    // means nothing else strips or canonicalizes the alias key before it hits
    // the db.update(..).set(...) call.
    describe('settings.security.allowedMfaMethods alias (system scope)', () => {
      function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              }),
              limit: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', settings }])
            })
          })
        } as any);
      }

      function mockUpdateCapture() {
        let captured: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            captured = data;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', settings: data.settings }])
              })
            };
          })
        } as any);
        return () => captured;
      }

      it('folds the legacy security.allowedMfaMethods alias into allowedMethods and does not persist the alias', async () => {
        mockCurrentPartnerSelect({});
        const getCaptured = mockUpdateCapture();

        const res = await app.request('/orgs/partners/partner-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { security: { allowedMfaMethods: { sms: false } } } })
        });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security.allowedMethods.sms).toBe(false);
        expect(getCaptured().settings.security.allowedMfaMethods).toBeUndefined();
      });
    });

    // aiForOfficeEnabled — operator-only entitlement flag.
    // The field must flow through updatePartnerSchema → the db.update(..).set(...)
    // call unchanged. The partner-scope /partners/me route uses a separate
    // updatePartnerSettingsSchema that does NOT include aiForOfficeEnabled, so a
    // partner can never self-enable by posting to that endpoint.
    it('passes aiForOfficeEnabled: true through to the db update payload (system scope)', async () => {
      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', aiForOfficeEnabled: true }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiForOfficeEnabled: true })
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.aiForOfficeEnabled).toBe(true);
    });

    it('passes aiForOfficeEnabled: false through to the db update payload (system scope)', async () => {
      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', aiForOfficeEnabled: false }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiForOfficeEnabled: false })
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.aiForOfficeEnabled).toBe(false);
    });

    it('rejects a non-boolean aiForOfficeEnabled value with 400 (schema guard)', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiForOfficeEnabled: 'yes' })
      });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('does not allow partner-scope user to set aiForOfficeEnabled via /partners/me (schema isolation)', async () => {
      // updatePartnerSettingsSchema (used by PATCH /partners/me) does NOT include
      // aiForOfficeEnabled. Any value sent in that field is stripped by Zod before
      // reaching the handler — the db write never sees the field.
      // This test exercises the schema-level boundary directly via the HTTP route.
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      let capturedUpdateData: any;
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ aiForOfficeEnabled: true })
      });

      // The route succeeds (200) because the unknown key is stripped, NOT because
      // it was accepted — Zod strips unrecognised keys from object schemas.
      // The key guarantee is that the db write does NOT carry aiForOfficeEnabled.
      expect(res.status).toBe(200);
      expect(capturedUpdateData?.aiForOfficeEnabled).toBeUndefined();
      // #8053 — a partner write feeds every org: all per-org caches drop.
      expect(invalidateAgentOrgSettingsCaches).toHaveBeenCalledWith();
    });

    // trustPageUnbranded — operator-only flag, mirrors aiForOfficeEnabled.
    it('passes trustPageUnbranded: true through to the db update payload (system scope)', async () => {
      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'partner-1', name: 'P', trustPageUnbranded: true }]) }) };
        })
      } as any);
      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trustPageUnbranded: true })
      });
      expect(res.status).toBe(200);
      expect(capturedUpdateData.trustPageUnbranded).toBe(true);
    });

    it('rejects a non-boolean trustPageUnbranded value with 400 (schema guard)', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
      const res = await app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trustPageUnbranded: 'yes' })
      });
      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('does not let a partner-scope user set trustPageUnbranded via /partners/me (schema isolation)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      let capturedUpdateData: any;
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }]) }) };
        })
      } as any);
      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trustPageUnbranded: true })
      });
      // Zod strips the unknown key (same as aiForOfficeEnabled): 200, but never written.
      expect(res.status).toBe(200);
      expect(capturedUpdateData?.trustPageUnbranded).toBeUndefined();
    });

    describe('contact.website scheme allowlist', () => {
      // The website is rendered as a link in branded PDFs, invoices and email
      // footers, so an unvalidated scheme here is stored XSS that fires for
      // whoever opens the document. It used to accept any string and persist
      // the payload verbatim on a 200.
      function seedPartner() {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
              limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
            })
          })
        } as any);
      }

      async function patchWebsite(website: string) {
        return app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { contact: { website } } })
        });
      }

      it.each([
        ['javascript:alert(1)'],
        ['data:text/html,<script>alert(1)</script>'],
        ['vbscript:msgbox(1)'],
        ['acme.example.com'], // schemeless — not a full URL, cannot be linkified safely
      ])('rejects %s with 400 and never writes it', async (website) => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        seedPartner();
        const setSpy = vi.fn();
        vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

        const res = await patchWebsite(website);

        expect(res.status).toBe(400);
        expect(setSpy).not.toHaveBeenCalled();
      });

      it.each([['https://acme.example.com'], ['http://acme.example.com/path'], ['']])(
        'accepts %s',
        async (website) => {
          setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
          seedPartner();
          vi.mocked(db.update).mockReturnValue({
            set: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
              })
            })
          } as any);

          const res = await patchWebsite(website);

          expect(res.status).toBe(200);
        }
      );
    });

    describe('contact.supportPhone and contact.supportEmail limits', () => {
      async function patchContact(contact: Record<string, string>) {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        const setSpy = vi.fn();
        vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
        const res = await app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { contact } })
        });
        return { res, setSpy };
      }

      it.each([
        ['a support phone over 50 characters', { supportPhone: '1'.repeat(51) }],
        ['a support email that is not an email', { supportEmail: 'not-an-email' }],
        ['a support email over 255 characters', { supportEmail: `${'a'.repeat(250)}@example.test` }],
      ])('rejects %s with 400 and never writes it', async (_label, contact) => {
        const { res, setSpy } = await patchContact(contact);
        expect(res.status).toBe(400);
        expect(setSpy).not.toHaveBeenCalled();
      });
    });

    // The three sibling URL fields share the same helper as contact.website but
    // had NO coverage of their own — the suite stayed 213/213 green with all
    // three guards deleted (#3430 review). They are defense-in-depth (egress is
    // separately guarded by safeFetch), which is exactly why a silent
    // regression here would go unnoticed.
    describe('sibling URL fields share the scheme allowlist', () => {
      function seedPartner() {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
              limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
            })
          })
        } as any);
      }

      async function patchSettings(settings: Record<string, unknown>) {
        return app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings })
        });
      }

      const BAD = 'javascript:alert(1)';
      const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
        [
          'notifications.slackWebhookUrl',
          { notifications: { slackWebhookUrl: BAD } },
          { notifications: { slackWebhookUrl: 'https://hooks.slack.example/x' } },
        ],
        [
          'notifications.webhooks[]',
          { notifications: { webhooks: [BAD] } },
          { notifications: { webhooks: ['https://hooks.example.com/x'] } },
        ],
        [
          'eventLogs.elasticsearchUrl',
          { eventLogs: { elasticsearchUrl: BAD } },
          { eventLogs: { elasticsearchUrl: 'https://es.example.com:9200' } },
        ],
      ];

      it.each(cases)('rejects a dangerous scheme on %s with 400 and never writes it', async (_label, bad) => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        seedPartner();
        const setSpy = vi.fn();
        vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

        const res = await patchSettings(bad);

        expect(res.status).toBe(400);
        expect(setSpy).not.toHaveBeenCalled();
      });

      it.each(cases)('accepts an https value on %s', async (_label, _bad, good) => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        seedPartner();
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
            })
          })
        } as any);

        const res = await patchSettings(good);

        expect(res.status).toBe(200);
      });
    });
  });

  describe('GET /orgs/partners/me — ssoRequired (#13413)', () => {
    async function read(settings: Record<string, unknown>) {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }]) }),
        }),
      } as any);
      const res = await app.request('/orgs/partners/me');
      expect(res.status).toBe(200);
      return res.json();
    }

    it('says whether single sign-on is enforced while MFA is not required', async () => {
      partnerRequiresSso.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await read({ security: { requireMfa: false } })).toMatchObject({ ssoRequired: true });
      expect(await read({})).toMatchObject({ ssoRequired: false });
      expect(partnerRequiresSso).toHaveBeenCalledWith('partner-123');
    });

    it('does not ask when MFA is required', async () => {
      partnerRequiresSso.mockClear();
      expect(await read({ security: { requireMfa: true } })).not.toHaveProperty('ssoRequired');
      expect(partnerRequiresSso).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /orgs/partners/me — ticketing.inbound merge safety', () => {
    // Local copies of the :id-block helpers (plain functions, safe to duplicate).
    // mockCurrentPartnerSelect seeds the current partner row; mockUpdateCapture
    // captures the set(...) payload the route writes.
    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('preserves support details omitted by an older Company tab and accepts an explicit clear', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ contact: { supportPhone: '123', supportEmail: 'support@example.test' } });
      const getCaptured = mockUpdateCapture();
      const res = await patchMe({ settings: { contact: { phone: '456', supportPhone: '' } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.contact).toEqual({ phone: '456', supportPhone: '', supportEmail: 'support@example.test' });
    });

    it('preserves a pre-existing settings.ticketing.inbound.address override (blocker #1)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({
        ticketing: { inbound: { enabled: false, address: 'support@tickets.acme.com', autoresponderEnabled: true } },
      });
      const getCaptured = mockUpdateCapture();

      // Card re-sends the COMPLETE ticketing.inbound including the override it read back.
      const res = await patchMe({ settings: { ticketing: { inbound: {
        enabled: true,
        defaultTriageOrgId: null,
        autoresponderEnabled: false,
        address: 'support@tickets.acme.com',
      } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.inbound.address).toBe('support@tickets.acme.com');
      expect(getCaptured().settings.ticketing.inbound.enabled).toBe(true);
      expect(getCaptured().settings.ticketing.inbound.autoresponderEnabled).toBe(false);
    });

    // W07 (#4176): the AI reply disclosure is a sibling of `inbound`.
    it('aiReplies: an inbound save preserves ticketing.aiReplies', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({
        ticketing: { inbound: { enabled: true }, aiReplies: { line: 'Thanks for writing in to the team!', revision: 2 } },
      });
      const getCaptured = mockUpdateCapture();
      const res = await patchMe({ settings: { ticketing: { inbound: { enabled: false } } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.aiReplies).toEqual({ line: 'Thanks for writing in to the team!', revision: 2 });
    });

    it('aiReplies: a line change bumps revision server-side; an unchanged line keeps it', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 2 } } });
      let getCaptured = mockUpdateCapture();
      let res = await patchMe({ settings: { ticketing: { aiReplies: { line: 'Our assistant drafts routine answers for us.' } } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.aiReplies).toEqual({ line: 'Our assistant drafts routine answers for us.', revision: 3 });

      mockCurrentPartnerSelect({ ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 2 } } });
      getCaptured = mockUpdateCapture();
      res = await patchMe({ settings: { ticketing: { aiReplies: { line: '  Thanks for writing in to the team!  ' } } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.aiReplies).toEqual({ line: 'Thanks for writing in to the team!', revision: 2 });

      mockCurrentPartnerSelect({ ticketing: { aiReplies: { line: 'Thanks for writing in to the team!', revision: 2 } } });
      getCaptured = mockUpdateCapture();
      res = await patchMe({ settings: { ticketing: { aiReplies: { line: null } } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.aiReplies).toEqual({ line: null, revision: 3 });
    });

    it('aiReplies: the client cannot send revision, a URL or a newline', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      mockUpdateCapture();
      for (const aiReplies of [
        { line: 'Thanks for writing in to the team!', revision: 9 },
        { line: 'see https://example.com for help today' },
        { line: 'two\nlines of disclosure text here' },
      ]) {
        const res = await patchMe({ settings: { ticketing: { aiReplies } } });
        expect(res.status).toBe(400);
      }
    });

    it('preserves settings.security.ipAllowlist when only ticketing.inbound is patched (R8)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({
        security: { ipAllowlist: ['203.0.113.0/24'], requireMfa: true },
        ticketing: { inbound: { enabled: false } },
      });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ticketing: { inbound: {
        enabled: true, defaultTriageOrgId: null, autoresponderEnabled: false,
      } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.security.ipAllowlist).toEqual(['203.0.113.0/24']);
      expect(getCaptured().settings.ticketing.inbound.enabled).toBe(true);
    });

    it('cannot write settings.ai — residency has one home (/ai/models/residency)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ ai: { residencyRequired: true } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ai: { residencyRequired: false } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ai).toEqual({ residencyRequired: true });
    });

    // defaultTriageOrgId write-time validation: the PATCH must reject (400) an id
    // that does not reference an org in the caller's partner, and accept one that
    // does. The first select() returns the current partner; the second is the org
    // ownership check (rows = match, [] = foreign/nonexistent).
    function mockPartnerThenOrg(settings: Record<string, unknown>, orgRows: unknown[]) {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue(orgRows),
            }),
          }),
        } as any);
    }

    it('rejects a defaultTriageOrgId that is not an org in the partner (400)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockPartnerThenOrg({ ticketing: { inbound: { enabled: false } } }, []); // org check → no row
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ticketing: { inbound: {
        enabled: true, defaultTriageOrgId: '11111111-1111-1111-1111-111111111111', autoresponderEnabled: true,
      } } } });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/defaultTriageOrgId must reference an organization/i);
      // The write must NOT have run.
      expect(getCaptured()).toBeUndefined();
    });

    it('accepts a defaultTriageOrgId that belongs to the partner (200)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const orgId = '22222222-2222-2222-2222-222222222222';
      mockPartnerThenOrg({ ticketing: { inbound: { enabled: false } } }, [{ id: orgId }]); // org check → match
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ticketing: { inbound: {
        enabled: true, defaultTriageOrgId: orgId, autoresponderEnabled: true,
      } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.inbound.defaultTriageOrgId).toBe(orgId);
    });

    // defaultAssigneeUserId: a CHANGED value must pass isAssignableInboundDefaultUser
    // (an active member of this partner with ticket access; its own real-Postgres
    // suite covers the predicate). The route's job is to call it with the
    // caller's partner and refuse before writing.
    describe('defaultAssigneeUserId', () => {
      const USER = '44444444-4444-4444-8444-444444444444';
      beforeEach(() => {
        isAssignableInboundDefaultUserMock.mockReset();
      });

      it('rejects a user the partner cannot assign (400, nothing written)', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockCurrentPartnerSelect({ ticketing: { inbound: { enabled: true } } });
        isAssignableInboundDefaultUserMock.mockResolvedValue(false);
        const getCaptured = mockUpdateCapture();

        const res = await patchMe({ settings: { ticketing: { inbound: { enabled: true, defaultAssigneeUserId: USER } } } });

        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe('DEFAULT_ASSIGNEE_NOT_ASSIGNABLE');
        expect(isAssignableInboundDefaultUserMock).toHaveBeenCalledWith(USER, 'partner-123');
        expect(getCaptured()).toBeUndefined();
      });

      it('stores an assignable user and reads it back in the written settings (200)', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockCurrentPartnerSelect({ ticketing: { inbound: { enabled: true } } });
        isAssignableInboundDefaultUserMock.mockResolvedValue(true);
        const getCaptured = mockUpdateCapture();

        const res = await patchMe({ settings: { ticketing: { inbound: { enabled: true, defaultAssigneeUserId: USER } } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.ticketing.inbound.defaultAssigneeUserId).toBe(USER);
      });

      it('re-checks an unchanged value on every save: a user who stopped qualifying is refused', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockCurrentPartnerSelect({ ticketing: { inbound: { enabled: true, defaultAssigneeUserId: USER } } });
        isAssignableInboundDefaultUserMock.mockResolvedValue(false);
        const getCaptured = mockUpdateCapture();

        const res = await patchMe({ settings: { ticketing: { inbound: { enabled: false, defaultAssigneeUserId: USER } } } });

        expect(res.status).toBe(400);
        expect(isAssignableInboundDefaultUserMock).toHaveBeenCalledWith(USER, 'partner-123');
        expect(getCaptured()).toBeUndefined();
      });

      it('clears the default with null without a check', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockCurrentPartnerSelect({ ticketing: { inbound: { enabled: true, defaultAssigneeUserId: USER } } });
        const getCaptured = mockUpdateCapture();

        const res = await patchMe({ settings: { ticketing: { inbound: { enabled: true, defaultAssigneeUserId: null } } } });

        expect(res.status).toBe(200);
        expect(isAssignableInboundDefaultUserMock).not.toHaveBeenCalled();
        expect(getCaptured().settings.ticketing.inbound.defaultAssigneeUserId).toBeNull();
      });

      it('lists default-assignee candidates for a full-access partner admin', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        listAssignableMock.mockResolvedValue([{ id: USER, name: 'Tess', email: 't@msp.example' }]);

        const res = await app.request('/orgs/partners/me/default-assignee-candidates');

        expect(res.status).toBe(200);
        expect((await res.json()).data).toEqual([{ id: USER, name: 'Tess', email: 't@msp.example' }]);
        expect(listAssignableMock).toHaveBeenCalledWith('partner-123');
      });

      it('refuses the candidate list to a partner user without full partner access (403)', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', partnerOrgAccess: 'selected' });

        const res = await app.request('/orgs/partners/me/default-assignee-candidates');

        expect(res.status).toBe(403);
        expect(listAssignableMock).not.toHaveBeenCalled();
      });

      it('rejects a value that is not a uuid at the schema (400)', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockCurrentPartnerSelect({ ticketing: { inbound: { enabled: true } } });
        const getCaptured = mockUpdateCapture();

        const res = await patchMe({ settings: { ticketing: { inbound: { enabled: true, defaultAssigneeUserId: 'bob' } } } });

        expect(res.status).toBe(400);
        expect(getCaptured()).toBeUndefined();
      });
    });

    it('skips the org check when defaultTriageOrgId is null (200)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // Only the current-partner select should be consumed; no org check select.
      mockCurrentPartnerSelect({ ticketing: { inbound: { enabled: false } } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ticketing: { inbound: {
        enabled: true, defaultTriageOrgId: null, autoresponderEnabled: true,
      } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.inbound.defaultTriageOrgId).toBeNull();
    });
  });

  describe('PATCH /orgs/partners/me — ml feature settings', () => {
    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }
    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }]) }) };
        })
      } as any);
      return () => captured;
    }
    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    }

    // settings.flows has one home: PUT /flows/limits (W05 #5220). PATCH
    // /partners/me (no automations.write, no partner-wide gate) must neither
    // change nor erase it.
    it('cannot write settings.flows, and keeps the stored block', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ flows: { monthlyRunsPerFlow: 500 } });
      const getCaptured = mockUpdateCapture();
      const res = await patchMe({ settings: { flows: { monthlyRunsPerFlow: 1 }, ml: { anomalies: { enabled: true } } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.flows).toEqual({ monthlyRunsPerFlow: 500 });
    });

    it('cannot create settings.flows when none is stored', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();
      const res = await patchMe({ settings: { flows: { monthlyRunsPerFlow: 1 }, ml: { anomalies: { enabled: true } } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings).not.toHaveProperty('flows');
    });

    it('persists settings.ml.anomalies (the schema must not strip it) and keeps sibling ml keys', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ ml: { rca: { enabled: true } }, security: { requireMfa: true } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ml: { anomalies: { enabled: true, create_alerts: false } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ml).toEqual({ rca: { enabled: true }, anomalies: { enabled: true, create_alerts: false } });
      expect(getCaptured().settings.security).toEqual({ requireMfa: true });
    });

    it('persists settings.ml.remediation_suggestions without clobbering ml.anomalies (#6934)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ ml: { anomalies: { enabled: true, create_alerts: true } } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ml: { remediation_suggestions: { enabled: true } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ml).toEqual({
        anomalies: { enabled: true, create_alerts: true },
        remediation_suggestions: { enabled: true },
      });
    });

    it('keeps ml.remediation_suggestions when the anomalies card saves (#6934)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ ml: { remediation_suggestions: { enabled: true } } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ml: { anomalies: { enabled: false, create_alerts: false } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ml).toEqual({
        remediation_suggestions: { enabled: true },
        anomalies: { enabled: false, create_alerts: false },
      });
    });

    it('rejects a non-boolean ml.remediation_suggestions.enabled', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      mockUpdateCapture();
      const res = await patchMe({ settings: { ml: { remediation_suggestions: { enabled: 'yes' } } } });
      expect(res.status).toBe(400);
    });

    it('rejects a non-boolean ml.anomalies.enabled', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      mockUpdateCapture();
      const res = await patchMe({ settings: { ml: { anomalies: { enabled: 'yes' } } } });
      expect(res.status).toBe(400);
    });

    it('persists settings.networkProxy.dedicatedTunnelOrigin and rejects a non-boolean value (#8155)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ ml: { rca: { enabled: true } } });
      const getCaptured = mockUpdateCapture();

      const ok = await patchMe({ settings: { networkProxy: { dedicatedTunnelOrigin: true } } });
      expect(ok.status).toBe(200);
      expect(getCaptured().settings.networkProxy).toEqual({ dedicatedTunnelOrigin: true });

      const bad = await patchMe({ settings: { networkProxy: { dedicatedTunnelOrigin: 'yes' } } });
      expect(bad.status).toBe(400);
    });
  });

  describe('PATCH /orgs/partners/me — emailTemplates', () => {

    it.each(['payment_reminder', 'payment_overdue'])('accepts %s', async (id) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const captured = mockUpdateCapture();
      const fields = {
        subject: 'Invoice {{invoice_number}}', heading: 'Payment reminder',
        buttonLabel: 'Pay invoice', html: '<p>{{amount_due}} by {{due_date}}</p>',
      };
      const response = await patchMe({ settings: { emailTemplates: { [id]: fields } } });
      expect(response.status).toBe(200);
      expect(captured().settings.emailTemplates[id]).toEqual(fields);
    });

    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    const fourFields = {
      subject: 'New reply: {{ticket_subject}}',
      heading: 'Hello {{requester_name}}',
      buttonLabel: 'View ticket',
      html: '<p>Your ticket {{ticket_number}} has a reply.</p>',
    };

    it('accepts the four fields for a known template id', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: { ticket_comment_notification: fourFields } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.emailTemplates.ticket_comment_notification).toEqual(fourFields);
    });

    it('accepts quote_send as a template id', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: { quote_send: fourFields } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.emailTemplates.quote_send).toEqual(fourFields);
    });

    it.each(['autopay_request', 'autopay_enrolled', 'autopay_stopped', 'card_expiring'])('accepts %s as a template id', async (id) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();
      const res = await patchMe({ settings: { emailTemplates: { [id]: fourFields } } });
      expect(res.status).toBe(200);
      expect(getCaptured().settings.emailTemplates[id]).toEqual(fourFields);
    });

    it('rejects an unknown template id with 400 and never writes', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: {
        not_a_template: { subject: 'x', heading: null, buttonLabel: null, html: '<p>x</p>' },
      } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });

    it('rejects html longer than 20_000 with 400 and never writes', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: {
        ticket_comment_notification: { ...fourFields, html: 'a'.repeat(20_001) },
      } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });

    it('preserves a sibling template id when only one id is patched', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({
        emailTemplates: {
          ticket_resolved: {
            subject: 'Keep me',
            heading: null,
            buttonLabel: null,
            html: '<p>Resolved</p>',
          },
        },
      });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: { ticket_comment_notification: fourFields } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.emailTemplates.ticket_resolved).toEqual({
        subject: 'Keep me',
        heading: null,
        buttonLabel: null,
        html: '<p>Resolved</p>',
      });
      expect(getCaptured().settings.emailTemplates.ticket_comment_notification).toEqual(fourFields);
    });

    it('sanitizes stored html and returns strip warnings', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: {
        ticket_comment_notification: {
          subject: null,
          heading: null,
          buttonLabel: null,
          html: '<script>alert(1)</script><p>Hi</p>',
        },
      } } });

      expect(res.status).toBe(200);
      const stored = getCaptured().settings.emailTemplates.ticket_comment_notification.html as string;
      expect(stored).not.toMatch(/script/i);
      expect(stored).toContain('Hi');
      const body = await res.json() as { warnings?: unknown };
      expect(body.warnings).toEqual([
        {
          code: 'UNSUPPORTED_HTML_TAGS_REMOVED',
          field: 'emailTemplates.ticket_comment_notification.html',
          removedTags: ['script'],
        },
      ]);
    });

    it('preserves ticketing.inbound and emailTemplates when only inbound is patched', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({
        ticketing: { inbound: { enabled: false, address: 'support@tickets.acme.com' } },
        emailTemplates: {
          ticket_resolved: {
            subject: 'Keep resolved',
            heading: null,
            buttonLabel: null,
            html: '<p>Done</p>',
          },
        },
      });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { ticketing: { inbound: {
        enabled: true,
        defaultTriageOrgId: null,
        autoresponderEnabled: false,
        address: 'support@tickets.acme.com',
      } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.ticketing.inbound).toMatchObject({
        enabled: true,
        defaultTriageOrgId: null,
        autoresponderEnabled: false,
        address: 'support@tickets.acme.com',
      });
      expect(getCaptured().settings.emailTemplates.ticket_resolved).toEqual({
        subject: 'Keep resolved',
        heading: null,
        buttonLabel: null,
        html: '<p>Done</p>',
      });
    });

    it('stores trimmed empty subject/heading/buttonLabel/html as null', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { emailTemplates: {
        ticket_autoresponse: {
          subject: '  ',
          heading: '',
          buttonLabel: '   ',
          html: '\n',
        },
      } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.emailTemplates.ticket_autoresponse).toEqual({
        subject: null,
        heading: null,
        buttonLabel: null,
        html: null,
      });
    });
  });

  describe('PATCH /orgs/partners/me — timeTracking.sessionSuggestions (W06 #3900)', () => {
    // Local copies of the helpers above (plain functions, safe to duplicate —
    // same pattern the ticketing.inbound describe uses).
    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('accepts settings.timeTracking.sessionSuggestions and deep-merges one level', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // A sibling block from the location-suggestions spec must survive a save
      // that only carries sessionSuggestions.
      mockCurrentPartnerSelect({ timeTracking: { locationSuggestions: { enabled: true } } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { timeTracking: { sessionSuggestions: {
        enabled: true, minSessionSeconds: 300, mergeGapMinutes: 5,
      } } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.timeTracking).toEqual({
        locationSuggestions: { enabled: true },
        sessionSuggestions: { enabled: true, minSessionSeconds: 300, mergeGapMinutes: 5 },
      });
    });

    it('rejects out-of-range suggestion thresholds with 400', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { timeTracking: { sessionSuggestions: {
        enabled: true, minSessionSeconds: 5,
      } } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });

    it('rejects an unknown key inside sessionSuggestions (400) so a typo is never silently stored', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const res = await patchMe({ settings: { timeTracking: { sessionSuggestions: { enabledd: true } } } });
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH /orgs/partners/me — topologyFeatureFlags', () => {
    // Local copies of the helpers above (plain functions, safe to duplicate —
    // same pattern the timeTracking describe uses).
    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('accepts settings.topologyFeatureFlags and deep-merges one level so sibling flags survive', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ topologyFeatureFlags: { materialization: true, physical: false } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { topologyFeatureFlags: { ui: true } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.topologyFeatureFlags).toEqual({
        materialization: true,
        physical: false,
        ui: true,
      });
    });

    it('rejects an unknown flag name with 400 so a typo is never silently stored', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { topologyFeatureFlags: { uii: true } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });

    it('rejects a non-boolean flag value with 400', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { topologyFeatureFlags: { ui: 'yes' } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });
  });

  // #9674: partner Custom CSS now reaches every child org's portal, so the
  // partner write path must apply the same disallowed-pattern rules as the org
  // portal-settings write path (updatePortalSettingsSchema).
  describe('PATCH /orgs/partners/me — branding.customCss (#9674)', () => {
    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it.each([
      ['POST', '/orgs/partners', { name: 'Example', slug: 'example' }],
      ['PATCH', '/orgs/partners/partner-123', {}],
    ] as const)('validates the tray icon on system partner writes through %s %s', async (method, path, fields) => {
      setAuthContext({ scope: 'system' });
      const res = await app.request(path, {
        method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, settings: { branding: { trayIconUrl: 'https://example.test/icon.png' } } }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'not_png' });
    });

    it('returns 400 and a validation code when saving a bad tray icon', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const captured = mockUpdateCapture();
      const res = await patchMe({ settings: { branding: { trayIconUrl: 'data:image/png;base64,/9j/' } } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'not_png' });
      expect(captured()).toBeUndefined();
    });

    it.each([null, '', undefined])('clears the saved tray icon with %j', async (trayIconUrl) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const previous = 'data:image/png;base64,' + Buffer.from(png(64, 64)).toString('base64');
      mockCurrentPartnerSelect({ branding: { trayIconUrl: previous, primaryColor: '#112233' } });
      const captured = mockUpdateCapture();
      const res = await patchMe({ settings: { branding: { trayIconUrl, primaryColor: '#112233' } } });
      expect(res.status).toBe(200);
      expect(captured().settings.branding).toEqual({ primaryColor: '#112233' });
    });

    it('refuses an oversized tray icon on partner save', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const captured = mockUpdateCapture();
      const trayIconUrl = 'data:image/png;base64,' + Buffer.from(png(4096, 4096)).toString('base64');
      const res = await patchMe({ settings: { branding: { trayIconUrl } } });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'too_large' });
      expect(captured()).toBeUndefined();
    });

    it('stores the validated tray icon in partner branding', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const captured = mockUpdateCapture();
      const trayIconUrl = 'data:image/png;base64,' + Buffer.from(png(64, 64)).toString('base64');
      const res = await patchMe({ settings: { branding: { trayIconUrl } } });
      expect(res.status).toBe(200);
      expect(captured().settings.branding.trayIconUrl).toBe(trayIconUrl);
    });

    it('stores safe Custom CSS', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { branding: { customCss: '.portal-card { border-radius: 4px; }' } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.branding.customCss).toBe('.portal-card { border-radius: 4px; }');
    });

    it('accepts a branding save without Custom CSS, which clears it', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ branding: { customCss: '.old {}', primaryColor: '#111111' } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { branding: { primaryColor: '#222222' } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.branding).toEqual({ primaryColor: '#222222' });
    });

    it.each([
      ['@import', '@import "https://evil.example/x.css";'],
      ['a non-https url()', '.a { background: url(http://evil.example/x.png); }'],
      ['expression()', '.a { width: expression(alert(1)); }'],
      ['an escaped @import', '@\\69mport "x.css";'],
    ])('rejects %s with 400 and writes nothing', async (_label, css) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { branding: { customCss: css } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });

    // #11823: the colour and logo were `z.string()`, so a bad value saved "successfully".
    it.each([
      ['primaryColor', 'notacolor'],
      ['primaryColor', 'red'],
      ['primaryColor', '#12345'],
      ['primaryColor', 'url(javascript:alert(1))'],
      ['secondaryColor', '#gggggg'],
      ['logoUrl', 'javascript:alert(1)'],
      ['logoUrl', 'http://insecure.example/logo.png'],
      ['logoUrl', 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='],
    ])('rejects an invalid branding %s (%s) with 400, a field message and no write (#11823)', async (field, value) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { branding: { [field]: value } } });

      expect(res.status).toBe(400);
      const body = await res.json() as { error: string; details: Array<{ path: string[] }> };
      expect(body.details[0]!.path).toEqual(['settings', 'branding', field]);
      expect(body.error).toBeTruthy();
      expect(getCaptured()).toBeUndefined();
    });

    it('does not reject a legacy stored value that is re-sent unchanged, but still rejects a changed bad one (#11823)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ branding: { primaryColor: 'red', logoUrl: 'http://old.example/l.jpg' } });
      const getCaptured = mockUpdateCapture();

      const same = await patchMe({ settings: { branding: { primaryColor: 'red', logoUrl: 'http://old.example/l.jpg' } } });
      expect(same.status).toBe(200);
      expect(getCaptured().settings.branding).toEqual({ primaryColor: 'red', logoUrl: 'http://old.example/l.jpg' });

      const changed = await patchMe({ settings: { branding: { primaryColor: 'blue', logoUrl: 'http://old.example/l.jpg' } } });
      expect(changed.status).toBe(400);
      const body = await changed.json() as { details: Array<{ path: string[] }> };
      expect(body.details.map((d) => d.path.join('.'))).toEqual(['settings.branding.primaryColor']);
    });

    it('accepts #rgb / #rrggbb colours and an https or PNG data-URI logo (#11823)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { branding: {
        primaryColor: '#abc', secondaryColor: '#0F766E', logoUrl: 'data:image/png;base64,iVBORw0KGgo=',
      } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.branding).toMatchObject({ primaryColor: '#abc', secondaryColor: '#0F766E' });
    });

    it('rejects Custom CSS over the portal size cap with 400', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({});
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { branding: { customCss: `/*${'a'.repeat(PORTAL_CUSTOM_CSS_MAX_LENGTH)}*/` } } });

      expect(res.status).toBe(400);
      expect(getCaptured()).toBeUndefined();
    });
  });

  describe('PATCH /orgs/partners/me — security scalar clear (#8976)', () => {
    function mockCurrentPartnerSelect(settings: Record<string, unknown>) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('removes a stored sessionTimeout when the save carries an explicit null, keeping sibling fields', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ security: { sessionTimeout: 720, maxSessions: 3, ipAllowlist: ['10.0.0.0/8'] } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { security: { sessionTimeout: null, maxSessions: 3 } } });

      expect(res.status).toBe(200);
      const security = getCaptured().settings.security;
      expect('sessionTimeout' in security).toBe(false);
      expect(security.maxSessions).toBe(3);
      expect(security.ipAllowlist).toEqual(['10.0.0.0/8']);
    });

    it('still preserves a stored sessionTimeout when the key is omitted', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ security: { sessionTimeout: 720 } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { security: { maxSessions: 2 } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.security.sessionTimeout).toBe(720);
    });

    it('removes a stored requireMfa and ipAllowlist on an explicit null, so organizations decide again', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ security: { requireMfa: false, ipAllowlist: ['203.0.113.0/24'], sessionTimeout: 720 } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { security: { requireMfa: null, ipAllowlist: null } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.security).toEqual({ sessionTimeout: 720 });
    });

    it('removes the date format, time format and language on an explicit null and keeps every setting not sent', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({
        timezone: 'Europe/Berlin', dateFormat: 'DD/MM/YYYY', timeFormat: '24h', language: 'de-DE',
        defaults: { maintenanceWindow: '02:00-04:00' },
      });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { dateFormat: null, timeFormat: null, language: null } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings).toEqual({
        timezone: 'Europe/Berlin', defaults: { maintenanceWindow: '02:00-04:00' },
      });
    });

    // #10081: the bounds come from @breeze/shared (securityLimits.ts), which the
    // partner settings form validates with; the web maps these field paths back
    // onto the form, so the path is part of the contract.
    it.each([
      ['minLength', 5],
      ['minLength', 129],
      ['sessionTimeout', 721],
      ['maxSessions', 0],
      ['expirationDays', -1],
    ])('rejects security.%s = %s outside the shared bounds, keyed by its field path', async (key, value) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ security: {} });
      mockUpdateCapture();

      const res = await patchMe({ settings: { security: { [key]: value } } });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(Object.keys(body.details.fieldErrors)).toEqual([`settings.security.${key}`]);
    });

    it('accepts the shared bounds themselves', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      mockCurrentPartnerSelect({ security: {} });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { security: { minLength: 6, sessionTimeout: 720, maxSessions: 1, expirationDays: 0 } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.security).toMatchObject({ minLength: 6, sessionTimeout: 720, maxSessions: 1, expirationDays: 0 });
    });
  });

  describe('PATCH /orgs/partners/me — emailSignature', () => {
    // Local copies of the :id-block helpers (plain functions, safe to
    // duplicate — same pattern as the ticketing.inbound describe above).
    function mockCurrentPartnerSelect() {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {}, emailSignature: null }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings, emailSignature: data.emailSignature }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    beforeEach(() => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
    });

    // body.emailSignature?.trim() || null (orgs.ts ~716): an all-whitespace
    // value trims to '', which is falsy, so it persists as null rather than
    // as a whitespace string.
    it('persists a whitespace-only signature as null', async () => {
      mockCurrentPartnerSelect();
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ emailSignature: '   \n\t  ' });

      expect(res.status).toBe(200);
      expect(getCaptured().emailSignature).toBeNull();
    });

    // updatePartnerSettingsSchema caps emailSignature at 2000 chars — a longer
    // value must 400 via zValidator before the handler runs any DB write.
    it('rejects a signature over 2000 chars with 400 and never writes to the DB', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchMe({ emailSignature: 'a'.repeat(2001) });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('round-trips a valid signature into the update payload', async () => {
      mockCurrentPartnerSelect();
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ emailSignature: 'Best regards,\nAcme Support' });

      expect(res.status).toBe(200);
      expect(getCaptured().emailSignature).toBe('Best regards,\nAcme Support');
    });

    // body.emailSignature !== undefined gates the write (orgs.ts ~716) — an
    // omitted field must leave the column untouched rather than nulling it.
    it('leaves the signature untouched when the field is omitted', async () => {
      mockCurrentPartnerSelect();
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ name: 'Renamed Partner' });

      expect(res.status).toBe(200);
      expect(getCaptured()).not.toHaveProperty('emailSignature');
    });
  });

  describe('PATCH /orgs/partners/me — remoteAccessProviders referential validation (#3401)', () => {
    // Local helper copies, same shape as the sibling blocks above.
    function mockCurrentPartnerSelect() {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: {} }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    function provider(id: string, overrides: Record<string, unknown> = {}) {
      return {
        id,
        name: `Provider ${id}`,
        urlTemplate: 'rustdesk://{id}?password={password}',
        customFieldKey: 'rustdesk_id',
        enabled: true,
        ...overrides,
      };
    }

    beforeEach(() => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
    });

    // Resolution is a first-match find over the providers array, and each entry
    // carries its own urlTemplate and password — duplicated ids make credential
    // selection order-dependent. Must be rejected before any DB write.
    it('rejects duplicate provider ids with 400 and never writes', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchMe({ settings: { remoteAccessProviders: {
        defaultProviderId: 'rustdesk',
        providers: [provider('rustdesk'), provider('rustdesk', { name: 'Shadow copy' })],
      } } });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    // A dangling default silently resolves to no_provider_configured at launch
    // time (the Connect button just disappears) — reject it at save time instead.
    it('rejects a defaultProviderId that names no configured provider', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchMe({ settings: { remoteAccessProviders: {
        defaultProviderId: 'screenconnect',
        providers: [provider('rustdesk')],
      } } });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    // The merge replaces the sub-object wholesale, so a default with no provider
    // list at all is the same dangling state.
    it('rejects a defaultProviderId sent without any providers', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchMe({ settings: { remoteAccessProviders: {
        defaultProviderId: 'rustdesk',
      } } });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    // The UI's cleared state is defaultProviderId: '' (PartnerRemoteAccessTab) —
    // it must not be treated as a dangling reference.
    it('accepts an empty-string defaultProviderId as "no default"', async () => {
      mockCurrentPartnerSelect();
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { remoteAccessProviders: {
        defaultProviderId: '',
        providers: [provider('rustdesk')],
      } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings.remoteAccessProviders.providers).toHaveLength(1);
    });

    it('round-trips a valid config where the default names an existing provider', async () => {
      mockCurrentPartnerSelect();
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { remoteAccessProviders: {
        defaultProviderId: 'mesh',
        providers: [provider('rustdesk'), provider('mesh', { customFieldKey: 'mesh_node_id' })],
      } } });

      expect(res.status).toBe(200);
      const written = getCaptured().settings.remoteAccessProviders;
      expect(written.defaultProviderId).toBe('mesh');
      expect(written.providers.map((p: any) => p.id)).toEqual(['rustdesk', 'mesh']);
    });

    // A kept (masked) launcher password must not follow the launcher to a new
    // URL host: the same origin binding the log-forwarding credentials have.
    describe('launcher password bound to the urlTemplate host', () => {
      const storedTemplate = 'https://acme.screenconnect.com/Host#Access///{id}/Join';
      function mockStoredPartner() {
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
              limit: vi.fn().mockResolvedValue([{
                id: 'partner-123',
                name: 'P',
                settings: { remoteAccessProviders: { providers: [provider('sc', { urlTemplate: storedTemplate, password: 'stored-pw' })] } },
              }]),
            }),
          }),
        } as any);
      }

      it('rejects a masked password submitted with a changed launcher host', async () => {
        mockStoredPartner();
        const setSpy = vi.fn();
        vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

        const res = await patchMe({ settings: { remoteAccessProviders: {
          providers: [provider('sc', { urlTemplate: 'https://other.example.com/Host#Access///{id}/Join', password: '********' })],
        } } });

        expect(res.status).toBe(400);
        expect(JSON.stringify(await res.json())).toContain('re-enter');
        expect(setSpy).not.toHaveBeenCalled();
      });

      it('keeps the stored password when the launcher host is unchanged', async () => {
        mockStoredPartner();
        const getCaptured = mockUpdateCapture();

        const res = await patchMe({ settings: { remoteAccessProviders: {
          providers: [provider('sc', { urlTemplate: `${storedTemplate}?v=2`, password: '********' })],
        } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.remoteAccessProviders.providers[0].password).not.toBe('********');
      });

      it('accepts a changed launcher host when the password is re-entered', async () => {
        mockStoredPartner();
        mockUpdateCapture();

        const res = await patchMe({ settings: { remoteAccessProviders: {
          providers: [provider('sc', { urlTemplate: 'https://other.example.com/Host#Access///{id}/Join', password: 'new-pw' })],
        } } });

        expect(res.status).toBe(200);
      });
    });
  });

  describe('DELETE /orgs/partners/:id', () => {
    it('should delete a partner', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-1' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/partner-1', {
        method: 'DELETE'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // #3996 — the hard delete flips status to `churned`, which is not a
      // draining status either, so this route composes its status write into
      // the abort exactly like the PATCH path. Without this assertion a
      // revert of THIS handler to a bare `db.update(...)` — reopening the
      // commit-then-cancel window on the delete path only — stays green.
      expect(abortPartnerOffboardingAroundStatusChange).toHaveBeenCalledWith(
        'partner-1',
        expect.any(Function)
      );
      expect(revokePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
    });

    it('should return 404 when partner not found', async () => {
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/missing', {
        method: 'DELETE'
      });

      expect(res.status).toBe(404);
    });
  });

  describe('GET /orgs/organizations', () => {
    // GET /orgs/organizations ends with one grouped per-org device-count query
    // (#3699), shaped as db.select({...}).from(devices).where(...).groupBy(...).
    // Mirrors mockSiteDeviceCounts, which does the same for GET /orgs/sites.
    // Only needed when the page returns rows — an empty page skips the query.
    const mockOrgDeviceCounts = (rows: Array<{ orgId: string; count: number }>) =>
      ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            groupBy: vi.fn().mockResolvedValue(rows)
          })
        })
      }) as any;

    // Partner scope reads partners.settings for the preferred org order. Since
    // #4004 that order is the leading ORDER BY term of the page query itself,
    // so the read lands BETWEEN the count and the page query — ahead of the
    // rows it sorts, not after them. It has to be queued explicitly once
    // anything follows it, or it consumes the next mock.
    const mockPartnerOrderSettings = () =>
      ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      }) as any;

    it('should return organizations with pagination', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce(mockPartnerOrderSettings())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: 'org-1' }])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce(mockOrgDeviceCounts([{ orgId: 'org-1', count: 2 }]));

      const res = await app.request('/orgs/organizations?page=1&limit=1');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.pagination.total).toBe(1);
    });

    // #3699 — the web card renders `{{count}} devices`. With no count in the
    // payload that interpolated to a bare " devices", which reads as either a
    // loading bug or an empty tenant on the one screen where the number is the
    // point. An org absent from the grouped result is a real 0, not unknown.
    it('returns a device count per organization, defaulting an org with none to 0', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1', 'org-2'] });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 2 }])
          })
        } as any)
        .mockReturnValueOnce(mockPartnerOrderSettings())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }])
                })
              })
            })
          })
        } as any)
        // org-2 has no devices, so the grouped query simply omits it.
        .mockReturnValueOnce(mockOrgDeviceCounts([{ orgId: 'org-1', count: 12 }]));

      const res = await app.request('/orgs/organizations?page=1&limit=10');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.find((o: { id: string }) => o.id === 'org-1').deviceCount).toBe(12);
      expect(body.data.find((o: { id: string }) => o.id === 'org-2').deviceCount).toBe(0);
    });

    // #5315 — the org card counted decommissioned devices while every other
    // device surface (fleet list, org record Overview tile and Devices tab)
    // hides them, so a removed device made this card read one higher than the
    // record it links to. Assert on the bound parameter: this suite mocks the
    // schema module, so column names render blank in the compiled statement,
    // and a JSON dump of the condition would match `devices.status`'s own
    // `enumValues` and pass against unfixed code.
    it('excludes decommissioned devices from the per-organization device count', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });
      let countWhere: SQL | undefined;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce(mockPartnerOrderSettings())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: 'org-1' }])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((condition: SQL) => {
              countWhere = condition;
              return { groupBy: vi.fn().mockResolvedValue([{ orgId: 'org-1', count: 12 }]) };
            })
          })
        } as any);

      const res = await app.request('/orgs/organizations?page=1&limit=10');

      expect(res.status).toBe(200);
      expect(countWhere).toBeDefined();
      // This suite mocks the schema module, so column names render blank in the
      // compiled statement — assert on the bound parameters instead, which
      // carry BOTH the sentinel identifying the column and the excluded value.
      // Pairing them is what rules out the filter landing on the wrong column.
      const compiled = new PgDialect().sqlToQuery(countWhere as SQL);
      expect(compiled.sql).toContain('<>');
      expect(compiled.params).toContain('decommissioned');
      expect(compiled.params).toContainEqual({ __column: 'devices.status' });
    });

    // ── includeArchived (Wave 4 Task 3) ────────────────────────────────────
    // Archived orgs are NOT in accessibleOrgIds (computeAccessibleOrgIds
    // allowlists active|trial), so they can never come out of the paginated
    // query — they are read through the READ ONLY archived context and
    // appended. These cases pin WHEN that read fires and WHO it is scoped to.
    describe('includeArchived', () => {
      // Queues EXACTLY the db.select calls the handler makes: count, page rows,
      // partner-order settings, and — only when the page returned rows — the
      // grouped device count. An extra queued `mockReturnValueOnce` is not
      // harmless: `vi.clearAllMocks()` clears calls but NOT the once-queue, so
      // a leftover leaks into the next test and cascades through the file.
      const mockOnePartnerPage = (orgIds: string[], total = orgIds.length) => {
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: total }])
            })
          } as any)
          .mockReturnValueOnce(mockPartnerOrderSettings())
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({
                    orderBy: vi.fn().mockResolvedValue(orgIds.map((id) => ({ id })))
                  })
                })
              })
            })
          } as any);
        if (orgIds.length > 0) {
          vi.mocked(db.select).mockReturnValueOnce(mockOrgDeviceCounts([]));
        }
      };

      it('does not read archived orgs at all without the flag', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });
        mockOnePartnerPage(['org-1']);

        const res = await app.request('/orgs/organizations?page=1&limit=10');

        expect(res.status).toBe(200);
        expect(listArchivedOrgs).not.toHaveBeenCalled();
      });

      it('appends flagged archived orgs, scoped to the caller partner', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });
        mockOnePartnerPage(['org-1']);
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({
          orgs: [{ id: 'org-archived', status: 'archived', archived: true, deviceCount: 4 } as any],
          truncated: false
        });

        const res = await app.request('/orgs/organizations?page=1&limit=10&includeArchived=true');

        expect(res.status).toBe(200);
        expect(listArchivedOrgs).toHaveBeenCalledWith({
          scope: { kind: 'partner', partnerId: 'partner-123' },
          search: undefined,
          limit: 10
        });
        const body = await res.json();
        expect(body.data.map((o: { id: string }) => o.id)).toEqual(['org-1', 'org-archived']);
        expect(body.data[1].archived).toBe(true);
        // Archived rows ride along OUTSIDE the pagination arithmetic.
        expect(body.pagination.total).toBe(1);
        expect(body.archivedTruncated).toBe(false);
      });

      // #4166 — clicking Archive parks the org in `offboarding` for the whole
      // agent-drain window. It matched neither allowlist, so it disappeared
      // from BOTH branches of the union and Restore became unreachable. The
      // status predicate itself is pinned on compiled SQL in
      // services/archivedOrgReads.scope.test.ts (the service is mocked here);
      // this case pins the ROUTE wiring — an archive-drain row reaches the
      // caller, flagged, through the same append.
      it('serves an org mid-archive-drain (offboarding) through the archived block', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });
        mockOnePartnerPage(['org-1']);
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({
          orgs: [{
            id: 'org-draining',
            status: 'offboarding',
            offboardingTarget: 'archive',
            archived: true,
            purgeAt: '2026-10-01T00:00:00.000Z',
            deviceCount: 2
          } as any],
          truncated: false
        });

        const res = await app.request('/orgs/organizations?page=1&limit=10&includeArchived=true');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((o: { id: string }) => o.id)).toEqual(['org-1', 'org-draining']);
        // `archived: true` means "read through the READ ONLY archived door",
        // NOT `status === 'archived'` — the UI branches on the flag for
        // read-onlyness and on `status` for what to render.
        expect(body.data[1]).toMatchObject({
          archived: true,
          status: 'offboarding',
          offboardingTarget: 'archive'
        });
      });

      // #4166 — system scope short-circuits every RLS predicate and its live
      // branch carries NO status filter, so archive-lifecycle orgs already come
      // back from the paginated query. Appending the flagged copy on top would
      // return each of them twice.
      it('excludes archive-lifecycle orgs from the system-scope live query when appending', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        let capturedWhere: unknown;
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn((cond: unknown) => {
                capturedWhere = cond;
                return Promise.resolve([{ count: 0 }]);
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([]) })
                })
              })
            })
          } as any);
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({ orgs: [], truncated: false });

        const res = await app.request('/orgs/organizations?page=1&limit=10&includeArchived=true');

        expect(res.status).toBe(200);
        // The exclusion rides on the SHARED `conditions`, so it constrains the
        // COUNT as well as the rows — and on every page, not only the last one
        // where the append happens (the duplicate would otherwise sit on
        // whichever page the live query put it).
        //
        // Scope of this assertion: it proves the route WIRES the exclusion in,
        // not that the predicate's boolean structure is right. `../db/schema`
        // is mocked with plain sentinels here, so drizzle cannot render them as
        // identifiers and compiles them as bound params — the shape collapses
        // to `not ($1 = $2 or ($3 = $4 and $5 = $6))` regardless of which
        // columns those params stand for. The STRUCTURE is pinned against real
        // drizzle columns in services/archivedOrgReads.scope.test.ts
        // ('archive-lifecycle predicate (#4166)'), which is the suite to fix if
        // this predicate's logic ever needs re-asserting.
        const { sql: compiled, params } = new PgDialect().sqlToQuery(capturedWhere as SQL);
        expect(compiled).toContain('not (');
        expect(params).toEqual(
          expect.arrayContaining([
            { __column: 'organizations.status' },
            { __column: 'organizations.offboardingTarget' },
            'archived',
            'offboarding',
            'archive',
          ]),
        );
      });

      // `conditions` is built by a ternary on `queryPartnerId`, so the
      // partner-filtered arm needs its own case — the exclusion is easy to add
      // to one branch and miss in the other.
      it('applies the exclusion on the partnerId-filtered system-scope arm too', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        let capturedWhere: unknown;
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn((cond: unknown) => {
                capturedWhere = cond;
                return Promise.resolve([{ count: 0 }]);
              })
            })
          } as any)
          .mockReturnValueOnce(mockPartnerOrderSettings())
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([]) })
                })
              })
            })
          } as any);
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({ orgs: [], truncated: false });

        const res = await app.request(
          '/orgs/organizations?page=1&limit=10&includeArchived=true'
          + '&partnerId=11111111-1111-4111-8111-111111111111'
        );

        expect(res.status).toBe(200);
        const { sql: compiled } = new PgDialect().sqlToQuery(capturedWhere as SQL);
        expect(compiled).toContain('not (');
      });

      // Without the opt-in nothing changes: a platform admin still sees
      // archive-lifecycle orgs (unflagged) in the live list, exactly as before.
      it('leaves the system-scope live query untouched without includeArchived', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        let capturedWhere: unknown;
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn((cond: unknown) => {
                capturedWhere = cond;
                return Promise.resolve([{ count: 0 }]);
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([]) })
                })
              })
            })
          } as any);

        const res = await app.request('/orgs/organizations?page=1&limit=10');

        expect(res.status).toBe(200);
        const { sql: compiled } = new PgDialect().sqlToQuery(capturedWhere as SQL);
        expect(compiled).not.toContain('not (');
      });

      // The archived block is capped at `limit` instead of being paginated, so
      // the response has to SAY when that cap dropped tenants — an archived org
      // silently missing from the list is one whose purge timer nobody sees.
      it('reports archivedTruncated when the archived block hit its cap', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });
        mockOnePartnerPage(['org-1']);
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({
          orgs: Array.from({ length: 10 }, (_, i) => (
            { id: `org-archived-${i}`, status: 'archived', archived: true, deviceCount: 0 } as any
          )),
          truncated: true
        });

        const res = await app.request('/orgs/organizations?page=1&limit=10&includeArchived=true');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toHaveLength(11); // 1 live + the capped 10
        expect(body.archivedTruncated).toBe(true);
      });

      // An empty page past the end of the live list is NOT the tail: with
      // total=1 and limit=1, page 2 is empty and would otherwise append a
      // second copy of every archived org to a page walk.
      it('does not append on an empty page past the end of the live list', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });
        mockOnePartnerPage([], 1);

        const res = await app.request('/orgs/organizations?page=2&limit=1&includeArchived=true');

        expect(res.status).toBe(200);
        expect((await res.json()).data).toEqual([]);
        expect(listArchivedOrgs).not.toHaveBeenCalled();
      });

      // fetchAllOrganizations.ts walks every page and concatenates. Appending
      // on each one would repeat every archived org per page.
      it('appends only on the final page of the live result set', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1', 'org-2'] });
        mockOnePartnerPage(['org-1'], 2);

        const res = await app.request('/orgs/organizations?page=1&limit=1&includeArchived=true');

        expect(res.status).toBe(200);
        expect(listArchivedOrgs).not.toHaveBeenCalled();
      });

      // A partner whose only orgs are archived has an EMPTY accessibleOrgIds.
      // That short-circuited the whole handler before Wave 4, which would have
      // made the flag a no-op for exactly the tenant it exists to serve.
      it('still returns archived orgs when the partner has no live orgs', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [] });
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({
          orgs: [{ id: 'org-archived', status: 'archived', archived: true, deviceCount: 0 } as any],
          truncated: false
        });

        const res = await app.request('/orgs/organizations?includeArchived=true');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((o: { id: string }) => o.id)).toEqual(['org-archived']);
        // No live-org queries were issued at all — there is nothing to query.
        expect(db.select).not.toHaveBeenCalled();
      });

      // A partner token with no partnerId must get NOTHING, never every
      // partner's archived orgs (partnerId: null means "all" in the service).
      it('reads nothing for a partner-scope caller with no partner id', async () => {
        setAuthContext({ scope: 'partner', partnerId: null, accessibleOrgIds: [] });

        const res = await app.request('/orgs/organizations?includeArchived=true');

        expect(res.status).toBe(200);
        expect(listArchivedOrgs).not.toHaveBeenCalled();
        expect((await res.json()).data).toEqual([]);
      });

      // Review fix I-1: archived orgs are absent from accessibleOrgIds for
      // EVERY member, so partner-id-only scoping meant archiving an org WIDENED
      // who could read its full row (settings blob included) to techs who were
      // 404'd on it the day before.
      it("narrows the archived read to a 'selected' member's own selection", async () => {
        selectedOrgIds.current = ['org-archived-mine'];
        setAuthContext({
          scope: 'partner', partnerId: 'partner-123',
          partnerOrgAccess: 'selected', accessibleOrgIds: ['org-1']
        });
        mockOnePartnerPage(['org-1']);
        vi.mocked(listArchivedOrgs).mockResolvedValueOnce({ orgs: [], truncated: false });

        const res = await app.request('/orgs/organizations?page=1&limit=10&includeArchived=true');

        expect(res.status).toBe(200);
        expect(listArchivedOrgs).toHaveBeenCalledWith({
          scope: { kind: 'partnerSelection', partnerId: 'partner-123', orgIds: ['org-archived-mine'] },
          search: undefined,
          limit: 10
        });
      });

      it("reads nothing at all for an org_access='none' member", async () => {
        setAuthContext({
          scope: 'partner', partnerId: 'partner-123',
          partnerOrgAccess: 'none', accessibleOrgIds: []
        });

        const res = await app.request('/orgs/organizations?includeArchived=true');

        expect(res.status).toBe(200);
        expect(listArchivedOrgs).not.toHaveBeenCalled();
      });
    });

    // The grouped count is ONE query for the whole page, not a per-row
    // subselect: this endpoint is walked page-by-page by fetchAllOrganizations,
    // so a correlated count would multiply into hundreds of queries per render.
    it('costs one grouped query for the page rather than one per organization', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1', 'org-2', 'org-3'] });
      const groupBySpy = vi.fn().mockResolvedValue([]);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 3 }])
          })
        } as any)
        .mockReturnValueOnce(mockPartnerOrderSettings())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: 'org-1' }, { id: 'org-2' }, { id: 'org-3' }])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ groupBy: groupBySpy })
          })
        } as any);

      const res = await app.request('/orgs/organizations?page=1&limit=10');

      expect(res.status).toBe(200);
      expect(groupBySpy).toHaveBeenCalledTimes(1);
      const body = await res.json();
      expect(body.data.every((o: { deviceCount: number }) => o.deviceCount === 0)).toBe(true);
    });

    // #3462: apps/web/src/lib/fetchAllOrganizations.ts pages through this
    // general (partner/system-scope) branch with LIMIT/OFFSET. `created_at`
    // is `defaultNow()` and Postgres `now()` is the TRANSACTION timestamp, so
    // every org written in one transaction (seed, bulk import, migration)
    // shares a byte-identical value — ordering on that tied key alone leaves
    // row order undefined between two page fetches, and the walk would
    // silently see some orgs twice and miss others. This exercises the
    // general paginated branch (partner scope), NOT the own-org early-return
    // branch covered by the projection test below.
    //
    // This asserts the ARGUMENTS handed to a mocked `orderBy`, which cannot see
    // what Postgres would actually run. The compiled-SQL assertions in
    // `orgs.listQuery.test.ts` are the real guard on the emitted ORDER BY; this
    // case pins only that the route reaches the builder on the partner branch.
    it('appends a unique id tiebreaker to the sort so paging is stable', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      let capturedOrderBy: unknown[] = [];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 0 }])
          })
        } as any)
        // No stored order, so the sort is the bare tiebreaker.
        .mockReturnValueOnce(mockPartnerOrderSettings())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockImplementation((...args: unknown[]) => {
                    capturedOrderBy = args;
                    return Promise.resolve([]);
                  })
                })
              })
            })
          })
        } as any);

      const res = await app.request('/orgs/organizations');

      expect(res.status).toBe(200);
      expect(capturedOrderBy).toEqual([organizations.createdAt, organizations.id]);
    });

    // A partner with >50 orgs can't reach org #51+ via page/limit alone (#2280
    // review finding) — the panel needs server-side search to narrow within its
    // own tenant scope, not a client-side filter over one fetched page.
    it('narrows results by search within the caller scope, without loosening tenant scoping', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1', 'org-2'] });
      const whereSpy = vi.fn().mockResolvedValue([{ count: 1 }]);
      const orderBySpy = vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Contoso Ltd' }]);
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({ where: whereSpy })
        } as any)
        .mockReturnValueOnce(mockPartnerOrderSettings())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({ orderBy: orderBySpy })
              })
            })
          })
        } as any)
        .mockReturnValueOnce(mockOrgDeviceCounts([]));

      const res = await app.request('/orgs/organizations?search=contoso');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.pagination.total).toBe(1);

      // The WHERE condition passed to both the count and data queries must still
      // include the tenant scoping (inArray over accessibleOrgIds) alongside the
      // search filter — search must never be able to widen scope.
      const countWhereArg = whereSpy.mock.calls[0]?.[0];
      expect(countWhereArg).toBeDefined();
      expect(JSON.stringify(countWhereArg)).toContain('org-1');
      expect(JSON.stringify(countWhereArg)).toContain('org-2');

      // The search term itself must also be ANDed into the WHERE — the
      // assertions above only prove scope survives, not that the ilike
      // condition was actually applied.
      expect(JSON.stringify(countWhereArg)).toContain('contoso');
    });

    it('returns 200 without error when a search param is supplied for an org-scope caller (moot but must not error)', async () => {
      setAuthContext({ scope: 'organization', orgId: 'org-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([
                    { id: 'org-123', name: 'Acme Corp', slug: 'acme', status: 'active' }
                  ])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/orgs/organizations?search=anything');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });

    // #1245 residual: org-scope users (Org Admin/Technician/Viewer) lack the
    // organizations:read permission, but the tickets UI needs this route on
    // cold load just to render their own org's name. The route skips the
    // permission check for organization scope ONLY, and returns a projected
    // name-level row instead of the full org row.
    it('allows an org-scope user without organizations:read to read their own org', async () => {
      permissionMockState.granted = false;
      setAuthContext({ scope: 'organization', orgId: 'org-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([
                    { id: 'org-123', name: 'Acme Corp', slug: 'acme', status: 'active' }
                  ])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/orgs/organizations');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe('org-123');
      expect(body.pagination.total).toBe(1);
    });

    it('projects the org-scope row to id/name/slug/status only (no privileged fields)', async () => {
      permissionMockState.granted = false;
      setAuthContext({ scope: 'organization', orgId: 'org-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([
                    { id: 'org-123', name: 'Acme Corp', slug: 'acme', status: 'active' }
                  ])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/orgs/organizations');
      expect(res.status).toBe(200);

      // The data query (second db.select call, after the count) must pass an
      // explicit projection of exactly the safe fields — an unprojected
      // select() would return full rows incl. ssoConfig/billingContact.
      const dataSelectArg = vi.mocked(db.select).mock.calls[1]?.[0];
      expect(dataSelectArg).toBeDefined();
      expect(Object.keys(dataSelectArg as Record<string, unknown>).sort())
        .toEqual(['id', 'name', 'slug', 'status']);

      const row = (await res.json()).data[0];
      expect(row).not.toHaveProperty('ssoConfig');
      expect(row).not.toHaveProperty('billingContact');
      expect(row).not.toHaveProperty('settings');
      expect(row).not.toHaveProperty('maxDevices');
    });

    // #9528 — a partner-scope user restricted to selected orgs, whose role
    // (e.g. a "Remote Control" custom role) lacks organizations:read, still
    // needs the NAMES of the orgs they can already reach: the top-nav org
    // switcher and the /devices org filter are fed by this route. Without
    // organizations:read the partner caller gets the same name-level projection
    // the org-scope branch serves, limited to auth.accessibleOrgIds — never a
    // full row, never an org outside their access, never the archived block.
    describe('partner scope without organizations:read (#9528)', () => {
      const pageQuery = (rows: Array<Record<string, unknown>>) =>
        ({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue(rows)
                })
              })
            })
          })
        }) as any;

      it('lists exactly the caller\'s accessible orgs as a name-level projection', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess: 'selected',
          accessibleOrgIds: ['org-a', 'org-b'],
          principal: { kind: 'user_session' },
        });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 2 }])
            })
          } as any)
          .mockReturnValueOnce(mockPartnerOrderSettings())
          .mockReturnValueOnce(pageQuery([
            { id: 'org-a', name: 'Alpha', slug: 'alpha', status: 'active' },
            { id: 'org-b', name: 'Beta', slug: 'beta', status: 'trial' },
          ]));

        const res = await app.request('/orgs/organizations?page=1&limit=100&partnerId=11111111-1111-4111-8111-111111111111');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((o: { id: string }) => o.id)).toEqual(['org-a', 'org-b']);
        expect(body.pagination.total).toBe(2);

        // The population predicate is the caller's accessible set, nothing wider.
        expect(vi.mocked(inArray)).toHaveBeenCalledWith(organizations.id, ['org-a', 'org-b']);

        // The page query projects to the safe fields — the same four the
        // org-scope branch serves — so no settings/ssoConfig/billing blob can
        // reach a role that never held organizations:read.
        const pageSelectArg = vi.mocked(db.select).mock.calls[2]?.[0];
        expect(pageSelectArg).toBeDefined();
        expect(Object.keys(pageSelectArg as Record<string, unknown>).sort())
          .toEqual(['id', 'name', 'slug', 'status']);

        // No per-org device count query rides along on the name-level list.
        expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3);
        for (const row of body.data) {
          expect(Object.keys(row).sort()).toEqual(['id', 'name', 'slug', 'status']);
        }
      });

      // The real requirePermission THROWS a 403 HTTPException rather than
      // returning a Response; the gate's probe must catch exactly that and
      // fall back to the name-level list.
      it('serves the name-level list when the strict gate throws a 403', async () => {
        permissionMockState.throwStatus = 403;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess: 'selected',
          accessibleOrgIds: ['org-a'],
          principal: { kind: 'user_session' },
        });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 1 }])
            })
          } as any)
          .mockReturnValueOnce(mockPartnerOrderSettings())
          .mockReturnValueOnce(pageQuery([{ id: 'org-a', name: 'Alpha', slug: 'alpha', status: 'active' }]));

        const res = await app.request('/orgs/organizations');

        expect(res.status).toBe(200);
        expect((await res.json()).data.map((o: { id: string }) => o.id)).toEqual(['org-a']);
        expect(vi.mocked(inArray)).toHaveBeenCalledWith(organizations.id, ['org-a']);
        expect(Object.keys(vi.mocked(db.select).mock.calls[2]?.[0] as Record<string, unknown>).sort())
          .toEqual(['id', 'name', 'slug', 'status']);
      });

      it.each([401, 500] as const)('propagates a non-403 failure (%i) from the strict gate instead of degrading to the name list', async (status) => {
        permissionMockState.throwStatus = status;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess: 'selected',
          accessibleOrgIds: ['org-a'],
          principal: { kind: 'user_session' },
        });

        const res = await app.request('/orgs/organizations');

        expect(res.status).toBe(status);
        expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      });

      it('still 403s an automation principal when the strict gate throws', async () => {
        permissionMockState.throwStatus = 403;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          accessibleOrgIds: ['org-a'],
          principal: { kind: 'flow' },
        });

        const res = await app.request('/orgs/organizations');

        expect(res.status).toBe(403);
        expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      });

      it('returns no orgs for a partner user with no org access', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess: 'none',
          accessibleOrgIds: [],
          principal: { kind: 'user_session' },
        });

        const res = await app.request('/orgs/organizations');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([]);
        expect(body.pagination.total).toBe(0);
        // Fails closed before any org read.
        expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      });

      it('never serves the archived block without organizations:read', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess: 'selected',
          accessibleOrgIds: ['org-a'],
          principal: { kind: 'user_session' },
        });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 1 }])
            })
          } as any)
          .mockReturnValueOnce(mockPartnerOrderSettings())
          .mockReturnValueOnce(pageQuery([{ id: 'org-a', name: 'Alpha', slug: 'alpha', status: 'active' }]));

        const res = await app.request('/orgs/organizations?includeArchived=true');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((o: { id: string }) => o.id)).toEqual(['org-a']);
        expect(body).not.toHaveProperty('archivedTruncated');
        expect(listArchivedOrgs).not.toHaveBeenCalled();
      });

      it('still 403s an automation principal without organizations:read', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          accessibleOrgIds: ['org-a'],
          principal: { kind: 'ai_agent' },
        });

        const res = await app.request('/orgs/organizations');

        expect(res.status).toBe(403);
        expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      });

      it('keeps full rows (with device counts) for a partner user who holds organizations:read', async () => {
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          partnerOrgAccess: 'selected',
          accessibleOrgIds: ['org-a'],
          principal: { kind: 'user_session' },
        });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 1 }])
            })
          } as any)
          .mockReturnValueOnce(mockPartnerOrderSettings())
          .mockReturnValueOnce(pageQuery([{ id: 'org-a', name: 'Alpha', maxDevices: 50 }]))
          .mockReturnValueOnce(mockOrgDeviceCounts([{ orgId: 'org-a', count: 3 }]));

        const res = await app.request('/orgs/organizations');

        expect(res.status).toBe(200);
        // Full-row path: unprojected select(), device count attached.
        expect(vi.mocked(db.select).mock.calls[2]?.[0]).toBeUndefined();
        const row = (await res.json()).data[0];
        expect(row.maxDevices).toBe(50);
        expect(row.deviceCount).toBe(3);
      });
    });

    // #16016 — the status filter asks for statuses beyond the board's default
    // visible set (active/trial). Those rows are outside the request's own RLS
    // context, so the filter is served by its own system-context read
    // (services/statusFilteredOrgReads.ts), bounded by resolvePartnerOrgReach —
    // never by folding recomputed ids into the paginated query the request
    // context would filter again. The real-RLS proof is
    // orgsStatusFilter.integration.test.ts.
    const suspendedOrgRow = { id: 'org-sus', name: 'Suspended Co', status: 'suspended' };
    const mockStatusRead = (rows: Array<Record<string, unknown>>, deviceCounts: Array<{ orgId: string; count: number }> = []) => {
      vi.mocked(db.select)
        // 1. the count (system-context status read)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: rows.length }]) }) } as any);
      // The service returns before the settings/page/device reads when the
      // count is zero — queueing them anyway would leak unconsumed
      // mockReturnValueOnce values into the next test (clearAllMocks does not
      // flush the once-queue).
      if (rows.length === 0) return;
      vi.mocked(db.select)
        // 2. the preferred-order settings read
        .mockReturnValueOnce(mockPartnerOrderSettings() as any)
        // 3. the page query
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue(rows)
                })
              })
            })
          })
        } as any)
        // 4. the device counts
        .mockReturnValueOnce(mockOrgDeviceCounts(deviceCounts) as any);
    };

    it('serves a status filter from the system-context read, not the request RLS query (#16016)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', partnerOrgAccess: 'all', accessibleOrgIds: [] });
      mockStatusRead([suspendedOrgRow], [{ orgId: 'org-sus', count: 2 }]);

      const res = await app.request('/orgs/organizations?status=suspended&page=1&limit=5');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination.total).toBe(1);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe('org-sus');
      expect(body.data[0].deviceCount).toBe(2);
    });

    it('bounds the status read by the member selection for selected access (#16016)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', partnerOrgAccess: 'selected', accessibleOrgIds: [] });
      selectedOrgIds.current = ['org-sus'];
      mockStatusRead([suspendedOrgRow]);

      const res = await app.request('/orgs/organizations?status=suspended');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].id).toBe('org-sus');
    });

    it('fails closed for none access: empty list, no read at all (#16016)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', partnerOrgAccess: 'none', accessibleOrgIds: [] });

      const res = await app.request('/orgs/organizations?status=suspended');

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ data: [], pagination: { total: 0 } });
      expect(db.select).not.toHaveBeenCalled();
    });

    it('fails closed for an unresolved membership: an empty selection is an impossible predicate (#16016)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', partnerOrgAccess: 'selected', accessibleOrgIds: [] });
      selectedOrgIds.current = [];
      mockStatusRead([]);

      const res = await app.request('/orgs/organizations?status=suspended');

      expect(res.status).toBe(200);
      expect((await res.json()).data).toHaveLength(0);
    });

    it('ignores the status filter for callers without organizations:read (#16016)', async () => {
      // The name-level gate denies the strict read; the handler falls back to
      // the name-level projection of the accessible set and the status
      // parameter never reaches the status read.
      permissionMockState.granted = false;
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', partnerOrgAccess: 'all', accessibleOrgIds: ['org-1'] });
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 1 }]) }) } as any)
        .mockReturnValueOnce(mockPartnerOrderSettings() as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Alpha' }])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/orgs/organizations?status=suspended');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      // Three reads (count + settings + name-level page), not the status
      // read's four (which would add the device counts).
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    // The partner happy-path (permission granted → 200) is already covered by
    // the 'should return organizations with pagination' test above, which runs
    // with permissionMockState.granted = true (the beforeEach default) and
    // scope: 'partner'. Adding a duplicate would be noise.

    it('returns empty data when org-scope token has null orgId (null-guard path)', async () => {
      // Exercises the `if (!auth.orgId)` guard at ~line 715 of orgs.ts.
      // The org-scope branch short-circuits before any DB call and must return
      // 200 with an empty data array, not a 4xx or 5xx.
      permissionMockState.granted = false;
      setAuthContext({ scope: 'organization', orgId: null });

      const res = await app.request('/orgs/organizations');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
    });
  });

  describe('POST /orgs/organizations', () => {
    // db.select is called twice on this path: the partner currency lookup, then
    // the #3967 slug-clash probe. Both are `.from().where().limit()`, so each
    // test queues them in order rather than relying on a single blanket mock
    // (or, as these two used to, on a mock leaking in from an earlier test).
    const selectRows = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(rows)
        })
      })
    }) as any;

    const queueCreateSelects = (clashRows: unknown[] = [], maxOrganizations: number | null = null) => {
      const mocked = vi.mocked(db.select).mockReturnValueOnce(
        selectRows([{ currencyCode: 'USD', maxOrganizations }]),
      );
      if (maxOrganizations !== null) {
        // countPartnerOrganizations' pre-check select: `.from().where()`
        // resolves directly, no `.limit()` — a different chain shape than
        // `selectRows` above.
        mocked.mockReturnValueOnce(selectCount(0) as any);
      }
      mocked.mockReturnValueOnce(selectRows(clashRows));
      if (maxOrganizations !== null) {
        // Race-safety post-insert recount, run inside insertOrganization's
        // own system-scoped transaction — still under the cap after the one
        // row this call just inserted.
        mocked.mockReturnValueOnce(selectCount(1) as any);
      }
    };

    // countPartnerOrganizations' shape: `.select({value}).from().where()`
    // resolves directly (COUNT query, no `.limit()`).
    const selectCount = (value: number) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ value }]),
      }),
    });

    // Finding: this route had no per-partner org quota at all (unlike
    // POST /partner-api/organizations, which already enforces
    // partners.maxOrganizations) — an org-access-all partner/caller could
    // create orgs without limit, and each one adds to the shared per-process
    // event-WS Redis fan-out this same wave bounds separately.
    describe('per-partner organization quota (partners.maxOrganizations)', () => {
      it('returns 409 and does not insert when the partner is already at its cap', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        vi.mocked(db.select)
          .mockReturnValueOnce(selectRows([{ currencyCode: 'USD', maxOrganizations: 2 }]))
          .mockReturnValueOnce(selectCount(2) as any); // already at the cap

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Org', slug: 'org-over-cap' })
        });

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.error).toMatch(/quota/i);
        expect(db.insert).not.toHaveBeenCalled();
      });

      it('allows create when the partner is under its cap', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        queueCreateSelects([], 5); // cap of 5, countPartnerOrganizations mocked to 0
        vi.mocked(db.insert).mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-under-cap', name: 'Org' }])
          })
        } as any);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Org', slug: 'org-under-cap' })
        });

        expect(res.status).toBe(201);
        expect(db.insert).toHaveBeenCalledTimes(1);
      });

      it('does not enforce a quota when maxOrganizations is null (unlimited, the default)', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        queueCreateSelects(); // maxOrganizations defaults to null in the helper
        vi.mocked(db.insert).mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-unlimited', name: 'Org' }])
          })
        } as any);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Org', slug: 'org-unlimited' })
        });

        expect(res.status).toBe(201);
      });
    });

    // settings.flows has one home: PUT /flows/limits (W05 #5220); creating an
    // org (orgs:write) cannot seed it.
    it('drops an incoming settings.flows on create', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      queueCreateSelects();
      const values = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Org' }]) });
      vi.mocked(db.insert).mockReturnValue({ values } as any);
      const res = await app.request('/orgs/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Org', slug: 'org-flows', settings: { flows: { monthlyRunsPerFlow: 1 }, timezone: 'UTC' } }),
      });
      expect(res.status).toBe(201);
      const inserted = values.mock.calls.map((c) => c[0]).find((v) => v && typeof v === 'object' && 'settings' in v);
      expect(inserted?.settings).toBeDefined();
      expect(inserted.settings).not.toHaveProperty('flows');
    });

    it('should create an organization', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      queueCreateSelects();
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Org' }])
        })
      } as any);

      const res = await app.request('/orgs/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Org',
          slug: 'org',
          contractStart: '2024-01-01',
          contractEnd: '2024-12-31'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('org-1');
      expect(ensureDefaultProfile).toHaveBeenCalledWith('partner-123', 'USD', expect.anything());
    });

    it('should allow system scope create with explicit partnerId', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      queueCreateSelects();
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'org-1', partnerId: 'partner-999', name: 'Org' }])
        })
      } as any);

      const res = await app.request('/orgs/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partnerId: '99999999-9999-4999-8999-999999999999',
          name: 'Org',
          slug: 'org'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('org-1');
    });

    it('should require partnerId for system scope create', async () => {
      setAuthContext({ scope: 'system', partnerId: null });

      const res = await app.request('/orgs/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Org',
          slug: 'org-no-partner'
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('partnerId is required');
    });

    // #3967 — organizations.slug had no unique index and no app-layer guard, so
    // two orgs under one partner could both be created with the same slug and
    // both return 201.
    describe('slug uniqueness (#3967)', () => {
      it('returns 409 instead of creating a second org with the same slug', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        queueCreateSelects([{ id: 'org-existing', deletedAt: null }]);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'QA Sweep Org Dup', slug: 'qa-sweep-org' })
        });

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('That organization slug is already in use');
        expect(db.insert).not.toHaveBeenCalled();
      });

      it('says so when the slug is held by a soft-deleted org the caller cannot see', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        queueCreateSelects([{ id: 'org-gone', deletedAt: new Date('2026-01-01') }]);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Acme Again', slug: 'acme' })
        });

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('That organization slug is still reserved by a deleted organization');
      });

      it('scopes the clash probe to the partner and compares case-insensitively', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        const clashWhere: unknown[] = [];
        vi.mocked(db.select)
          .mockReturnValueOnce(selectRows([{ currencyCode: 'USD' }]))
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn((condition: unknown) => {
                clashWhere.push(condition);
                return { limit: vi.fn().mockResolvedValue([]) };
              })
            })
          } as any);
        vi.mocked(db.insert).mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Org' }])
          })
        } as any);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Org', slug: 'Mixed-Case-Slug' })
        });

        expect(res.status).toBe(201);
        expect(clashWhere).toHaveLength(1);
        // Compile the real predicate: a shape assertion on the mock would pass
        // just as happily against a global, case-sensitive query.
        const compiled = new PgDialect().sqlToQuery(clashWhere[0] as any);
        // Case-insensitive on BOTH sides, matching (partner_id, lower(slug)).
        expect(compiled.sql).toMatch(/lower\(\$\d+\) = lower\(\$\d+\)/);
        expect(compiled.params).toContainEqual({ __column: 'organizations.slug' });
        expect(compiled.params).toContain('Mixed-Case-Slug');
        // Partner-scoped, not global.
        expect(compiled.params).toContainEqual({ __column: 'organizations.partnerId' });
        expect(compiled.params).toContain('partner-123');
        // Lifetime scope: a soft-deleted holder still owns its slug, so the
        // probe must NOT filter deleted_at (see the migration's rationale).
        expect(compiled.params).not.toContainEqual({ __column: 'organizations.deletedAt' });
      });

      it('maps the unique-index violation to 409 when two creates race past the probe', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        queueCreateSelects();
        vi.mocked(db.insert).mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockRejectedValue(
              Object.assign(new Error('duplicate key value violates unique constraint'), {
                cause: { code: '23505', constraint_name: 'organizations_partner_slug_uniq' }
              })
            )
          })
        } as any);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Org', slug: 'org' })
        });

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('That organization slug is already in use');
      });

      it('rethrows a unique violation that is not the slug index', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        queueCreateSelects();
        vi.mocked(db.insert).mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockRejectedValue(
              Object.assign(new Error('duplicate key'), {
                cause: { code: '23505', constraint_name: 'organizations_partner_quick_support_uniq' }
              })
            )
          })
        } as any);

        const res = await app.request('/orgs/organizations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Org', slug: 'org' })
        });

        expect(res.status).toBe(500);
      });
    });
  });

  describe('GET /orgs/organizations/:id', () => {
    it('should return an organization', async () => {
      // UUID-shaped: the handler rejects a malformed `:id` with a 404 before
      // any lookup, because it would otherwise reach a uuid column as 22P02.
      const orgId = '11111111-1111-1111-1111-111111111111';
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: [orgId]
      });
      // Two DISTINCT selects now: the org lookup, then the partner default tax
      // rate. Staged with mockReturnValueOnce rather than one shared
      // mockReturnValue so the test cannot pass by a single mock silently
      // answering a second, different query.
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: orgId, name: 'Org', partnerId: 'partner-123' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ defaultTaxRate: null }])
            })
          })
        } as any);

      const res = await app.request(`/orgs/organizations/${orgId}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(orgId);
      expect(body.partnerDefaultTaxRate).toBeNull();
    });

    it('includes the partner default tax rate', async () => {
      const orgId = '33333333-3333-3333-3333-333333333333';
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: [orgId]
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: orgId, name: 'Org', partnerId: 'partner-123' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ defaultTaxRate: '0.07250' }])
            })
          })
        } as any);

      const res = await app.request(`/orgs/organizations/${orgId}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.partnerDefaultTaxRate).toBe('0.07250');
    });

    // Settings consolidation W06 (#6229): the org Billing tab's payment-terms
    // InheritedField shows the partner default when the org override is blank.
    it('includes the partner default payment terms alongside the org override', async () => {
      const orgId = '33333333-3333-3333-3333-333333333333';
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: [orgId]
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: orgId, name: 'Org', partnerId: 'partner-123', invoiceTermsDays: null }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ defaultTaxRate: null, invoiceTermsDays: 45 }])
            })
          })
        } as any);

      const res = await app.request(`/orgs/organizations/${orgId}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.invoiceTermsDays).toBeNull();
      expect(body.partnerDefaultInvoiceTermsDays).toBe(45);
    });

    // #7510: org currency is NOT inherited (organizations.currency_code is
    // NOT NULL, stamped at creation), so the org Billing tab names the partner
    // default only to say it applies to organizations created later.
    it('includes the partner default currency alongside the org currency', async () => {
      const orgId = '33333333-3333-3333-3333-333333333333';
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: [orgId]
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: orgId, name: 'Org', partnerId: 'partner-123', currencyCode: 'CAD' }])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ defaultTaxRate: null, invoiceTermsDays: 30, currencyCode: 'EUR' }])
            })
          })
        } as any);

      const res = await app.request(`/orgs/organizations/${orgId}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.currencyCode).toBe('CAD');
      expect(body.partnerDefaultCurrencyCode).toBe('EUR');
    });

    it('should return 404 when organization not found', async () => {
      // In the caller's accessible set AND uuid-shaped, so this reaches the
      // real lookup and 404s on an empty result — not on the scope check or
      // the malformed-id guard, either of which would make it vacuous.
      const orgId = '22222222-2222-2222-2222-222222222222';
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: [orgId]
      });
      const limit = vi.fn().mockResolvedValue([]);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit })
        })
      } as any);

      const res = await app.request(`/orgs/organizations/${orgId}`);

      expect(res.status).toBe(404);
      expect(limit).toHaveBeenCalled();
    });

    it('should block partner access when org is outside selected scope', async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: ['org-1'],
        canAccessOrg: (orgId) => orgId === 'org-1'
      });

      // UUID-shaped on purpose: a malformed id short-circuits to 404 before
      // any of this, which would make the case vacuous.
      const res = await app.request('/orgs/organizations/99999999-9999-9999-9999-999999999999');

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Organization not found', code: 'NOT_FOUND' });
      // The org row is never queried in the caller's own context. Since Wave 4
      // the handler does probe for an ARCHIVED org first — that probe is
      // hard-pinned to the caller's own partner and returns null here, so the
      // 404 stands.
      expect(db.select).not.toHaveBeenCalled();
      expect(loadArchivedOrg).toHaveBeenCalledWith({
        orgId: '99999999-9999-9999-9999-999999999999',
        scope: { kind: 'partner', partnerId: 'partner-123' }
      });
    });

    it("scopes the archived detail probe to a 'selected' member's selection", async () => {
      selectedOrgIds.current = ['77777777-7777-7777-7777-777777777777'];
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        partnerOrgAccess: 'selected',
        accessibleOrgIds: ['org-1'],
        canAccessOrg: (orgId) => orgId === 'org-1'
      });

      await app.request('/orgs/organizations/77777777-7777-7777-7777-777777777777');

      expect(loadArchivedOrg).toHaveBeenCalledWith({
        orgId: '77777777-7777-7777-7777-777777777777',
        scope: {
          kind: 'partnerSelection',
          partnerId: 'partner-123',
          orgIds: ['77777777-7777-7777-7777-777777777777']
        }
      });
    });

    it("does not probe the archived door at all for an org_access='none' member", async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        partnerOrgAccess: 'none',
        accessibleOrgIds: [],
        canAccessOrg: () => false
      });

      const res = await app.request('/orgs/organizations/77777777-7777-7777-7777-777777777777');

      expect(res.status).toBe(404);
      expect(loadArchivedOrg).not.toHaveBeenCalled();
    });

    it('serves an archived org of the caller partner through the read-only archived context', async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: ['org-1'],
        canAccessOrg: (orgId) => orgId === 'org-1'
      });
      vi.mocked(loadArchivedOrg).mockResolvedValueOnce({
        id: '77777777-7777-7777-7777-777777777777',
        name: 'Archived Co',
        status: 'archived',
        archived: true
      } as any);

      const res = await app.request('/orgs/organizations/77777777-7777-7777-7777-777777777777');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe('77777777-7777-7777-7777-777777777777');
      expect(body.archived).toBe(true);
      // Served ONLY through the archived door — never through the request's own
      // read-write context.
      expect(db.select).not.toHaveBeenCalled();
    });

    // #4166 — system scope reaches the row through the NORMAL read (it
    // short-circuits every RLS predicate), so the flag has to be applied there
    // too or the same org would come back read-only-flagged for a partner and
    // unflagged for a platform admin.
    it('flags an archive-drain org for system scope the same way it flags an archived one', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '77777777-7777-7777-7777-777777777777',
              name: 'Draining Co',
              status: 'offboarding',
              offboardingTarget: 'archive'
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/77777777-7777-7777-7777-777777777777');

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'offboarding', archived: true });
    });

    // A CHURN drain ends at `churned`, which is deliberately invisible — it is
    // not part of the archive lifecycle and must not be flagged read-only.
    it('does NOT flag a churn drain as archive-lifecycle', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '77777777-7777-7777-7777-777777777777',
              name: 'Churning Co',
              status: 'offboarding',
              offboardingTarget: 'churn'
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/77777777-7777-7777-7777-777777777777');

      expect(res.status).toBe(200);
      expect((await res.json()).archived).toBeUndefined();
    });

    // `:id` is a raw path segment and every lookup feeds it to a uuid column,
    // where a non-UUID raises Postgres 22P02 — an uncaught 500 plus a Sentry
    // event that any caller can pump with `/organizations/undefined`.
    it('404s a malformed id without touching the database', async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: ['33333333-3333-3333-3333-333333333333']
      });

      const res = await app.request('/orgs/organizations/not-a-uuid');

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Organization not found', code: 'NOT_FOUND' });
      expect(loadArchivedOrg).not.toHaveBeenCalled();
      expect(db.select).not.toHaveBeenCalled();
    });

    it('404s a system-scope caller on a malformed id too (no 22P02 500)', async () => {
      setAuthContext({ scope: 'system' });

      const res = await app.request('/orgs/organizations/undefined');

      expect(res.status).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
    });

    // A partner token with no partnerId has no tenant to scope the archived
    // probe to, so it must read nothing at all — never every partner's.
    it('does not probe for an archived org when the partner token carries no partner id', async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: null,
        accessibleOrgIds: [],
        canAccessOrg: () => false
      });

      const res = await app.request('/orgs/organizations/44444444-4444-4444-4444-444444444444');

      expect(res.status).toBe(404);
      expect(loadArchivedOrg).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /orgs/organizations/:id', () => {
    it('should reject empty updates', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    it('should update an organization', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Updated' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe('Updated');
      // #8053 — the org's agents re-read its update policy / topology flags.
      expect(invalidateAgentOrgSettingsCaches).toHaveBeenCalledWith('org-1');
    });

    // ── lifecycle-internal settings keys (review r3) ───────────────────────
    // `settings` is a client-writable z.any() blob and this handler replaces
    // the column WHOLESALE, so without the strip a caller could seed the
    // purge-retry counter (neutering the ceiling) or the prior-status keys
    // (choosing what a later restore/unfence reactivates the tenant AS). The
    // strip helper's own matrix is services/orgSettingsInternalKeys.test.ts;
    // this pins that the write path actually applies it.
    describe('lifecycle-internal settings keys', () => {
      const patchSettings = async (settings: Record<string, unknown>) => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        // assertNotLocked('defaults', ...) resolves with no locks; the handler's
        // stored-settings read (`.limit`) finds nothing stored.
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(() => Object.assign(
              Promise.resolve([{ partnerId: 'partner-123', settings: {} }]),
              { limit: vi.fn().mockResolvedValue([]) },
            ))
          })
        } as any);
        const captured: Record<string, unknown>[] = [];
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn((values: Record<string, unknown>) => {
            captured.push(values);
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }])
              })
            };
          })
        } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings })
        });
        return { res, written: captured[0]?.settings as Record<string, unknown> | undefined };
      };

      // `vi.clearAllMocks()` (global beforeEach) clears CALLS but not
      // implementations, so the persistent db.select stub above would leak a
      // `.limit`-less chain into every later test. Reinstate the factory
      // default explicitly.
      afterEach(() => {
        vi.mocked(db.select).mockImplementation((() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              orderBy: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })),
              limit: vi.fn(() => Promise.resolve([]))
            }))
          }))
        })) as any);
      });

      it('strips every engine-owned key from a client PATCH, keeping the rest', async () => {
        const { res, written } = await patchSettings({
          purgingRecoveryAttempts: -9999,
          archivePriorStatus: 'active',
          mergePriorStatus: 'active',
          archivePurgeWarn14SentAt: '2026-01-01T00:00:00.000Z',
          archivePurgeWarn1SentAt: '2026-01-01T00:00:00.000Z',
          branding: { primaryColor: '#123456' }
        });

        expect(res.status).toBe(200);
        expect(written).toEqual({ branding: { primaryColor: '#123456' } });
      });

      it('leaves an ordinary settings payload untouched', async () => {
        const { res, written } = await patchSettings({ branding: { primaryColor: '#abc' } });

        expect(res.status).toBe(200);
        expect(written).toEqual({ branding: { primaryColor: '#abc' } });
      });
    });

    // Same origin-binding contract as credentialOriginBinding.ts:
    // the settings editor round-trips the stored `eventLogs.elasticsearchApiKey`
    // ciphertext unchanged on a save that only edits `elasticsearchUrl`, so a
    // wholesale-blob write must not carry that stored ciphertext forward to a
    // new destination origin without the credential being re-entered.
    describe('eventLogs.elasticsearchUrl origin binding (log forwarding)', () => {
      const priorKey = process.env.APP_ENCRYPTION_KEY;
      const priorKeyId = process.env.APP_ENCRYPTION_KEY_ID;

      beforeEach(() => {
        process.env.APP_ENCRYPTION_KEY = 'orgs-route-test-key-material';
        process.env.APP_ENCRYPTION_KEY_ID = 'orgs-route-test';
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      });

      afterEach(() => {
        if (priorKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
        else process.env.APP_ENCRYPTION_KEY = priorKey;
        if (priorKeyId === undefined) delete process.env.APP_ENCRYPTION_KEY_ID;
        else process.env.APP_ENCRYPTION_KEY_ID = priorKeyId;
        // Reinstate the factory default so later tests in this file don't
        // inherit this block's 3-call select sequencing.
        vi.mocked(db.select).mockImplementation((() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              orderBy: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })),
              limit: vi.fn(() => Promise.resolve([]))
            }))
          }))
        })) as any);
      });

      function noLockSelect(rows: Record<string, unknown>[]) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) };
      }

      function currentOrgSettingsSelect(rows: Record<string, unknown>[]) {
        return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }) };
      }

      function queueSelects(storedEventLogs: Record<string, unknown> | undefined) {
        vi.mocked(db.select)
          .mockReturnValueOnce(noLockSelect([{ partnerId: 'partner-123' }]) as any) // assertNotLocked: org.partnerId
          .mockReturnValueOnce(noLockSelect([{ settings: {} }]) as any) // assertNotLocked: partner settings (no locks)
          .mockReturnValueOnce(currentOrgSettingsSelect([{ settings: { eventLogs: storedEventLogs } }]) as any); // current org settings
      }

      // settings.flows has one home: PUT /flows/limits (W05 #5220). The
      // wholesale org settings write keeps the stored block and ignores an
      // incoming one (orgs:write is not automations:write).
      it('keeps the stored settings.flows and ignores an incoming one', async () => {
        vi.mocked(db.select)
          .mockReturnValueOnce(noLockSelect([{ partnerId: 'partner-123' }]) as any)
          .mockReturnValueOnce(noLockSelect([{ settings: {} }]) as any)
          .mockReturnValueOnce(currentOrgSettingsSelect([{ settings: { flows: { monthlyRunsPerFlow: 50 } } }]) as any);
        const set = vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }]) }),
        });
        vi.mocked(db.update).mockReturnValue({ set } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { flows: { monthlyRunsPerFlow: 9_999 }, eventLogs: { enabled: false } } }),
        });

        expect(res.status).toBe(200);
        const written = set.mock.calls[0]![0].settings as Record<string, unknown>;
        expect(written.flows).toEqual({ monthlyRunsPerFlow: 50 });
      });

      it('refuses a URL change that would carry the stored API key ciphertext to a new origin', async () => {
        queueSelects({
          enabled: true,
          elasticsearchUrl: 'https://es.trusted-vendor.example',
          elasticsearchApiKey: 'enc:v1:stored-ciphertext-blob',
        });

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            settings: {
              eventLogs: {
                enabled: true,
                elasticsearchUrl: 'https://es.other-origin.example',
                elasticsearchApiKey: 'enc:v1:stored-ciphertext-blob',
              },
            },
          }),
        });

        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('allows a URL change when a fresh plaintext API key is supplied in the same request', async () => {
        queueSelects({
          enabled: true,
          elasticsearchUrl: 'https://es.trusted-vendor.example',
          elasticsearchApiKey: 'enc:v1:stored-ciphertext-blob',
        });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            settings: {
              eventLogs: {
                enabled: true,
                elasticsearchUrl: 'https://es.new-vendor.example',
                elasticsearchApiKey: 'freshly-typed-key',
              },
            },
          }),
        });

        expect(res.status).toBe(200);
        expect(db.update).toHaveBeenCalled();
      });

      it('allows a URL change that keeps the same origin without re-entering the key', async () => {
        // Real ciphertext (not a fixture string): the write path re-encrypts
        // an already-sealed value it round-trips, so it must actually decrypt.
        const { encryptSecret } = await import('../services/secretCrypto');
        const realCiphertext = encryptSecret('stored-real-key')!;
        queueSelects({
          enabled: true,
          elasticsearchUrl: 'https://es.trusted-vendor.example/old-path',
          elasticsearchApiKey: realCiphertext,
        });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            settings: {
              eventLogs: {
                enabled: true,
                elasticsearchUrl: 'https://es.trusted-vendor.example',
                elasticsearchApiKey: realCiphertext,
              },
            },
          }),
        });

        expect(res.status).toBe(200);
        expect(db.update).toHaveBeenCalled();
      });
    });

    // ── transitions OUT of a frozen status (review fix I-6) ────────────────
    // The update schema already excludes archived/purging/merging as a TARGET,
    // but nothing guarded the SOURCE side: for system scope `conditions` is
    // just `id = ? AND deleted_at IS NULL`, and an archived org has
    // `deleted_at IS NULL`. So PATCH {status:'active'} un-archived the org
    // through the WRONG door — `restoreOrganizationTenantAccess` lifts only
    // `tenant_suspended`, never Wave 4's `org_archived` tag, leaving a live,
    // billable org whose entire fleet 401s forever with stale purge_at.
    describe('lifecycle-frozen source statuses', () => {
      const queueCurrentStatus = (status: string) => {
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ status }])
            })
          })
        } as any);
      };

      const patchStatus = (status = 'active') =>
        app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status })
        });

      it.each(['archived', 'purging', 'merging'])(
        '409s a status write on a %s org, for platform-admin system scope too',
        async (current) => {
          setAuthContext({
            scope: 'system', partnerId: null,
            user: { id: 'admin-1', email: 'a@b.test', name: 'Admin', isPlatformAdmin: true }
          });
          queueCurrentStatus(current);

          const res = await patchStatus();

          expect(res.status).toBe(409);
          const body = await res.json();
          expect(body.code).toBe('ORG_LIFECYCLE_FROZEN');
          expect(body.currentStatus).toBe(current);
          expect(db.update).not.toHaveBeenCalled();
        }
      );

      it('points an archived org at the restore endpoint', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueCurrentStatus('archived');

        const res = await patchStatus();

        expect((await res.json()).error).toContain('/restore');
      });

      it('points a merging org at the merge endpoints', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueCurrentStatus('merging');

        const res = await patchStatus();

        expect((await res.json()).error).toContain('merge');
      });

      it('does not block a status write on a normal org', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueCurrentStatus('suspended');
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Acme' }])
            })
          })
        } as any);

        const res = await patchStatus();

        expect(res.status).toBe(200);
      });

      // Review r3: the pre-read guard is a SEPARATE statement, so it is only
      // advisory — an archive request, the purge CAS or a merge fence can land
      // between the read and the UPDATE, whose base WHERE checks nothing but
      // id + deleted_at. The frozen set is re-asserted IN the mutation.
      it('re-asserts the frozen set inside the UPDATE WHERE (compiled SQL)', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueCurrentStatus('active');
        let capturedWhere: unknown;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn((cond: unknown) => {
              capturedWhere = cond;
              return { returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Acme' }]) };
            })
          })
        } as any);

        await patchStatus('suspended');

        // `../db/schema` is mocked with sentinel columns here, so compiled
        // columns render as bound params — the params ARE the signal: the
        // status column sentinel, constrained by NOT IN the frozen three.
        const { sql: compiled, params } = new PgDialect().sqlToQuery(capturedWhere as SQL);
        expect(compiled).toContain('not in');
        expect(params).toEqual(
          expect.arrayContaining([
            { __column: 'organizations.status' },
            'archived',
            'purging',
            'merging',
          ]),
        );
      });

      it('409s when the org froze BETWEEN the guard read and the UPDATE (0-row race)', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueCurrentStatus('active');   // guard read: not frozen, proceed
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([]) // the WHERE excluded it
            })
          })
        } as any);
        queueCurrentStatus('archived'); // re-read: it got archived under us

        const res = await patchStatus();

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.code).toBe('ORG_LIFECYCLE_FROZEN');
        expect(body.currentStatus).toBe('archived');
      });

      it('still 404s a 0-row status update when the org is simply gone', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueCurrentStatus('active');
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) })
          })
        } as any);
        // Re-read finds nothing — not a frozen race, a missing org.

        const res = await patchStatus();

        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('Organization not found');
      });

      it('does not constrain the WHERE for a non-status update', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        let capturedWhere: unknown;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn((cond: unknown) => {
              capturedWhere = cond;
              return { returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Renamed' }]) };
            })
          })
        } as any);

        await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed' })
        });

        const { sql: compiled } = new PgDialect().sqlToQuery(capturedWhere as SQL);
        expect(compiled).not.toContain('not in');
      });

      it('does not read the status at all for a non-status update', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Renamed' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed' })
        });

        expect(res.status).toBe(200);
        expect(db.select).not.toHaveBeenCalled();
      });
    });

    // #3967 — renaming an org's slug onto a sibling's must 409, not silently
    // produce a second holder (pre-fix) or a raw 23505 500 (index only).
    describe('slug uniqueness (#3967)', () => {
      const patchSlug = (body: Record<string, unknown> = { slug: 'taken-slug' }) =>
        app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

      const queueUpdateSelects = (
        clashRows: unknown[] = [],
        onClashWhere?: (condition: unknown) => void
      ) => {
        vi.mocked(db.select)
          // 1) the target org's own partner, read under a system context
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-777' }])
              })
            })
          } as any)
          // 2) the clash probe
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn((condition: unknown) => {
                onClashWhere?.(condition);
                return { limit: vi.fn().mockResolvedValue(clashRows) };
              })
            })
          } as any);
      };

      it('returns 409 when a sibling org already holds the new slug', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueUpdateSelects([{ id: 'org-2', deletedAt: null }]);

        const res = await patchSlug();

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('That organization slug is already in use');
        expect(db.update).not.toHaveBeenCalled();
      });

      it('says so when the new slug is held by a soft-deleted org', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueUpdateSelects([{ id: 'org-gone', deletedAt: new Date('2026-01-01') }]);

        const res = await patchSlug();

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('That organization slug is still reserved by a deleted organization');
        expect(db.update).not.toHaveBeenCalled();
      });

      it("resolves the partner from the org itself, and excludes the org's own row", async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        let clashCondition: unknown;
        queueUpdateSelects([], (condition) => { clashCondition = condition; });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', slug: 'taken-slug' }])
            })
          })
        } as any);

        const res = await patchSlug();

        expect(res.status).toBe(200);
        const compiled = new PgDialect().sqlToQuery(clashCondition as any);
        // partner-777 comes from the org row, NOT from auth.partnerId — which is
        // null for this system-scope caller and would have scoped the probe to
        // the wrong tenant.
        expect(compiled.params).toContainEqual({ __column: 'organizations.partnerId' });
        expect(compiled.params).toContain('partner-777');
        expect(compiled.sql).toContain('<>');
        expect(compiled.params).toContainEqual({ __column: 'organizations.id' });
        expect(compiled.params).toContain('org-1');
      });

      it('404s when the org to rename does not exist', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(db.select).mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
          })
        } as any);

        const res = await patchSlug();

        expect(res.status).toBe(404);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('maps the unique-index violation to 409 when an update races past the probe', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        queueUpdateSelects();
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              // No constraint_name on the driver node — exercises
              // isPgUniqueViolation's documented message fallback, which only
              // applies to the node that actually carries the SQLSTATE.
              returning: vi.fn().mockRejectedValue(
                Object.assign(new Error('update failed'), {
                  cause: {
                    code: '23505',
                    message: 'duplicate key value violates unique constraint "organizations_partner_slug_uniq"'
                  }
                })
              )
            })
          })
        } as any);

        const res = await patchSlug();

        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('That organization slug is already in use');
      });

      it('leaves updates that do not touch the slug alone', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Renamed' }])
            })
          })
        } as any);

        const res = await patchSlug({ name: 'Renamed' });

        expect(res.status).toBe(200);
        expect(db.select).not.toHaveBeenCalled();
      });
    });

    it('revokes tenant access (including the agent fleet) when an org is suspended', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'suspended' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'suspended' })
      });

      expect(res.status).toBe(200);
      // The REST door writes the status, then cuts inside that write's
      // transaction (writeThenCut); the assistant tool uses the composed one.
      expect(revokeOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
      expect(revokeOrganizationTenantAccessAroundStatusChange).not.toHaveBeenCalled();
      expect(restoreOrganizationTenantAccess).not.toHaveBeenCalled();
    });

    it('scopes a suspension status write to the partner caller\'s own accessible orgs', async () => {
      // canAccessOrg says yes, but the caller's accessible set does not hold
      // the org: the drain abort then runs the status write in a fresh system
      // context, so its WHERE must carry the caller's scope itself.
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-2'], canAccessOrg: () => true });
      const whereArgs: unknown[] = [];
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn((cond: unknown) => {
            whereArgs.push(cond);
            return { returning: vi.fn().mockResolvedValue([]) };
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'suspended' })
      });

      expect(res.status).toBe(404);
      expect(whereArgs).toHaveLength(1);
      // Walk the predicate tree for its leaves.
      const leaves: unknown[] = [];
      const seen = new WeakSet<object>();
      const walk = (node: unknown) => {
        leaves.push(node);
        if (!node || typeof node !== 'object' || seen.has(node)) return;
        seen.add(node);
        for (const value of Object.values(node)) walk(value);
      };
      walk(whereArgs[0]);
      expect(leaves).toContainEqual({ __inArray: { column: organizations.id, values: ['org-2'] } });
      // eq(organizations.partnerId, 'partner-123'): the column, then its value.
      expect(leaves).toContain(organizations.partnerId);
      expect(leaves).toContain('partner-123');
    });

    it.each(['suspended', 'churned'])('cuts the credentials of a %s org only once its status write has matched', async (status) => {
      setAuthContext({ scope: 'system', partnerId: null });
      const events: string[] = [];
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn(async () => {
              events.push('status write');
              return [{ id: 'org-1', name: 'O', status }];
            })
          })
        })
      } as any);
      vi.mocked(revokeOrganizationTenantAccess).mockImplementationOnce(async () => {
        events.push('revocation begins', 'revocation commits');
        return {} as any;
      });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });

      expect(res.status).toBe(200);
      expect(events).toEqual(['status write', 'revocation begins', 'revocation commits']);
      expect(revokeOrganizationTenantAccessAroundStatusChange).not.toHaveBeenCalled();
    });

    it('restores the agent fleet when an org is reactivated to active', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'active' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' })
      });

      expect(res.status).toBe(200);
      expect(restoreOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
      expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
    });

    it('restores the agent fleet when an org is moved to trial', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'trial' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'trial' })
      });

      expect(res.status).toBe(200);
      expect(restoreOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
      expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
    });

    // #2774 — offboarding is the drain entry: users out via
    // the offboarding drain revocation (agent channel kept), NOT the immediate
    // sever of revokeOrganizationTenantAccess.
    it('begins the offboarding drain (not an immediate sever) when status is set to offboarding', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'offboarding' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'offboarding' })
      });

      expect(res.status).toBe(200);
      expect(revokeOrganizationAccessForOffboarding).toHaveBeenCalledWith('org-1');
      expect(queueOrganizationOffboardingDrain).toHaveBeenCalledWith('org-1', expect.anything(), expect.anything());
      expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
      expect(restoreOrganizationTenantAccess).not.toHaveBeenCalled();
    });

    function orgUpdateReturning(rows: unknown[]) {
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue(rows)
        })
      });
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
      return setSpy;
    }

    function patchOrgStatus(status: string) {
      return app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status })
      });
    }

    it('enters an organization\'s offboarding as status write, then revocation, then drain queue', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      const setSpy = orgUpdateReturning([{ id: 'org-1', name: 'O', status: 'offboarding' }]);

      const res = await patchOrgStatus('offboarding');

      expect(res.status).toBe(200);
      const revoked = vi.mocked(revokeOrganizationAccessForOffboarding).mock.invocationCallOrder[0]!;
      const written = setSpy.mock.invocationCallOrder[0]!;
      const queued = vi.mocked(queueOrganizationOffboardingDrain).mock.invocationCallOrder[0]!;
      expect(written).toBeLessThan(revoked);
      expect(revoked).toBeLessThan(queued);
    });

    it('revokes nothing and queues no offboarding drain when the status write matches no organization', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      orgUpdateReturning([]);
      // The re-read after the miss finds no organization either.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await patchOrgStatus('offboarding');

      expect(res.status).toBe(404);
      expect(revokeOrganizationAccessForOffboarding).not.toHaveBeenCalled();
      expect(queueOrganizationOffboardingDrain).not.toHaveBeenCalled();
    });

    it('answers 409 when the organization left offboarding before its drain could be queued', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      orgUpdateReturning([{ id: 'org-1', name: 'O', status: 'offboarding' }]);
      vi.mocked(queueOrganizationOffboardingDrain).mockResolvedValueOnce(null);

      const res = await patchOrgStatus('offboarding');

      expect(res.status).toBe(409);
      expect(queueOrganizationOffboardingDrain).toHaveBeenCalledWith('org-1', expect.anything(), expect.anything());
    });

    it('aborts a drain before severing when an org is forced to suspended', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'suspended' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'suspended' })
      });

      expect(res.status).toBe(200);
      // #3996 — see the partner cases: composed with the status write, and
      // the bare post-flip abort must be gone.
      expect(abortOrganizationOffboardingAroundStatusChange).toHaveBeenCalledWith(
        'org-1',
        expect.any(Function)
      );
      expect(abortOrganizationOffboarding).not.toHaveBeenCalled();
      expect(revokeOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
    });

    it('aborts a drain on reactivation so in-flight uninstalls cannot fire later', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'active' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' })
      });

      expect(res.status).toBe(200);
      expect(abortOrganizationOffboardingAroundStatusChange).toHaveBeenCalledWith(
        'org-1',
        expect.any(Function)
      );
      expect(abortOrganizationOffboarding).not.toHaveBeenCalled();
      expect(restoreOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
    });

    it('should return 404 when organization not found', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/missing', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(404);
    });

    // #2879 — suspended orgs are excluded from accessibleOrgIds, which made
    // suspended→offboarding (and reactivation) unreachable for the partner
    // that suspended the org. A narrow override lets a partner admin apply a
    // STATUS-ONLY lifecycle transition to a suspended org it owns; everything
    // else stays 404.
    describe('suspended-org lifecycle override (#2879)', () => {
      // db.select mock for one .select().from().where().limit() call.
      const selectLimitOnce = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows)
          })
        })
      });

      const mockUpdateReturning = (rows: unknown[]) => {
        const returning = vi.fn().mockResolvedValue(rows);
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ returning })
          })
        } as any);
        return returning;
      };

      // Partner admin whose accessible set does NOT include the suspended org
      // (that's the bug's precondition — computeAccessibleOrgIds filtered it out).
      const setSuspendedOrgPartnerContext = (
        partnerOrgAccess: 'all' | 'selected' | 'none' = 'all'
      ) => {
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          accessibleOrgIds: ['org-1'],
          partnerOrgAccess
        });
      };

      const patchOrg = (orgId: string, body: Record<string, unknown>) =>
        app.request(`/orgs/organizations/${orgId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });

      it('lets the owning partner admin move a suspended org to offboarding', async () => {
        setSuspendedOrgPartnerContext('all');
        // Ownership probe: suspended org under the caller's partner.
        vi.mocked(db.select).mockReturnValueOnce(
          selectLimitOnce([{ partnerId: 'partner-123', status: 'suspended' }]) as any
        );
        const returning = mockUpdateReturning([{ id: 'org-suspended', name: 'O', status: 'offboarding' }]);

        const res = await patchOrg('org-suspended', { status: 'offboarding' });

        expect(res.status).toBe(200);
        expect(queueOrganizationOffboardingDrain).toHaveBeenCalledWith('org-suspended', 'user-123', expect.anything());
        // The override WRITE must escape the partner RLS context (which cannot
        // see the suspended org) into its own fresh system-scope transaction —
        // the ownership probe alone is not enough (in production the UPDATE
        // would silently match 0 rows → 404, re-opening #2879). Assert ≥2
        // system-context entries happened BEFORE the UPDATE's returning()
        // executed (probe + update wrapper); the fire-and-forget audit write
        // always lands after the update, so it cannot satisfy this.
        const returningOrder = returning.mock.invocationCallOrder[0]!;
        const sysCtxEntriesBeforeUpdate = vi.mocked(withSystemDbAccessContext)
          .mock.invocationCallOrder.filter((order) => order < returningOrder).length;
        expect(sysCtxEntriesBeforeUpdate).toBeGreaterThanOrEqual(2);
        // The override UPDATE must re-assert, in its own WHERE, the facts the
        // probe checked — partner-owned AND still suspended — so a concurrent
        // change between check and write collapses to 0 rows instead of
        // resurrecting a churned/reparented org (TOCTOU guard).
        expect(eq).toHaveBeenCalledWith(organizations.status, 'suspended');
        expect(eq).toHaveBeenCalledWith(organizations.partnerId, 'partner-123');
      });

      it('does not add the override predicates on the normal accessible-org path', async () => {
        setSuspendedOrgPartnerContext('all');
        // org-1 IS in accessibleOrgIds → normal path, no override.
        mockUpdateReturning([{ id: 'org-1', name: 'O', status: 'active' }]);

        const res = await patchOrg('org-1', { status: 'active' });

        expect(res.status).toBe(200);
        expect(eq).not.toHaveBeenCalledWith(organizations.status, 'suspended');
      });

      it('lets the owning partner admin reactivate a suspended org to active', async () => {
        setSuspendedOrgPartnerContext('all');
        vi.mocked(db.select).mockReturnValueOnce(
          selectLimitOnce([{ partnerId: 'partner-123', status: 'suspended' }]) as any
        );
        mockUpdateReturning([{ id: 'org-suspended', name: 'O', status: 'active' }]);

        const res = await patchOrg('org-suspended', { status: 'active' });

        expect(res.status).toBe(200);
        expect(restoreOrganizationTenantAccess).toHaveBeenCalledWith('org-suspended');
      });

      it('denies the override for a cross-partner suspended org (404, no write)', async () => {
        setSuspendedOrgPartnerContext('all');
        vi.mocked(db.select).mockReturnValueOnce(
          selectLimitOnce([{ partnerId: 'partner-OTHER', status: 'suspended' }]) as any
        );

        const res = await patchOrg('org-suspended', { status: 'offboarding' });

        expect(res.status).toBe(404);
        expect(db.update).not.toHaveBeenCalled();
        expect(revokeOrganizationAccessForOffboarding).not.toHaveBeenCalled();
        expect(queueOrganizationOffboardingDrain).not.toHaveBeenCalled();
      });

      it('denies the override when the target org is not actually suspended', async () => {
        setSuspendedOrgPartnerContext('all');
        // e.g. an org already flipped to churned out-of-band.
        vi.mocked(db.select).mockReturnValueOnce(
          selectLimitOnce([{ partnerId: 'partner-123', status: 'churned' }]) as any
        );

        const res = await patchOrg('org-invisible', { status: 'offboarding' });

        expect(res.status).toBe(404);
        expect(db.update).not.toHaveBeenCalled();
      });

      // #4166 — making an archive-draining org VISIBLE must not make it
      // WRITABLE. The read fix widens only the READ ONLY archived door;
      // `computeAccessibleOrgIds` is untouched, so an `offboarding` org still
      // fails `canAccessOrg`, and the suspended override refuses it because its
      // ownership probe requires `status === 'suspended'`.
      it('keeps an archive-draining org unwritable even though it is now listable', async () => {
        setSuspendedOrgPartnerContext('all');
        vi.mocked(db.select).mockReturnValueOnce(
          selectLimitOnce([{ partnerId: 'partner-123', status: 'offboarding' }]) as any
        );

        const res = await patchOrg('org-draining', { status: 'active' });

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Organization not found', code: 'NOT_FOUND' });
        expect(db.update).not.toHaveBeenCalled();
        expect(restoreOrganizationTenantAccess).not.toHaveBeenCalled();
      });

      it('does NOT let a non-status edit ride the override — suspended orgs stay unwritable', async () => {
        setSuspendedOrgPartnerContext('all');

        const res = await patchOrg('org-suspended', { name: 'Renamed while suspended' });

        expect(res.status).toBe(404);
        expect(db.select).not.toHaveBeenCalled(); // rejected before any DB probe
        expect(db.update).not.toHaveBeenCalled();
      });

      it('does NOT allow extra fields alongside status on the override', async () => {
        setSuspendedOrgPartnerContext('all');

        const res = await patchOrg('org-suspended', { status: 'offboarding', name: 'sneaky' });

        expect(res.status).toBe(404);
        // Rejected on payload shape BEFORE any DB probe — without this pin the
        // test passes vacuously off the default empty select mock even if the
        // status-only guard is deleted (mutation-proven in review).
        expect(db.select).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
      });

      it('does NOT allow suspended→churned (must drain via offboarding)', async () => {
        setSuspendedOrgPartnerContext('all');

        const res = await patchOrg('org-suspended', { status: 'churned' });

        expect(res.status).toBe(404);
        // Same vacuity pin as above: churned must be rejected by the exit-status
        // allowlist itself, before any DB probe.
        expect(db.select).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
      });

      it('fails closed for a partner user with org_access none', async () => {
        setSuspendedOrgPartnerContext('none');

        const res = await patchOrg('org-suspended', { status: 'offboarding' });

        expect(res.status).toBe(404);
        expect(db.select).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
      });

      it("grants a 'selected' user the override only when the org is in their raw selection", async () => {
        setSuspendedOrgPartnerContext('selected');
        vi.mocked(db.select)
          .mockReturnValueOnce(selectLimitOnce([{ partnerId: 'partner-123', status: 'suspended' }]) as any)
          .mockReturnValueOnce(selectLimitOnce([{ orgIds: ['org-suspended', 'org-1'] }]) as any);
        const returning = mockUpdateReturning([{ id: 'org-suspended', name: 'O', status: 'offboarding' }]);

        const res = await patchOrg('org-suspended', { status: 'offboarding' });

        expect(res.status).toBe(200);
        expect(queueOrganizationOffboardingDrain).toHaveBeenCalledWith('org-suspended', 'user-123', expect.anything());
        // Same system-context escape pin as the 'all' happy path (probe +
        // update wrapper both before the UPDATE executed).
        const returningOrder = returning.mock.invocationCallOrder[0]!;
        const sysCtxEntriesBeforeUpdate = vi.mocked(withSystemDbAccessContext)
          .mock.invocationCallOrder.filter((order) => order < returningOrder).length;
        expect(sysCtxEntriesBeforeUpdate).toBeGreaterThanOrEqual(2);
      });

      it("denies a 'selected' user whose selection does not include the org", async () => {
        setSuspendedOrgPartnerContext('selected');
        vi.mocked(db.select)
          .mockReturnValueOnce(selectLimitOnce([{ partnerId: 'partner-123', status: 'suspended' }]) as any)
          .mockReturnValueOnce(selectLimitOnce([{ orgIds: ['org-1'] }]) as any);

        const res = await patchOrg('org-suspended', { status: 'offboarding' });

        expect(res.status).toBe(404);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('ordinary read routes still cannot see the suspended org (no visibility widening)', async () => {
        setSuspendedOrgPartnerContext('all');

        // The suspended org's id, UUID-shaped so the read route reaches its
        // real branches instead of the malformed-id short-circuit.
        const suspendedOrgId = '88888888-8888-8888-8888-888888888888';
        const res = await app.request(`/orgs/organizations/${suspendedOrgId}`);

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Organization not found', code: 'NOT_FOUND' });
        expect(db.select).not.toHaveBeenCalled();
        // Wave 4's archived probe is the only extra lookup, and it is scoped to
        // ARCHIVED orgs of the caller's own partner — a SUSPENDED org resolves
        // to null there (loadArchivedOrg checks the status itself), so this
        // route still cannot see it.
        expect(loadArchivedOrg).toHaveBeenCalledWith({
          orgId: suspendedOrgId,
          scope: { kind: 'partner', partnerId: 'partner-123' }
        });
      });
    });

    // #2879 — a membership-less platform admin has no role row, so plain
    // requirePermission 403s and system scope could not drive lifecycle
    // transitions. The update route grants scope=system + isPlatformAdmin
    // directly (mirroring platformAdminMiddleware's authority model).
    describe('platform-admin permission bypass on org update (#2879)', () => {
      it('lets a membership-less platform admin update an org when role permissions resolve to none', async () => {
        permissionMockState.granted = false; // simulate "No permissions found"
        setAuthContext({
          scope: 'system',
          partnerId: null,
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', isPlatformAdmin: true }
        });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'offboarding' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'offboarding' })
        });

        expect(res.status).toBe(200);
        expect(queueOrganizationOffboardingDrain).toHaveBeenCalledWith('org-1', 'admin-1', expect.anything());
      });

      it('gives the billing contact check the platform admin\'s resolved permissions', async () => {
        setAuthContext({
          scope: 'system',
          partnerId: null,
          orgId: null,
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', isPlatformAdmin: true }
        });
        // The real auth middleware sets no `permissions`; only a permission
        // gate does.
        const base = vi.mocked(authMiddleware).getMockImplementation()!;
        vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => base(c, () => {
          c.set('permissions', undefined);
          return next();
        }));
        const adminPermissions = {
          permissions: [{ resource: '*', action: '*' }], partnerId: null, orgId: null, roleId: 'platform-admin', scope: 'system',
        };
        vi.mocked(getUserPermissions).mockResolvedValueOnce(adminPermissions as any);
        vi.mocked(contactCompat.refuseBillingContactAddressChange).mockResolvedValue(undefined as any);
        vi.mocked(contactCompat.syncBillingContactRow).mockResolvedValue(null as any);
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', status: 'active' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ billingContact: { name: 'Billing', email: 'billing@example.com' } })
        });

        expect(res.status).toBe(200);
        expect(getUserPermissions).toHaveBeenCalledWith('admin-1', { partnerId: undefined, orgId: undefined, scope: 'system' });
        expect(vi.mocked(contactCompat.refuseBillingContactAddressChange).mock.calls[0]?.[3]?.permissions)
          .toEqual(adminPermissions);
      });

      it('does NOT bypass permissions for a system-scope caller without isPlatformAdmin', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'system',
          partnerId: null,
          user: { id: 'svc-1', email: 'svc@example.com', name: 'Svc', isPlatformAdmin: false }
        });

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'offboarding' })
        });

        expect(res.status).toBe(403);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('does NOT bypass permissions for partner scope even for a platform admin flag', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          user: { id: 'user-123', email: 'test@example.com', name: 'T', isPlatformAdmin: true }
        });

        const res = await app.request('/orgs/organizations/org-1', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'offboarding' })
        });

        expect(res.status).toBe(403);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('does NOT extend the bypass to other org routes — DELETE still requires role permissions', async () => {
        permissionMockState.granted = false;
        setAuthContext({
          scope: 'system',
          partnerId: null,
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin', isPlatformAdmin: true }
        });

        const res = await app.request('/orgs/organizations/org-1', { method: 'DELETE' });

        expect(res.status).toBe(403);
        expect(db.update).not.toHaveBeenCalled(); // soft-delete write never runs
      });
    });

    // issue #1963: the org write path feeds getOrgAgentUpdatePolicy, so a
    // malformed maintenance window must be rejected here (settings is z.any(),
    // so the handler validates this field explicitly) before it can reach the
    // heartbeat gate and silently fail open. Validation runs before any DB work.
    it('rejects a malformed agent-update maintenance window with 400', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { maintenanceWindow: '0000-2359' } } })
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    // Guards the accept branch of the same guard: a valid window must NOT be
    // rejected (catches a future inversion of the condition). db.select is
    // overridden so assertNotLocked('defaults', ...) resolves with no locks.
    it('accepts a valid agent-update maintenance window (200)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => Object.assign(
            Promise.resolve([{ partnerId: 'partner-123', settings: {} }]),
            { limit: vi.fn().mockResolvedValue([]) },
          ))
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { maintenanceWindow: 'Sun 02:00-04:00' } } })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    // issue #2124: an agent/watchdog version pin must reference a registered
    // agent_versions row. The default db.select mock resolves [] (no matching
    // version), so an unknown pin is rejected before any DB write.
    it('rejects an unknown agent version pin with 400', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // A clean select chain resolving [] (no matching registered version). Set
      // explicitly so a prior test's leaked db.select mock can't perturb this.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);
      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { agentVersionPins: { agent: '9.9.9' } } } })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('9.9.9');
      expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects a non-object agentVersionPins with 400 (z.any() settings blob has no structural guard)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // A string reaches the handler because org `settings` is z.any(); the
      // explicit validator must reject it rather than iterate a non-object.
      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { agentVersionPins: 'latest' } } })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/agentVersionPins must be an object/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects when the SECOND component is unknown even though the first is valid', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // agent '0.88.0' resolves (row found), watchdog '9.9.9' does not ([]) — the
      // loop must reject the second, not stop at the first valid one.
      const limit = vi.fn().mockResolvedValueOnce([{ id: 'ver-1' }]).mockResolvedValue([]);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit }) })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { agentVersionPins: { agent: '0.88.0', watchdog: '9.9.9' } } } })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('9.9.9');
      expect(body.error).toMatch(/watchdog/i);
      expect(db.update).not.toHaveBeenCalled();
    });

    // A single select mock that serves BOTH seams the accept path hits:
    //  - validateAgentVersionPins uses `.where().limit()` → `pinRows`
    //  - assertNotLocked uses `.where().then(rows => rows[0])` → an org row that
    //    carries partnerId + settings (one row satisfies its org & partner reads)
    function primeAcceptSelect(pinRows: unknown[], partnerSettings: Record<string, unknown> = {}) {
      const whereRet: any = Promise.resolve([{ partnerId: 'partner-123', settings: partnerSettings }]);
      whereRet.limit = vi.fn().mockResolvedValue(pinRows);
      whereRet.orderBy = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue(whereRet) })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }])
          })
        })
      } as any);
    }

    it('accepts a registered agent version pin (200)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      primeAcceptSelect([{ id: 'ver-1' }]); // agentVersions lookup finds the pin

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { agentVersionPins: { agent: '0.88.0' } } } })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    it('accepts the "latest" sentinel pin without a registry lookup (200)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // pinRows is irrelevant: 'latest' normalizes to null so no lookup happens.
      primeAcceptSelect([]);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { agentVersionPins: { agent: 'latest', watchdog: 'latest' } } } })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    it('lets an org override a partner-set pin — agentVersionPins is exempt from assertNotLocked (200)', async () => {
      // Partner has pinned agent for all its orgs. Under a lock model this org
      // PATCH would 403; under inherit-with-override the org may still pin its
      // OWN version, so assertNotLocked must NOT block agentVersionPins.
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      primeAcceptSelect([{ id: 'ver-1' }], { defaults: { agentVersionPins: { agent: '0.87.0' } } });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { agentVersionPins: { agent: '0.88.0' } } } })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    // issue #2776: defaultEnrollmentTtlMinutes/defaultEnrollmentDeviceCount are
    // inherit-with-override, same contract as agentVersionPins above — a
    // partner-set value must NOT block an org override via assertNotLocked.
    it('lets an org override the partner TTL default without a 403', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      primeAcceptSelect([], { defaults: { defaultEnrollmentTtlMinutes: 10080 } });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { defaultEnrollmentTtlMinutes: 60 } } })
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    // maxEnrollmentLinkTtlMinutes is the hard ceiling — partner-only, deliberately
    // NOT exempt from assertNotLocked. An org attempting to raise it must 403.
    it('403s when an org tries to set the partner-owned cap', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      primeAcceptSelect([], { defaults: { maxEnrollmentLinkTtlMinutes: 129600 } });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { maxEnrollmentLinkTtlMinutes: 525600 } } })
      });

      expect(res.status).toBe(403);
      expect(db.update).not.toHaveBeenCalled();
    });

    // The org `settings` blob is z.any() — nothing structurally validates it
    // except the explicit enrollmentDefaultsSchema.safeParse check added for
    // issue #2776. An out-of-range value must 400 before any DB work.
    it('400s on an out-of-range org enrollment default (org settings are z.any())', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { defaultEnrollmentTtlMinutes: 525601 } } })
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    // Carried-forward edge case from the Task 3.1 review: `'field' in obj` is
    // true even when the value is explicitly `null`, which would make the
    // resolver fall through to the product default instead of the partner's
    // value. A stored null must be unreachable — reject it at write time.
    it('400s on a null enrollment default value instead of storing it', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: { defaultEnrollmentTtlMinutes: null } } })
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    // #2752 — the org defaults editor posts the WHOLE category on every save, so a
    // partner-set `autoEnrollment` was re-submitted even when the operator only
    // touched the device group. The old presence-only lock check 403'd the entire
    // request, making every org-level default in the category unsaveable. Echoing
    // the partner's own value back is a no-op and must be accepted.
    it('accepts a save that re-sends a partner-locked field unchanged alongside edited fields (200)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const enforced = { enabled: false, requireApproval: false, sendWelcome: false };
      primeAcceptSelect([], { defaults: { autoEnrollment: enforced } });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            defaults: {
              autoEnrollment: enforced, // untouched, locked by the partner
              deviceGroup: 'Contractors', // the field the operator actually changed
              alertThreshold: 'medium',
              agentUpdatePolicy: 'manual',
              maintenanceWindow: '24/7',
            },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    it('still rejects a save that changes a partner-locked field (403)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      primeAcceptSelect([], {
        defaults: { autoEnrollment: { enabled: false, requireApproval: false, sendWelcome: false } },
      });

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            defaults: {
              autoEnrollment: { enabled: true, requireApproval: false, sendWelcome: false },
              deviceGroup: 'Contractors',
            },
          },
        }),
      });

      expect(res.status).toBe(403);
      // HTTPException surfaces its message as plain text, not a JSON envelope.
      expect(await res.text()).toContain('defaults.autoEnrollment');
      expect(db.update).not.toHaveBeenCalled();
    });

    // SR2-05: `security.allowedMfaMethods` is a legacy input alias — it must be
    // folded into the canonical `security.allowedMethods` before the write and
    // never persisted as a second key (the dead spelling the SMS-enable reader
    // used to consult, silently no-opping the restriction).
    it('folds the legacy security.allowedMfaMethods alias into allowedMethods and does not persist the alias', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // assertNotLocked('security', ['allowedMethods']) needs an org row (for
      // partnerId) and a partner row (for its settings) — an empty partner
      // settings object means nothing is locked.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(() => Object.assign(
            Promise.resolve([{ partnerId: 'partner-123', settings: {} }]),
            { limit: vi.fn().mockResolvedValue([]) },
          ))
        })
      } as any);

      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O' }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { security: { allowedMfaMethods: { sms: false } } } })
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.settings.security.allowedMethods.sms).toBe(false);
      expect(capturedUpdateData.settings.security.allowedMfaMethods).toBeUndefined();
    });

    it('should allow system scope updates without partnerId context', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Updated by system' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated by system' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe('Updated by system');
      // #3996 — a name-only patch ends no drain, so it must NOT take the
      // tenant-row/command-row locks. A gate widened to every PATCH would
      // otherwise put a FOR UPDATE and a full device enumeration on renames,
      // and a pass-through mock looks identical whether it ran or not.
      expect(abortOrganizationOffboardingAroundStatusChange).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /orgs/organizations/:id', () => {
    it('should delete an organization', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'DELETE'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // #3996 — see the partner delete: `churned` ends the drain, so the
      // cancel belongs in the same transaction as the status write.
      expect(abortOrganizationOffboardingAroundStatusChange).toHaveBeenCalledWith(
        'org-1',
        expect.any(Function)
      );
      expect(revokeOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
    });

    it('should return 404 when organization not found', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/missing', {
        method: 'DELETE'
      });

      expect(res.status).toBe(404);
    });

    it('should allow system scope delete without partnerId context', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'org-1' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/organizations/org-1', {
        method: 'DELETE'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });
  });

  // Mocks the grouped per-site device-count query the GET /orgs/sites handler
  // runs after fetching the site page (issue #1790). The handler shapes the
  // call as db.select({...}).from(devices).where(...).groupBy(...).
  const mockSiteDeviceCounts = (rows: Array<{ siteId: string; count: number }>) =>
    ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          groupBy: vi.fn().mockResolvedValue(rows)
        })
      })
    }) as any;

  // The three db.select calls GET /orgs/sites makes for one page of results:
  // count, the page itself, then the grouped device counts.
  const mockSitesPage = () => {
    vi.mocked(db.select)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 1 }])
        })
      } as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              offset: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555' }])
              })
            })
          })
        })
      } as any)
      .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '55555555-5555-4555-8555-555555555555', count: 4 }]));
  };

  // Ruling 26 (I11): a slug or status change can make public trust pages appear or vanish; the serving
  // set (Redis admission filter) is refreshed for the partner after the write commits.
  describe('a credential cut or contact mirror commits only with the write it follows', () => {
    // Each withDbTransaction call is one scope; a write and the step after it
    // belong together when they ran inside the same open scope.
    let openScopes: number[] = [];
    let nextScope = 0;
    const passThrough = async (fn: () => any) => fn();
    beforeEach(() => {
      openScopes = [];
      nextScope = 0;
      vi.mocked(withDbTransaction).mockImplementation(async (fn: () => any) => {
        const scope = ++nextScope;
        openScopes.push(scope);
        try {
          return await fn();
        } finally {
          openScopes = openScopes.filter((open) => open !== scope);
        }
      });
    });
    afterEach(() => {
      vi.mocked(withDbTransaction).mockImplementation(passThrough);
      vi.mocked(db.select).mockReset().mockImplementation((() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })),
            limit: vi.fn(() => Promise.resolve([]))
          }))
        }))
      })) as any);
      for (const fn of [revokeOrganizationTenantAccess, revokePartnerTenantAccess, revokeOrganizationAccessForOffboarding]) {
        vi.mocked(fn as any).mockImplementation(async () => ({ ...NO_CUT }));
      }
      vi.mocked(contactCompat.syncBillingContactRow).mockImplementation(realCompat.syncBillingContactRow);
      vi.mocked(contactCompat.refuseBillingContactAddressChange).mockImplementation(realCompat.refuseBillingContactAddressChange);
      vi.mocked(contactCompat.syncSiteContactRow).mockImplementation(realCompat.syncSiteContactRow);
      vi.mocked(contactCompat.refuseSiteContactAddressChange).mockImplementation(realCompat.refuseSiteContactAddressChange);
    });

    const NO_CUT = {
      apiKeysRevoked: 0, userSessionsRevoked: 0, oauthGrantsRevoked: 0,
      oauthRefreshTokensRevoked: 0, agentTokensSuspended: 0, enrollmentKeysInvalidated: 0
    };
    let realCompat: typeof import('../services/contacts/compat');
    beforeEach(async () => {
      realCompat = await vi.importActual<typeof import('../services/contacts/compat')>('../services/contacts/compat');
    });

    const sharesScope = (a: number[] | undefined, b: number[] | undefined) =>
      Boolean(a && b && a.some((scope) => b.includes(scope)));

    /** db.update returning `rows`, recording the open scopes at each write. */
    function updateReturning(rows: unknown[] | (() => Promise<unknown[]>)) {
      const writes: Array<{ values: Record<string, unknown>; scopes: number[] }> = [];
      const setSpy = vi.fn((values: Record<string, unknown>) => {
        writes.push({ values, scopes: [...openScopes] });
        return {
          where: vi.fn().mockReturnValue({
            returning: vi.fn(typeof rows === 'function' ? rows : async () => rows)
          })
        };
      });
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);
      return { setSpy, writes };
    }

    function recordScopesOn(fn: unknown) {
      const seen: number[][] = [];
      vi.mocked(fn as any).mockImplementation(async () => {
        seen.push([...openScopes]);
        return { ...NO_CUT };
      });
      return seen;
    }

    const patchOrg = (body: Record<string, unknown>) => app.request('/orgs/organizations/org-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    describe('PATCH /orgs/organizations/:id', () => {
      it('cuts a suspended org\'s credentials after its status write, in the same transaction', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        const cuts = recordScopesOn(revokeOrganizationTenantAccess);
        const { setSpy, writes } = updateReturning([{ id: 'org-1', name: 'O', status: 'suspended' }]);

        const res = await patchOrg({ status: 'suspended' });

        expect(res.status).toBe(200);
        expect(revokeOrganizationTenantAccess).toHaveBeenCalledWith('org-1');
        expect(setSpy.mock.invocationCallOrder[0]!)
          .toBeLessThan(vi.mocked(revokeOrganizationTenantAccess).mock.invocationCallOrder[0]!);
        expect(sharesScope(writes[0]?.scopes, cuts[0])).toBe(true);
      });

      it('cuts no credentials when the suspension matches no organization', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        updateReturning([]);

        const res = await patchOrg({ status: 'suspended' });

        expect(res.status).toBe(404);
        expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
      });

      it('cuts no credentials when a suspension loses the slug race', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(db.select)
          // the lifecycle status read a status write runs first
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ status: 'active' }]) })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-777' }]) })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          } as any);
        const { writes } = updateReturning(async () => {
          throw Object.assign(new Error('update failed'), {
            cause: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "organizations_partner_slug_uniq"'
            }
          });
        });

        const res = await patchOrg({ status: 'suspended', slug: 'taken-slug' });

        expect(res.status).toBe(409);
        expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
        // The failed statement ran in its own savepoint, so the 409 does not
        // leave the request transaction aborted.
        expect(writes[0]?.scopes.length).toBeGreaterThan(0);
      });

      it('cuts no credentials when the billing contact mirror refuses, and the mirror shares the org write\'s transaction', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(contactCompat.refuseBillingContactAddressChange).mockResolvedValue(undefined as any);
        const mirrorScopes: number[][] = [];
        vi.mocked(contactCompat.syncBillingContactRow).mockImplementation(async () => {
          mirrorScopes.push([...openScopes]);
          throw new ContactRecipientsChangedError();
        });
        const { writes } = updateReturning([{ id: 'org-1', name: 'O', status: 'suspended' }]);

        const res = await patchOrg({
          status: 'suspended',
          billingContact: { name: 'Billing', email: 'billing@example.com' }
        });

        expect(res.status).toBe(409);
        expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
        expect(sharesScope(writes[0]?.scopes, mirrorScopes[0])).toBe(true);
      });

      it('locks the organization row before the billing contact preflight reads report rows', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(contactCompat.refuseBillingContactAddressChange).mockResolvedValue(undefined as any);
        vi.mocked(contactCompat.syncBillingContactRow).mockResolvedValue(null as any);
        updateReturning([{ id: 'org-1', name: 'O', status: 'active' }]);

        const res = await patchOrg({ billingContact: { name: 'Billing', email: 'billing@example.com' } });

        expect(res.status).toBe(200);
        expect(contactCompat.lockOrganizationForProjection).toHaveBeenCalledWith(db, 'org-1');
        expect(vi.mocked(contactCompat.lockOrganizationForProjection).mock.invocationCallOrder[0]!)
          .toBeLessThan(vi.mocked(contactCompat.refuseBillingContactAddressChange).mock.invocationCallOrder[0]!);
      });

      it('takes no extra organization lock when the request does not touch the billing contact', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        updateReturning([{ id: 'org-1', name: 'O', status: 'active' }]);

        const res = await patchOrg({ name: 'Renamed' });

        expect(res.status).toBe(200);
        expect(contactCompat.lockOrganizationForProjection).not.toHaveBeenCalled();
      });

      it('runs no offboarding drain revocation when offboarding entry loses the slug race', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ status: 'active' }]) })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ partnerId: 'partner-777' }]) })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
            })
          } as any);
        updateReturning(async () => {
          throw Object.assign(new Error('update failed'), {
            cause: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "organizations_partner_slug_uniq"'
            }
          });
        });

        const res = await patchOrg({ status: 'offboarding', slug: 'taken-slug' });

        expect(res.status).toBe(409);
        expect(revokeOrganizationAccessForOffboarding).not.toHaveBeenCalled();
        expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
      });

      it('runs no offboarding drain revocation when the billing contact mirror refuses offboarding entry', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        vi.mocked(contactCompat.refuseBillingContactAddressChange).mockResolvedValue(undefined as any);
        vi.mocked(contactCompat.syncBillingContactRow).mockImplementation(async () => {
          throw new ContactRecipientsChangedError();
        });
        updateReturning([{ id: 'org-1', name: 'O', status: 'offboarding' }]);

        const res = await patchOrg({
          status: 'offboarding',
          billingContact: { name: 'Billing', email: 'billing@example.com' }
        });

        expect(res.status).toBe(409);
        expect(revokeOrganizationAccessForOffboarding).not.toHaveBeenCalled();
      });

      it('runs offboarding entry\'s drain revocation after the status write, in the same transaction', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        const cuts = recordScopesOn(revokeOrganizationAccessForOffboarding);
        const { writes } = updateReturning([{ id: 'org-1', name: 'O', status: 'offboarding' }]);

        const res = await patchOrg({ status: 'offboarding' });

        expect(res.status).toBe(200);
        expect(sharesScope(writes[0]?.scopes, cuts[0])).toBe(true);
      });
    });

    describe('PATCH /orgs/sites/:id', () => {
      const SITE_ID = '55555555-5555-4555-8555-555555555555';
      const ORG_ID = '11111111-1111-1111-1111-111111111111';

      it('writes the site row and its contact mirror in one transaction', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG_ID });
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: SITE_ID, orgId: ORG_ID }])
            })
          })
        } as any);
        vi.mocked(contactCompat.refuseSiteContactAddressChange).mockResolvedValue(undefined as any);
        const mirrorScopes: number[][] = [];
        vi.mocked(contactCompat.syncSiteContactRow).mockImplementation(async () => {
          mirrorScopes.push([...openScopes]);
          throw new ContactRecipientsChangedError();
        });
        const { writes } = updateReturning([{ id: SITE_ID, name: 'Updated' }]);

        const res = await app.request(`/orgs/sites/${SITE_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contact: { name: 'Ops', email: 'ops@example.com' } })
        });

        expect(res.status).toBe(409);
        expect(writes).toHaveLength(1);
        expect(sharesScope(writes[0]?.scopes, mirrorScopes[0])).toBe(true);
      });
    });

    describe('PATCH /orgs/partners/:id', () => {
      const patchPartner = (body: Record<string, unknown>) => app.request('/orgs/partners/partner-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });

      it('cuts no credentials when the suspension matches no partner', async () => {
        updateReturning([]);

        const res = await patchPartner({ status: 'suspended' });

        expect(res.status).toBe(404);
        expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
      });

      it('cuts a suspended partner\'s credentials after its status write, in the same transaction, and writes a slug change after', async () => {
        const cuts = recordScopesOn(revokePartnerTenantAccess);
        const { writes } = updateReturning([{ id: 'partner-1', name: 'P', status: 'suspended', settings: {} }]);

        const res = await patchPartner({ status: 'suspended', slug: 'renamed-partner' });

        expect(res.status).toBe(200);
        expect(revokePartnerTenantAccess).toHaveBeenCalledWith('partner-1');
        expect(sharesScope(writes[0]?.scopes, cuts[0])).toBe(true);
        // The slug is a key column of the partner row: it is not written in
        // the statement whose row lock is held while the cut runs.
        expect(writes[0]?.values).not.toHaveProperty('slug');
        expect(writes[1]?.values).toMatchObject({ slug: 'renamed-partner' });
        expect(sharesScope(writes[1]?.scopes, cuts[0])).toBe(false);
      });

      it('runs offboarding entry\'s drain revocation only once the status write matched', async () => {
        updateReturning([]);

        const res = await patchPartner({ status: 'offboarding' });

        expect(res.status).toBe(404);
        expect(revokePartnerAccessForOffboarding).not.toHaveBeenCalled();
      });
    });

    describe('DELETE /orgs/partners/:id', () => {
      it('cuts no credentials when no partner is deleted', async () => {
        updateReturning([]);

        const res = await app.request('/orgs/partners/missing', { method: 'DELETE' });

        expect(res.status).toBe(404);
        expect(revokePartnerTenantAccess).not.toHaveBeenCalled();
      });

      it('cuts the partner\'s credentials after the delete is written, in the same transaction', async () => {
        const cuts = recordScopesOn(revokePartnerTenantAccess);
        const { writes } = updateReturning([{ id: 'partner-1' }]);

        const res = await app.request('/orgs/partners/partner-1', { method: 'DELETE' });

        expect(res.status).toBe(200);
        expect(sharesScope(writes[0]?.scopes, cuts[0])).toBe(true);
      });
    });

    describe('DELETE /orgs/organizations/:id', () => {
      it('cuts no credentials when no organization is deleted', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        updateReturning([]);

        const res = await app.request('/orgs/organizations/missing', { method: 'DELETE' });

        expect(res.status).toBe(404);
        expect(revokeOrganizationTenantAccess).not.toHaveBeenCalled();
      });

      it('cuts the org\'s credentials after the delete is written, in the same transaction', async () => {
        setAuthContext({ scope: 'system', partnerId: null });
        const cuts = recordScopesOn(revokeOrganizationTenantAccess);
        const { writes } = updateReturning([{ id: 'org-1' }]);

        const res = await app.request('/orgs/organizations/org-1', { method: 'DELETE' });

        expect(res.status).toBe(200);
        expect(sharesScope(writes[0]?.scopes, cuts[0])).toBe(true);
      });
    });
  });

  describe('trust page serving-set refresh on slug/status changes', () => {
    const updateReturning = (row: Record<string, unknown>) => vi.mocked(db.update).mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([row]) }) }),
    } as any);
    const req = (path: string, method: string, body?: unknown) => app.request(path, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });

    it('org PATCH with a status change schedules a refresh for the org\'s partner', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      updateReturning({ id: 'org-1', name: 'O', status: 'suspended', partnerId: 'partner-9' });
      expect((await req('/orgs/organizations/org-1', 'PATCH', { status: 'suspended' })).status).toBe(200);
      expect(trustServing.scheduleServingRefreshForPartner).toHaveBeenCalledWith('partner-9', 'organization.update');
    });
    it('org PATCH of the name only does not touch the serving set', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      updateReturning({ id: 'org-1', name: 'Updated', partnerId: 'partner-123' });
      expect((await req('/orgs/organizations/org-1', 'PATCH', { name: 'Updated' })).status).toBe(200);
      expect(trustServing.scheduleServingRefreshForPartner).not.toHaveBeenCalled();
    });
    it('org DELETE schedules a refresh', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      updateReturning({ id: 'org-1', partnerId: 'partner-123' });
      expect((await req('/orgs/organizations/org-1', 'DELETE')).status).toBe(200);
      expect(trustServing.scheduleServingRefreshForPartner).toHaveBeenCalledWith('partner-123', 'organization.delete');
    });
    it.each([
      [{ slug: 'northwind-it' }],
      [{ status: 'suspended' }],
    ])('partner PATCH %j schedules a refresh for that partner', async (body) => {
      updateReturning({ id: 'partner-1', name: 'P', settings: {}, ...body });
      expect((await req('/orgs/partners/partner-1', 'PATCH', body)).status).toBe(200);
      expect(trustServing.scheduleServingRefreshForPartner).toHaveBeenCalledWith('partner-1', 'partner.update');
    });
    it('partner PATCH of the name only does not touch the serving set', async () => {
      updateReturning({ id: 'partner-1', name: 'Updated' });
      expect((await req('/orgs/partners/partner-1', 'PATCH', { name: 'Updated' })).status).toBe(200);
      expect(trustServing.scheduleServingRefreshForPartner).not.toHaveBeenCalled();
    });
    it('partner DELETE schedules a refresh', async () => {
      updateReturning({ id: 'partner-1' });
      expect((await req('/orgs/partners/partner-1', 'DELETE')).status).toBe(200);
      expect(trustServing.scheduleServingRefreshForPartner).toHaveBeenCalledWith('partner-1', 'partner.delete');
    });
  });

  describe('GET /orgs/sites', () => {
    // The list also runs a 4th grouped query for removedDeviceCount (#7471);
    // default it to "no removed devices" so count/page mocks stay focused.
    beforeEach(() => {
      vi.mocked(db.select).mockReturnValue(mockSiteDeviceCounts([]));
    });

    // #5315 — the per-site deviceCount filtered only `isEphemeral`, so a
    // decommissioned device still inflated the Sites table while the record's
    // Devices tab (GET /devices) excluded it. Assert on the COMPILED predicate:
    // a JSON dump of the Drizzle condition embeds `devices.status`'s
    // `enumValues`, which contains the literal 'decommissioned' and would make
    // this pass against unfixed code.
    it('excludes decommissioned devices from the per-site device count', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      let countWhere: SQL | undefined;
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555' }])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((condition: SQL) => {
              countWhere = condition;
              return { groupBy: vi.fn().mockResolvedValue([{ siteId: '55555555-5555-4555-8555-555555555555', count: 4 }]) };
            })
          })
        } as any);

      const res = await app.request('/orgs/sites?orgId=11111111-1111-1111-1111-111111111111');

      expect(res.status).toBe(200);
      expect(countWhere).toBeDefined();
      // This suite mocks the schema module, so column names render blank in the
      // compiled statement — assert on the bound parameters instead, which
      // carry BOTH the sentinel identifying the column and the excluded value.
      // Pairing them is what rules out the filter landing on the wrong column.
      const compiled = new PgDialect().sqlToQuery(countWhere as SQL);
      expect(compiled.sql).toContain('<>');
      expect(compiled.params).toContain('decommissioned');
      expect(compiled.params).toContainEqual({ __column: 'devices.status' });
    });

    it('reports removedDeviceCount separately from deviceCount (#7471)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: 1 }]) }) } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({ offset: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555' }]) }) })
            })
          })
        } as any)
        .mockReturnValueOnce(mockSiteDeviceCounts([]))
        .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '55555555-5555-4555-8555-555555555555', count: 2 }]));

      const res = await app.request('/orgs/sites?orgId=11111111-1111-1111-1111-111111111111');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0]).toMatchObject({ id: '55555555-5555-4555-8555-555555555555', deviceCount: 0, removedDeviceCount: 2 });
    });

    it('should return sites with pagination', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555' }])
                })
              })
            })
          })
        } as any)
        // Per-site device-count query (issue #1790): grouped count over devices.
        .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '55555555-5555-4555-8555-555555555555', count: 4 }]));

      const res = await app.request('/orgs/sites?orgId=11111111-1111-1111-1111-111111111111');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].deviceCount).toBe(4);
      expect(body.pagination.total).toBe(1);
    });

    it('should allow partner scope access for matching org', async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111']
      });
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockReturnValue({
                offset: vi.fn().mockReturnValue({
                  orderBy: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555' }])
                })
              })
            })
          })
        } as any)
        .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '55555555-5555-4555-8555-555555555555', count: 2 }]));

      const res = await app.request('/orgs/sites?orgId=11111111-1111-1111-1111-111111111111');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(body.data[0].deviceCount).toBe(2);
    });

    it('should deny access when org scope does not match', async () => {
      setAuthContext({ scope: 'organization', orgId: '22222222-2222-2222-2222-222222222222' });

      const res = await app.request('/orgs/sites?orgId=11111111-1111-1111-1111-111111111111');

      expect(res.status).toBe(403);
    });

    it('carries the org\'s resolved enrollment defaults for the Add Device modal (#2776)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      mockSitesPage();

      const res = await app.request(
        '/orgs/sites?orgId=11111111-1111-1111-1111-111111111111&includeEnrollmentDefaults=1'
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      // Seeds the modal's pickers without a second round trip on the
      // device-add path.
      expect(body.enrollmentDefaults).toEqual({
        ttlMinutes: 10080,
        deviceCount: 25,
        maxTtlMinutes: 43200
      });
      expect(getEnrollmentDefaultsForOrg).toHaveBeenCalledWith(
        '11111111-1111-1111-1111-111111111111'
      );
    });

    it('does NOT resolve enrollment defaults unless the caller opts in', async () => {
      // The resolver escapes to a system context, taking a SECOND pooled
      // connection while this request still holds the first. postgres-js has no
      // acquire timeout, so at N concurrent requests >= DB_POOL_MAX the API
      // stalls indefinitely. This route fires on org switch, on Discovery, and
      // on every Add Device modal open — so only the caller that needs the
      // values pays for them.
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      mockSitesPage();

      const res = await app.request('/orgs/sites?orgId=11111111-1111-1111-1111-111111111111');

      expect(res.status).toBe(200);
      expect('enrollmentDefaults' in (await res.json())).toBe(false);
      expect(getEnrollmentDefaultsForOrg).not.toHaveBeenCalled();
    });

    it('omits enrollment defaults when no single org is in scope', async () => {
      // A cross-org list has no one org whose defaults would be correct.
      setAuthContext({ scope: 'system' });
      mockSitesPage();

      const res = await app.request('/orgs/sites?includeEnrollmentDefaults=1');

      expect(res.status).toBe(200);
      expect('enrollmentDefaults' in (await res.json())).toBe(false);
      expect(getEnrollmentDefaultsForOrg).not.toHaveBeenCalled();
    });

    it('still serves the site list when the enrollment-defaults read fails', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      mockSitesPage();
      vi.mocked(getEnrollmentDefaultsForOrg).mockRejectedValueOnce(new Error('pg down'));

      const res = await app.request(
        '/orgs/sites?orgId=11111111-1111-1111-1111-111111111111&includeEnrollmentDefaults=1'
      );

      // A settings read must never take down a sites list — the client falls
      // back to the product defaults.
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect('enrollmentDefaults' in body).toBe(false);
    });

    it('should return empty list for partner with no accessible orgs', async () => {
      setAuthContext({
        scope: 'partner',
        partnerId: 'partner-123',
        accessibleOrgIds: []
      });

      const res = await app.request('/orgs/sites');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
      expect(db.select).not.toHaveBeenCalled();
    });

    // #9794: the fleet-wide Sites page lists with no organizationId and needs
    // each row's org name for its Organization column.
    describe('orgName on a cross-org listing (#9794)', () => {
      const ORG_A = '11111111-1111-1111-1111-111111111111';
      const ORG_B = '22222222-2222-2222-2222-222222222222';

      // count, page, device counts, removed counts, then the ONE org-name lookup.
      const mockCrossOrgPage = (rows: Array<{ id: string; orgId: string }>, orgRows: Array<{ id: string; name: string }>) => {
        const orgWhere = vi.fn().mockResolvedValue(orgRows);
        vi.mocked(db.select)
          .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([{ count: rows.length }]) }) } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({ offset: vi.fn().mockReturnValue({ orderBy: vi.fn().mockResolvedValue(rows) }) })
              })
            })
          } as any)
          .mockReturnValueOnce(mockSiteDeviceCounts([]))
          .mockReturnValueOnce(mockSiteDeviceCounts([]))
          .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where: orgWhere }) } as any);
        return orgWhere;
      };

      it('carries orgName per row from one lookup over the distinct org ids', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_A, ORG_B] });
        const orgWhere = mockCrossOrgPage(
          [{ id: 'site-a1', orgId: ORG_A }, { id: 'site-a2', orgId: ORG_A }, { id: 'site-b1', orgId: ORG_B }],
          [{ id: ORG_A, name: 'Alpha' }, { id: ORG_B, name: 'Bravo' }],
        );

        const res = await app.request('/orgs/sites');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((s: { id: string; orgName: string }) => [s.id, s.orgName])).toEqual([
          ['site-a1', 'Alpha'],
          ['site-a2', 'Alpha'],
          ['site-b1', 'Bravo'],
        ]);
        // One query for the page, never one per row; deduplicated org ids.
        expect(orgWhere).toHaveBeenCalledTimes(1);
        expect(db.select).toHaveBeenCalledTimes(5);
        expect(inArray).toHaveBeenCalledWith(organizations.id, [ORG_A, ORG_B]);
      });

      it('keeps the allowedSiteIds narrowing on the cross-org listing', async () => {
        setAuthContext({
          scope: 'partner',
          partnerId: 'partner-123',
          accessibleOrgIds: [ORG_A, ORG_B],
          allowedSiteIds: ['site-a1'],
        });
        mockCrossOrgPage([{ id: 'site-a1', orgId: ORG_A }], [{ id: ORG_A, name: 'Alpha' }]);

        const res = await app.request('/orgs/sites');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([
          expect.objectContaining({ id: 'site-a1', orgId: ORG_A, orgName: 'Alpha' }),
        ]);
        expect(inArray).toHaveBeenCalledWith(sites.id, ['site-a1']);
        // The web asks such a user for a site when they create a device group.
        expect(body.limitedToSites).toBe(true);
      });

      it('says that a user without any site is limited to sites, and says nothing for an unconfined one', async () => {
        const read = async (allowedSiteIds?: string[]) => {
          setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_A], allowedSiteIds });
          return (await (await app.request('/orgs/sites')).json()) as Record<string, unknown>;
        };
        expect(await read([])).toMatchObject({ data: [], limitedToSites: true });
        mockCrossOrgPage([{ id: 'site-a1', orgId: ORG_A }], [{ id: ORG_A, name: 'Alpha' }]);
        expect(await read()).not.toHaveProperty('limitedToSites');
      });

      it('scopes an org-scoped caller to its own org and still names it', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG_A });
        mockCrossOrgPage([{ id: 'site-a1', orgId: ORG_A }], [{ id: ORG_A, name: 'Alpha' }]);

        const res = await app.request('/orgs/sites');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([expect.objectContaining({ id: 'site-a1', orgName: 'Alpha' })]);
        expect(eq).toHaveBeenCalledWith(sites.orgId, ORG_A);
        expect(inArray).not.toHaveBeenCalledWith(sites.orgId, expect.anything());
      });

      it('falls back to a null orgName when the lookup cannot see the org', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_A] });
        mockCrossOrgPage([{ id: 'site-a1', orgId: ORG_A }], []);

        const res = await app.request('/orgs/sites');

        expect(res.status).toBe(200);
        expect((await res.json()).data[0]).toMatchObject({ id: 'site-a1', orgName: null });
      });

      it('adds no lookup to an org-filtered listing (the hot path)', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG_A });
        mockSitesPage();

        const res = await app.request(`/orgs/sites?organizationId=${ORG_A}`);

        expect(res.status).toBe(200);
        expect('orgName' in (await res.json()).data[0]).toBe(false);
        // count, page, device counts, removed counts — no org-name query.
        expect(db.select).toHaveBeenCalledTimes(4);
      });
    });
  });

  describe('POST /orgs/sites/:id/location mount', () => {
    it('is reachable under /orgs and sits behind authMiddleware (401 when unauthenticated)', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any) => c.json({ error: 'Unauthorized' }, 401));
      const res = await app.request('/orgs/sites/33333333-3333-4333-8333-333333333333/location', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ latitude: 1, longitude: 2 })
      });
      expect(res.status).toBe(401);
    });
  });

  describe('POST /orgs/sites location columns', () => {
    it('strips latitude/longitude from a create body (no unstamped pin)', async () => {
      setAuthContext({ scope: 'system' });
      const values = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'site-new', name: 'N' }]) });
      vi.mocked(db.insert).mockReturnValue({ values } as any);
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: '11111111-1111-1111-1111-111111111111', partnerId: 'partner-123' }])
          })
        })
      } as any);
      await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orgId: '11111111-1111-1111-1111-111111111111', name: 'N', latitude: 1, longitude: 2, geofenceRadiusM: 100 })
      });
      expect(values).toHaveBeenCalled();
      for (const call of values.mock.calls as any[][]) {
        expect(call[0]).not.toHaveProperty('latitude');
        expect(call[0]).not.toHaveProperty('longitude');
        expect(call[0]).not.toHaveProperty('geofenceRadiusM');
      }
    });
  });

  describe('POST /orgs/sites', () => {
    it('should create a site', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', name: 'HQ' }])
        })
      } as any);

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'HQ',
          timezone: 'UTC'
        })
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('55555555-5555-4555-8555-555555555555');
    });

    it('should deny access when org scope does not match', async () => {
      setAuthContext({ scope: 'organization', orgId: '22222222-2222-2222-2222-222222222222' });

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'HQ'
        })
      });

      expect(res.status).toBe(403);
    });

    it('accepts a name-only POST (no address, no contact, no timezone)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'site-2', name: 'Remote-LA' }])
        })
      } as any);

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'Remote-LA'
        })
      });

      expect(res.status).toBe(201);
    });

    it('rejects an invalid IANA timezone', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'Mars-HQ',
          timezone: 'Mars/Olympus_Mons'
        })
      });

      expect(res.status).toBe(400);
    });

    it('rejects an invalid contact email format', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'HQ',
          contact: { email: 'not-an-email' }
        })
      });

      expect(res.status).toBe(400);
    });

    it('accepts a phone-only contact (no email)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            { id: 'site-3', orgId: '11111111-1111-1111-1111-111111111111', name: 'Site C' }
          ])
        })
      } as any);
      // A site created WITH a contact now mirrors it into `contacts`, which
      // reads the existing primary first. Earlier tests leave a narrower select
      // chain on the shared mock, so re-declare one that reaches .limit().
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          // Also awaited bare: the legacy-role adapter reads `contact_roles`.
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), { limit: vi.fn().mockResolvedValue([]) }))
        })
      } as any);

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'Site C',
          contact: { phone: '555-1212' }
        })
      });

      expect(res.status).toBe(201);
    });

    it('accepts a contact with empty-string email (form sends empty for absent)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            { id: 'site-4', orgId: '11111111-1111-1111-1111-111111111111', name: 'Site D' }
          ])
        })
      } as any);
      // See the phone-only test above: the contact mirror reads before writing.
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          // Also awaited bare: the legacy-role adapter reads `contact_roles`.
          where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), { limit: vi.fn().mockResolvedValue([]) }))
        })
      } as any);

      const res = await app.request('/orgs/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orgId: '11111111-1111-1111-1111-111111111111',
          name: 'Site D',
          contact: { name: 'Ops', email: '', phone: '+1 555 1212' }
        })
      });

      expect(res.status).toBe(201);
    });
  });

  describe('GET /orgs/sites/:id', () => {
    const siteRow = {
      id: '55555555-5555-4555-8555-555555555555',
      name: 'HQ',
      orgId: '11111111-1111-1111-1111-111111111111'
    };
    const mockSiteLookup = () => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([siteRow])
        })
      })
    }) as any;

    it('returns 404 for a malformed id without touching the database', async () => {
      const res = await app.request('/orgs/sites/not-a-uuid');
      expect(res.status).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('should return a site', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSiteLookup())
        .mockReturnValue(mockSiteDeviceCounts([]));

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe('55555555-5555-4555-8555-555555555555');
    });

    // #9792: the dashboard-style "View all devices" link on the site page
    // needs the same count the Sites list shows, from the same helper.
    it('returns deviceCount and removedDeviceCount like the list route', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSiteLookup())
        .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '55555555-5555-4555-8555-555555555555', count: 7 }]))
        .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '55555555-5555-4555-8555-555555555555', count: 2 }]));

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ id: '55555555-5555-4555-8555-555555555555', deviceCount: 7, removedDeviceCount: 2 });
    });

    it('defaults deviceCount to 0 for a site with no devices', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSiteLookup())
        .mockReturnValue(mockSiteDeviceCounts([]));

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555');

      const body = await res.json();
      expect(body.deviceCount).toBe(0);
      expect(body.removedDeviceCount).toBe(0);
    });

    it('count predicate excludes decommissioned devices (same predicate as the list)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      let countWhere: SQL | undefined;
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSiteLookup())
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((condition: SQL) => {
              countWhere = condition;
              return { groupBy: vi.fn().mockResolvedValue([{ siteId: '55555555-5555-4555-8555-555555555555', count: 4 }]) };
            })
          })
        } as any)
        .mockReturnValue(mockSiteDeviceCounts([]));

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555');

      expect(res.status).toBe(200);
      const compiled = new PgDialect().sqlToQuery(countWhere as SQL);
      expect(compiled.sql).toContain('<>');
      expect(compiled.params).toContain('decommissioned');
      expect(compiled.params).toContainEqual({ __column: 'devices.status' });
    });

    it('should return 404 when site not found', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/88888888-8888-4888-8888-888888888888');

      expect(res.status).toBe(404);
    });

    it('should return 403 when access is denied', async () => {
      setAuthContext({ scope: 'organization', orgId: '22222222-2222-2222-2222-222222222222' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '55555555-5555-4555-8555-555555555555',
              orgId: '11111111-1111-1111-1111-111111111111'
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555');

      expect(res.status).toBe(403);
    });
  });

  describe('PATCH /orgs/sites/:id', () => {
    it('returns 404 for a malformed id without touching the database', async () => {
      const res = await app.request('/orgs/sites/not-a-uuid', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'x' })
      });
      expect(res.status).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('should reject empty updates', async () => {
      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });

      expect(res.status).toBe(400);
    });

    it('should return 404 when site not found', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/88888888-8888-4888-8888-888888888888', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 when access is denied', async () => {
      setAuthContext({ scope: 'organization', orgId: '22222222-2222-2222-2222-222222222222' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '55555555-5555-4555-8555-555555555555',
              orgId: '11111111-1111-1111-1111-111111111111'
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(403);
    });

    it('should update a site', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '55555555-5555-4555-8555-555555555555',
              orgId: '11111111-1111-1111-1111-111111111111'
            }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', name: 'Updated' }])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe('Updated');
    });

    describe('location fields', () => {
      const ORG_ID = '11111111-1111-1111-1111-111111111111';
      const patchSite = (body: unknown) => app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const arrange = () => {
        setAuthContext({ scope: 'organization', orgId: ORG_ID });
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', orgId: ORG_ID }])
            })
          })
        } as any);
        const set = vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', name: 'S' }])
          })
        });
        vi.mocked(db.update).mockReturnValue({ set } as any);
        return set;
      };

      it('stamps location_source=manual when lat/lng are set', async () => {
        const set = arrange();
        const res = await patchSite({ latitude: 40.5, longitude: -75.5, geofenceRadiusM: 300 });
        expect(res.status).toBe(200);
        const written = (set.mock.calls[0] as any[])[0];
        expect(written).toMatchObject({
          latitude: 40.5, longitude: -75.5, geofenceRadiusM: 300,
          locationSource: 'manual', locationSetBy: 'user-123'
        });
        expect(written.locationSetAt).toBeInstanceOf(Date);
      });

      it('clearing lat+lng nulls source/setBy/setAt', async () => {
        const set = arrange();
        const res = await patchSite({ latitude: null, longitude: null });
        expect(res.status).toBe(200);
        expect((set.mock.calls[0] as any[])[0]).toMatchObject({
          latitude: null, longitude: null,
          locationSource: null, locationSetBy: null, locationSetAt: null
        });
      });

      it('does not stamp location columns on an unrelated edit', async () => {
        const set = arrange();
        await patchSite({ name: 'Renamed' });
        const written = (set.mock.calls[0] as any[])[0];
        expect('locationSource' in written).toBe(false);
        expect('latitude' in written).toBe(false);
      });

      it('400 when only latitude is sent', async () => {
        const set = arrange();
        expect((await patchSite({ latitude: 40 })).status).toBe(400);
        expect(set).not.toHaveBeenCalled();
      });

      it('400 on out-of-range coordinates', async () => {
        arrange();
        expect((await patchSite({ latitude: 95, longitude: 0 })).status).toBe(400);
      });
    });

    it('rejects an invalid IANA timezone on update', async () => {
      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone: 'Mars/Olympus_Mons' })
      });

      expect(res.status).toBe(400);
    });
  });

  describe('DELETE /orgs/sites/:id', () => {
    it('returns 404 for a malformed id without touching the database', async () => {
      const res = await app.request('/orgs/sites/not-a-uuid', { method: 'DELETE' });
      expect(res.status).toBe(404);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('should return 404 when site not found', async () => {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/88888888-8888-4888-8888-888888888888', {
        method: 'DELETE'
      });

      expect(res.status).toBe(404);
    });

    it('should return 403 when access is denied', async () => {
      setAuthContext({ scope: 'organization', orgId: '22222222-2222-2222-2222-222222222222' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '55555555-5555-4555-8555-555555555555',
              orgId: '11111111-1111-1111-1111-111111111111'
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'DELETE'
      });

      expect(res.status).toBe(403);
    });

    it('should delete a site', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: '55555555-5555-4555-8555-555555555555',
              orgId: '11111111-1111-1111-1111-111111111111'
            }])
          })
        })
      } as any);
      // Earlier suites install a persistent transaction double without
      // delete; route this one through the db mock.
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(siteDeleteTxOver(db)));

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
        method: 'DELETE'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      // The site's owned topology alerts are removed first, under its row lock.
      expect(lockSiteForDelete).toHaveBeenCalledWith(expect.anything(), '55555555-5555-4555-8555-555555555555');
      expect(deleteSiteOwnedTopologyAlerts).toHaveBeenCalledWith(expect.anything(), '11111111-1111-1111-1111-111111111111', '55555555-5555-4555-8555-555555555555');
    });

    // #7471 — devices.site_id is NO ACTION; removed (decommissioned) rows keep
    // their site, so the delete used to 500 on 23503 while the list showed 0.
    describe.each([
      { name: 'only removed devices', row: { removed: 2, other: 0 }, msg: /2 removed devices.*permanently deleted/ },
      { name: 'only active devices', row: { removed: 0, other: 1 }, msg: /1 device still assigned/ },
      { name: 'removed and active devices', row: { removed: 3, other: 2 }, msg: /2 devices still assigned.* and 3 removed devices/ },
    ])('site still referenced by devices ($name)', ({ row, msg }) => {
      it('returns 409 SITE_HAS_DEVICES and never deletes the site', async () => {
        setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', orgId: '11111111-1111-1111-1111-111111111111' }])
            })
          })
        } as any);
        const txDelete = vi.fn(() => ({ where: vi.fn(() => Promise.resolve()) }));
        const txSelect = vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([row])) })) }));
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({
          ...siteDeleteTxOver(db),
          select: txSelect,
          delete: txDelete,
        }));

        const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', { method: 'DELETE' });

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.code).toBe('SITE_HAS_DEVICES');
        expect(body.error).toMatch(msg);
        expect(body.removedDeviceCount).toBe(row.removed);
        expect(txDelete).not.toHaveBeenCalled();
        // The removed/other split must hinge on status = 'decommissioned' (the
        // mocked schema renders columns blank, so assert on operator + params).
        const projection = (txSelect.mock.calls[0] as unknown as [Record<string, SQL>])[0];
        const removedSql = new PgDialect().sqlToQuery(projection.removed!);
        const otherSql = new PgDialect().sqlToQuery(projection.other!);
        expect(removedSql.sql).toMatch(/filter \(where .* = 'decommissioned'\)/);
        expect(otherSql.sql).toMatch(/filter \(where .* <> 'decommissioned'\)/);
        expect(removedSql.params).toContainEqual({ __column: 'devices.status' });
        expect(otherSql.params).toContainEqual({ __column: 'devices.status' });
      });
    });

    it('deletes when the guard reports zero devices (explicit zero row)', async () => {
      setAuthContext({ scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', orgId: '11111111-1111-1111-1111-111111111111' }])
          })
        })
      } as any);
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({
        ...siteDeleteTxOver(db),
        select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([{ removed: 0, other: 0 }])) })) })),
        delete: vi.fn(() => ({ where: vi.fn(() => Object.assign(Promise.resolve(), { returning: vi.fn(() => Promise.resolve([])) })) })),
      }));

      const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', { method: 'DELETE' });

      expect(res.status).toBe(200);
    });
  });

  // Per-user site confinement (allowedSiteIds). A site-confined org user must
  // not be able to read, rename, or delete sibling sites in the same org, nor
  // enumerate them. The org-axis ensureOrgAccess check passes for all sites in
  // the user's org, so the site-axis check is the only defense (RLS is
  // org-axis only for `sites`). F1 — broken access control, intra-org.
  describe('site-scope confinement (allowedSiteIds)', () => {
    const ORG = '11111111-1111-1111-1111-111111111111';
    // 77777777-7777-4777-8777-777777777777 belongs to the same org as the user but is NOT in allowedSiteIds.
    const siblingSiteRow = (id: string) => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id, name: 'Sibling', orgId: ORG }])
        })
      })
    });

    describe('GET /orgs/sites/:id', () => {
      it('denies a site-confined user reading a sibling site (77777777-7777-4777-8777-777777777777) with 403', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('77777777-7777-4777-8777-777777777777') as any);

        const res = await app.request('/orgs/sites/77777777-7777-4777-8777-777777777777');

        expect(res.status).toBe(403);
      });

      it('allows a site-confined user reading their own site (66666666-6666-4666-8666-666666666666)', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        vi.mocked(db.select)
          .mockReturnValueOnce(siblingSiteRow('66666666-6666-4666-8666-666666666666') as any)
          .mockReturnValue(mockSiteDeviceCounts([]));

        const res = await app.request('/orgs/sites/66666666-6666-4666-8666-666666666666');

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.id).toBe('66666666-6666-4666-8666-666666666666');
      });

      it('allows an unconfined user (allowedSiteIds undefined) to read any sibling site', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG });
        vi.mocked(db.select)
          .mockReturnValueOnce(siblingSiteRow('77777777-7777-4777-8777-777777777777') as any)
          .mockReturnValue(mockSiteDeviceCounts([]));

        const res = await app.request('/orgs/sites/77777777-7777-4777-8777-777777777777');

        expect(res.status).toBe(200);
      });
    });

    describe('PATCH /orgs/sites/:id', () => {
      it('denies a site-confined user renaming a sibling site (77777777-7777-4777-8777-777777777777) with 403', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('77777777-7777-4777-8777-777777777777') as any);
        const updateSpy = vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: '77777777-7777-4777-8777-777777777777', name: 'Pwned' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/sites/77777777-7777-4777-8777-777777777777', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Pwned' })
        });

        expect(res.status).toBe(403);
        expect(updateSpy).not.toHaveBeenCalled();
      });

      it('allows a site-confined user renaming their own site (66666666-6666-4666-8666-666666666666)', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('66666666-6666-4666-8666-666666666666') as any);
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: '66666666-6666-4666-8666-666666666666', name: 'Renamed' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/sites/66666666-6666-4666-8666-666666666666', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed' })
        });

        expect(res.status).toBe(200);
      });

      it('allows an unconfined user to rename any sibling site', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('77777777-7777-4777-8777-777777777777') as any);
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: '77777777-7777-4777-8777-777777777777', name: 'Renamed' }])
            })
          })
        } as any);

        const res = await app.request('/orgs/sites/77777777-7777-4777-8777-777777777777', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Renamed' })
        });

        expect(res.status).toBe(200);
      });
    });

    describe('DELETE /orgs/sites/:id', () => {
      it('denies a site-confined user hard-deleting a sibling site (77777777-7777-4777-8777-777777777777) with 403', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('77777777-7777-4777-8777-777777777777') as any);
        const deleteSpy = vi.mocked(db.delete).mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        } as any);
 vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(siteDeleteTxOver(db)));

        const res = await app.request('/orgs/sites/77777777-7777-4777-8777-777777777777', { method: 'DELETE' });

        expect(res.status).toBe(403);
        expect(deleteSpy).not.toHaveBeenCalled();
      });

      it('allows a site-confined user deleting their own site (66666666-6666-4666-8666-666666666666)', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('66666666-6666-4666-8666-666666666666') as any);
        vi.mocked(db.delete).mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        } as any);
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(siteDeleteTxOver(db)));

        const res = await app.request('/orgs/sites/66666666-6666-4666-8666-666666666666', { method: 'DELETE' });

        expect(res.status).toBe(200);
      });

      it('allows an unconfined user to delete any sibling site', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG });
        vi.mocked(db.select).mockReturnValue(siblingSiteRow('77777777-7777-4777-8777-777777777777') as any);
        vi.mocked(db.delete).mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined)
        } as any);
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn(siteDeleteTxOver(db)));

        const res = await app.request('/orgs/sites/77777777-7777-4777-8777-777777777777', { method: 'DELETE' });

        expect(res.status).toBe(200);
      });
    });

    describe('GET /orgs/sites (list)', () => {
      // The list also runs a 4th grouped query for removedDeviceCount (#7471);
      // default it to "no removed devices" so count/page mocks stay focused.
      beforeEach(() => {
        vi.mocked(db.select).mockReturnValue(mockSiteDeviceCounts([]));
      });

      it('returns an empty page without querying when allowedSiteIds is empty', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: [] });

        const res = await app.request(`/orgs/sites?orgId=${ORG}`);

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([]);
        expect(body.pagination.total).toBe(0);
        expect(db.select).not.toHaveBeenCalled();
      });

      it('restricts the list to allowed sites for a confined user (only 66666666-6666-4666-8666-666666666666)', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG, allowedSiteIds: ['66666666-6666-4666-8666-666666666666'] });
        // The handler must intersect the org filter with inArray(sites.id,
        // allowedSiteIds); the mocked DB echoes back only what an
        // allowlist-filtered query would: 66666666-6666-4666-8666-666666666666, never 77777777-7777-4777-8777-777777777777.
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 1 }])
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({
                    orderBy: vi.fn().mockResolvedValue([{ id: '66666666-6666-4666-8666-666666666666' }])
                  })
                })
              })
            })
          } as any)
          .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '66666666-6666-4666-8666-666666666666', count: 3 }]));

        const res = await app.request(`/orgs/sites?orgId=${ORG}`);

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([{ id: '66666666-6666-4666-8666-666666666666', deviceCount: 3, removedDeviceCount: 0 }]);
        expect(body.data.map((s: { id: string }) => s.id)).not.toContain('77777777-7777-4777-8777-777777777777');
        // Meaningful assertion: the handler must have intersected the query with
        // inArray(sites.id, allowedSiteIds). This fails if the intersection in
        // orgs.ts is removed (mocked DB would echo 66666666-6666-4666-8666-666666666666 regardless otherwise).
        expect(inArray).toHaveBeenCalledWith(sites.id, ['66666666-6666-4666-8666-666666666666']);
      });

      it('does not restrict the list for an unconfined user (allowedSiteIds undefined)', async () => {
        setAuthContext({ scope: 'organization', orgId: ORG });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 2 }])
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({
                    orderBy: vi.fn().mockResolvedValue([{ id: '66666666-6666-4666-8666-666666666666' }, { id: '77777777-7777-4777-8777-777777777777' }])
                  })
                })
              })
            })
          } as any)
          .mockReturnValueOnce(mockSiteDeviceCounts([{ siteId: '66666666-6666-4666-8666-666666666666', count: 1 }]));

        const res = await app.request(`/orgs/sites?orgId=${ORG}`);

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toHaveLength(2);
        // 66666666-6666-4666-8666-666666666666 has a device count; 77777777-7777-4777-8777-777777777777 (no devices) defaults to 0.
        expect(body.data.find((s: { id: string }) => s.id === '66666666-6666-4666-8666-666666666666').deviceCount).toBe(1);
        expect(body.data.find((s: { id: string }) => s.id === '77777777-7777-4777-8777-777777777777').deviceCount).toBe(0);
      });

      it('skips the device-count query when the site page is empty (#1790 guard)', async () => {
        // The org is accessible and the count/page queries run, but the page
        // comes back empty (e.g. an org with no sites). The handler's
        // `siteIds.length > 0` guard must skip the device-count query rather
        // than issue a malformed `site_id IN ()`. Only TWO db.select calls
        // (count + page) should happen — never a third.
        setAuthContext({ scope: 'organization', orgId: ORG });
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockResolvedValue([{ count: 0 }])
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockReturnValue({
                    orderBy: vi.fn().mockResolvedValue([])
                  })
                })
              })
            })
          } as any);

        const res = await app.request(`/orgs/sites?orgId=${ORG}`);

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([]);
        // Exactly two selects: the device-count query was skipped for the empty page.
        expect(db.select).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('GET /orgs/partners/me', () => {
    it('returns partner details for a partner-scoped user', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'Acme MSP', settings: {} }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe('partner-123');
      expect(body.name).toBe('Acme MSP');
    });

    describe('wispEnabled (Wisp W03 web gate — computed, not a column)', () => {
      const mockPartnerRow = () => vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'Acme MSP', settings: {} }])
          })
        })
      } as any);
      afterEach(() => { vi.unstubAllEnvs(); });

      it('is false by default (flags unset)', async () => {
        vi.stubEnv('IS_HOSTED', '');
        vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', '');
        vi.stubEnv('BREEZE_WISP_ENABLED', '');
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockPartnerRow();
        const body = await (await app.request('/orgs/partners/me')).json();
        expect(body.wispEnabled).toBe(false);
      });

      it('is true when wispEnabled() is (hosted + AI agents + Wisp flags), and is never selected from the table', async () => {
        vi.stubEnv('IS_HOSTED', 'true');
        vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
        vi.stubEnv('BREEZE_WISP_ENABLED', 'true');
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        mockPartnerRow();
        const body = await (await app.request('/orgs/partners/me')).json();
        expect(body.wispEnabled).toBe(true);
        const projection = vi.mocked(db.select).mock.calls[0]?.[0] as Record<string, unknown>;
        expect(Object.keys(projection)).not.toContain('wispEnabled');
      });
    });

    it('returns 404 when the partner record is not found (soft-deleted)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me');

      expect(res.status).toBe(404);
    });

    it('selects an explicit column projection that excludes internal metadata columns', async () => {
      // Serialization hygiene: the handler must pass an explicit column map to
      // db.select() so internal columns (signup attribution, Stripe linkage,
      // MCP-origin metadata, ssoConfig) never reach partner-scoped tokens —
      // and a future column added to the schema does not auto-appear in the
      // response. The db is mocked, so the enforcing assertion here is the
      // projection object the handler hands to select(), not the mocked body.
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      let selectedColumns: Record<string, unknown> | undefined;
      vi.mocked(db.select).mockImplementationOnce(((columns: Record<string, unknown>) => {
        selectedColumns = columns;
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{
                id: 'partner-123', name: 'Acme MSP', slug: 'acme', settings: {}, invoiceDeviceAppendix: true,
              }])
            })
          })
        };
      }) as any);

      const res = await app.request('/orgs/partners/me');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        id: 'partner-123', name: 'Acme MSP', slug: 'acme', invoiceDeviceAppendix: true,
      });

      expect(selectedColumns).toBeDefined();
      const keys = Object.keys(selectedColumns!);
      for (const expected of [
        'id', 'name', 'slug', 'type', 'plan', 'status', 'timezone', 'settings',
        'billingEmail', 'emailSignature', 'inboundLocalPart', 'currencyCode',
        'defaultTaxRate', 'invoiceNumberPrefix', 'invoiceTermsDays', 'invoiceFooter',
        'billingCompanyName', 'billingPhone', 'billingWebsite',
        'billingAddressLine1', 'billingAddressLine2', 'billingAddressCity',
        'billingAddressRegion', 'billingAddressPostalCode', 'billingAddressCountry',
        'billingTermsAndConditions', 'defaultMarkupPercent', 'autoTaxHardware',
        'invoiceDeviceAppendix', 'autoEmailInvoiceOnQuoteAccept', 'notifyCustomerOnBehalfAcceptance',
        'catalogAiStyle', 'aiForOfficeEnabled', 'createdAt', 'updatedAt',
      ]) {
        expect(keys).toContain(expected);
      }
      for (const internal of [
        'signupIp', 'signupUserAgent', 'mcpOrigin', 'mcpOriginIp', 'mcpOriginUserAgent',
        'emailVerifiedAt', 'paymentMethodAttachedAt', 'stripeCustomerId', 'ssoConfig', 'deletedAt',
        // Billing identity snapshot (written by the billing service, read by
        // the abuse sweep). Cardholder name and card fingerprint must never be
        // served to a partner-scoped token.
        'billingCardholderName', 'billingCardCountry', 'billingCardFingerprint',
        'billingDistinctPaymentMethods', 'billingFailedAttempts',
        'billingPaymentMethodsFirstSeenAt', 'billingPaymentMethodsLastSeenAt',
        'billingIdentitySyncedAt', 'billingSubscriptionStatus',
      ]) {
        expect(keys).not.toContain(internal);
      }
    });

    // #5075 W04 — Service Management mode surfaces on the partner settings
    // read so the web settings card can render the current mode + bound PSA
    // connection.
    it('includes serviceManagementMode and serviceManagementPsaConnectionId', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // mockReturnValueOnce (not the persistent mockReturnValue the two tests
      // above use): this describe's siblings prove that a persistent stub set
      // here bleeds into later, unrelated db.select() calls in this file —
      // vi.clearAllMocks() (beforeEach) clears call history but NOT a
      // programmed mockReturnValue — and flipped an unrelated, otherwise-
      // unmocked test 400 waiting on Postgres returning no rows into a 200.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'partner-123',
              name: 'Acme MSP',
              settings: {},
              serviceManagementMode: 'native',
              serviceManagementPsaConnectionId: null,
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/orgs/partners/me');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.serviceManagementMode).toBe('native');
      expect(body.serviceManagementPsaConnectionId).toBeNull();
    });
  });

  describe('GET /partners/me/ip-allowlist/status', () => {
    async function getStatus() {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      return app.request('/orgs/partners/me/ip-allowlist/status');
    }

    it('reports the current trusted IP and active=false when not enforced', async () => {
      vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue('203.0.113.10');
      vi.mocked(readPartnerAllowlist).mockResolvedValueOnce([]);

      const res = await getStatus();

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        currentIp: '203.0.113.10',
        proxyTrustOk: true,
        enforced: false,
        active: false,
      });
    });

    it('reports active=true when an allowlist is set and the IP is trusted', async () => {
      vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue('203.0.113.10');
      vi.mocked(readPartnerAllowlist).mockResolvedValueOnce(['203.0.113.0/24']);

      const res = await getStatus();

      expect(await res.json()).toMatchObject({ enforced: true, proxyTrustOk: true, active: true });
    });
  });

  describe('PATCH /orgs/partners/me', () => {
    it.each([
      ['selected', ['org-1']],
      ['none', []],
      [null, []],
      [undefined, []],
    ] as const)(
      'rejects partnerOrgAccess=%s before any partner-global side effect',
      async (partnerOrgAccess, accessibleOrgIds) => {
        setAuthContext({
          scope: 'partner',
          partnerOrgAccess,
          accessibleOrgIds: [...accessibleOrgIds],
        });

        const res = await app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { security: { requireMfa: false } } }),
        });

        expect(res.status).toBe(403);
        expect(db.select).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
        expect(clearPartnerScopePolicyCache).not.toHaveBeenCalled();
        expect(clearPartnerAllowlistCache).not.toHaveBeenCalled();
        expect(enqueueAiBudgetEvaluationForPartner).not.toHaveBeenCalled();
        expect(writeRouteAudit).not.toHaveBeenCalled();
      },
    );

    it('allows full-partner authority to update a partner-global security control', async () => {
      setAuthContext({ scope: 'partner', partnerOrgAccess: 'all' });
      const currentPartner = {
        id: 'partner-123',
        name: 'Acme MSP',
        settings: { security: { requireMfa: true, maxSessions: 4 } },
      };
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([currentPartner]),
            }),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ id: 'org-1' }]),
              }),
            }),
          }),
        } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              ...currentPartner,
              settings: { security: { requireMfa: false, maxSessions: 4 } },
            }]),
          }),
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { security: { requireMfa: false } } }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        settings: { security: { requireMfa: false, maxSessions: 4 } },
      });
      expect(db.update).toHaveBeenCalledTimes(1);
      expect(clearPartnerScopePolicyCache).toHaveBeenCalledWith('partner-123');
      expect(clearPartnerAllowlistCache).toHaveBeenCalledWith('partner-123');
      expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        action: 'partner.settings.update',
        resourceId: 'partner-123',
      }));
    });

    it.each(['pt-BR', 'es-419', 'fr-FR', 'fr-CA', 'de-DE', 'it-IT', 'tr-TR'] as const)(
      'accepts %s as the partner default language',
      async (language) => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([currentPartner]),
              }),
            }),
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue([{ id: 'org-1' }]),
                }),
              }),
            }),
          } as any);
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                ...currentPartner,
                settings: { language },
              }]),
            }),
          }),
        } as any);

        const res = await app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { language } }),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ settings: { language } });
      },
    );

    it('rejects an unsupported partner default language', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { language: 'fr' } }),
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('passes an explicit column projection to .returning() that excludes internal metadata columns', async () => {
      // Same serialization-hygiene contract as GET /partners/me: the updated
      // row is echoed back to a partner-scoped token, so the .returning()
      // clause must be an explicit projection — never the whole partners row.
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      let returningColumns: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation((columns: Record<string, unknown>) => {
              returningColumns = columns;
              return Promise.resolve([{ ...currentPartner, name: 'Acme Managed Services' }]);
            }),
          }),
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Managed Services' }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: 'partner-123', name: 'Acme Managed Services' });

      expect(returningColumns).toBeDefined();
      const keys = Object.keys(returningColumns!);
      for (const expected of ['id', 'name', 'slug', 'status', 'settings', 'billingEmail', 'emailSignature', 'updatedAt']) {
        expect(keys).toContain(expected);
      }
      for (const internal of [
        'signupIp', 'signupUserAgent', 'mcpOrigin', 'mcpOriginIp', 'mcpOriginUserAgent',
        'emailVerifiedAt', 'paymentMethodAttachedAt', 'stripeCustomerId', 'ssoConfig', 'deletedAt',
        // Billing identity snapshot (written by the billing service, read by
        // the abuse sweep). Cardholder name and card fingerprint must never be
        // served to a partner-scoped token.
        'billingCardholderName', 'billingCardCountry', 'billingCardFingerprint',
        'billingDistinctPaymentMethods', 'billingFailedAttempts',
        'billingPaymentMethodsFirstSeenAt', 'billingPaymentMethodsLastSeenAt',
        'billingIdentitySyncedAt', 'billingSubscriptionStatus',
      ]) {
        expect(keys).not.toContain(internal);
      }
    });

    it('rejects a logoUrl exceeding 400 KB', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            branding: {
              logoUrl: 'data:image/png;base64,' + 'A'.repeat(400_001)
            }
          }
        })
      });

      expect(res.status).toBe(400);
    });

    // finding #2b: assertNotLocked (services/effectiveSettings.ts) compares with
    // isDeepStrictEqual, which is array-order-sensitive. PUT /ai/budget already
    // normalises alertThresholdPercents before persisting; this partner-scoped
    // aiBudgets write path (the partner-wide equivalent) must do the same so a
    // legitimate no-op resubmit in a different array order isn't stored
    // differently from what was actually enforced.
    // #6476 — the partner-wide multiplier obeys the same 1–10 bound as the org
    // PUT: it can only raise per-tool limits, never lower or remove them.
    it.each([0, 11, 1.5])('rejects aiBudgets.toolRateLimitMultiplier %s', async (m) => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { aiBudgets: { toolRateLimitMultiplier: m } } }),
      });
      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('persists a valid aiBudgets.toolRateLimitMultiplier', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      let persistedSettings: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((data: Record<string, unknown>) => {
          persistedSettings = data.settings as Record<string, unknown>;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: persistedSettings }]),
            }),
          };
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { aiBudgets: { toolRateLimitMultiplier: 4 } } }),
      });

      expect(res.status).toBe(200);
      expect(persistedSettings?.aiBudgets).toMatchObject({ toolRateLimitMultiplier: 4 });
    });

    // #9666: the partner AI Budgets tab clears "AI for all organizations" by
    // leaving `enabled` out of the block. That only unlocks the orgs because
    // this route replaces `aiBudgets` wholesale; a deep merge here would keep
    // a stored `enabled:false` and leave AI off for every org.
    it('replaces the stored aiBudgets block, so an omitted enabled is cleared', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = {
        id: 'partner-123',
        name: 'Acme MSP',
        settings: { aiBudgets: { enabled: false, monthlyBudgetCents: 100 } },
      };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      let persistedSettings: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((data: Record<string, unknown>) => {
          persistedSettings = data.settings as Record<string, unknown>;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: persistedSettings }]),
            }),
          };
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { aiBudgets: { monthlyBudgetCents: 5000 } } }),
      });

      expect(res.status).toBe(200);
      expect(persistedSettings?.aiBudgets).toEqual({ monthlyBudgetCents: 5000 });
    });

    it('normalises aiBudgets.alertThresholdPercents before persisting', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      let persistedSettings: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((data: Record<string, unknown>) => {
          persistedSettings = data.settings as Record<string, unknown>;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: persistedSettings }]),
            }),
          };
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: { aiBudgets: { alertThresholdPercents: [95, 50, 50] } },
        }),
      });

      expect(res.status).toBe(200);
      expect(persistedSettings?.aiBudgets).toMatchObject({ alertThresholdPercents: [50, 95] });
    });

    // spec §4.2 #3: a partner-wide cap/rung change must be re-evaluated for
    // every org off-request, since the effective budget for orgs with no
    // org-level override changes the instant the partner-wide default does.
    it('enqueues a partner-wide budget re-evaluation when aiBudgets change (#4388)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: { aiBudgets: { monthlyBudgetCents: 5000 } } }]),
          }),
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { aiBudgets: { monthlyBudgetCents: 5000 } } }),
      });

      expect(res.status).toBe(200);
      expect(enqueueAiBudgetEvaluationForPartner).toHaveBeenCalledWith('partner-123');
    });

    // W02 minor 8: `!== undefined` fires the fleet-wide fan-out on every save
    // of the AI settings card, including the many that re-post an unchanged
    // aiBudgets block alongside an edit to some other field. The fan-out walks
    // EVERY org of the partner and evaluates each one, so a no-op resubmit is
    // real, avoidable load. Compare the value actually being persisted against
    // the previous one.
    it('does NOT enqueue when the submitted aiBudgets is deep-equal to the stored one (#4388 W02)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const storedAiBudgets = { monthlyBudgetCents: 5000, alertThresholdPercents: [50, 95] };
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: { aiBudgets: storedAiBudgets } };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        // Rungs resubmitted in a different order: normalisation makes this
        // byte-identical to what is already stored, so it is a true no-op.
        body: JSON.stringify({ settings: { aiBudgets: { monthlyBudgetCents: 5000, alertThresholdPercents: [95, 50] } } }),
      });

      expect(res.status).toBe(200);
      expect(enqueueAiBudgetEvaluationForPartner).not.toHaveBeenCalled();
    });

    // NOTE: `updatePartnerSettingsSchema`'s `aiBudgets` field is
    // `z.object({...}).optional()`, not `.nullable()` — an explicit
    // `{ aiBudgets: null }` is rejected by zValidator before the handler ever
    // runs (confirmed: zod's `invalid_type` on `null` for an optional object).
    // So the `!== undefined` check in the handler (rather than a truthy check)
    // is written to also cover a future null-clearing payload once the schema
    // allows one, but that scenario isn't reachable through this route today
    // and isn't exercised here — only the two reachable cases are.

    it('does NOT enqueue a partner-wide budget re-evaluation on a PATCH that does not touch aiBudgets', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...currentPartner, name: 'Acme Managed Services' }]),
          }),
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Acme Managed Services' }),
      });

      expect(res.status).toBe(200);
      expect(enqueueAiBudgetEvaluationForPartner).not.toHaveBeenCalled();
    });

    // issue #2124: a partner-locked pin can freeze every child org's fleet, so an
    // unknown version is rejected at save time (before the partner row is even
    // fetched). Default db.select resolves [] → no matching agent_versions row.
    it('rejects an unknown watchdog version pin on the partner defaults with 400', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: { defaults: { agentVersionPins: { watchdog: '9.9.9' } } }
        })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('9.9.9');
      expect(db.update).not.toHaveBeenCalled();
    });

    // issue #2776: the partner `defaults` Zod block has no `.passthrough()`, so
    // unlisted keys are silently stripped rather than rejected — a partner PATCH
    // would appear to succeed while discarding the values unless all three
    // enrollment fields are listed explicitly in the schema.
    it('persists partner enrollment defaults through PATCH /partners/me', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);
      // Capture the ACTUAL settings object the handler sends to db.update rather
      // than trusting a hardcoded mock return value — otherwise this test can't
      // distinguish "persisted" from "silently stripped by zod then echoed back
      // by the mock" (the exact trap this task calls out: the partner `defaults`
      // block has no `.passthrough()`).
      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                ...currentPartner,
                settings: data.settings,
              }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { defaults: {
          defaultEnrollmentTtlMinutes: 10080,
          maxEnrollmentLinkTtlMinutes: 43200,
        } } }),
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.settings.defaults.defaultEnrollmentTtlMinutes).toBe(10080);
      expect(capturedUpdateData.settings.defaults.maxEnrollmentLinkTtlMinutes).toBe(43200);
      const body = await res.json();
      expect(body.settings.defaults.defaultEnrollmentTtlMinutes).toBe(10080);
      expect(body.settings.defaults.maxEnrollmentLinkTtlMinutes).toBe(43200);
    });

    it('accepts a valid branding update within size limits', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              ...currentPartner,
              settings: { branding: { primaryColor: '#ff0000' } }
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: { branding: { primaryColor: '#ff0000' } }
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.settings.branding.primaryColor).toBe('#ff0000');
    });

    it('returns 404 when the partner record is not found during update', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' })
      });

      expect(res.status).toBe(404);
    });

    it('returns 404 when the partner is deleted between pre-flight check and update', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      // Pre-flight select succeeds, but the update returns no rows (race-deleted)
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' })
      });

      expect(res.status).toBe(404);
    });

    // #8973 W4 Gate B5: business hours moved to Ticketing → Priorities & SLAs
    // (business calendars). partnerSettingsSchema no longer reads or writes
    // settings.businessHours: a stale client's key is stripped, and the stored
    // blob (already imported into a calendar by 2027-01-03-160000) survives.
    describe('PATCH /partners/me — retired businessHours (Gate B5)', () => {
      const STORED = { preset: 'custom', custom: { mon: { start: '08:00', end: '16:00' } } };

      function mockStoredPartner() {
        const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: { timezone: 'UTC', businessHours: STORED } };
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([currentPartner]) })
            })
          } as any)
          .mockReturnValue({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
                limit: vi.fn().mockResolvedValue([])
              })
            })
          } as any);
        let captured: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            captured = data;
            return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ ...currentPartner, ...data }]) }) };
          })
        } as any);
        return () => captured;
      }

      it('a stale client still sending businessHours parses, the key is dropped, and the stored blob is kept', async () => {
        const updateData = mockStoredPartner();
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        const res = await app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { timezone: 'Europe/London', businessHours: { preset: '24/7' } } })
        });
        expect(res.status).toBe(200);
        expect(updateData().settings.timezone).toBe('Europe/London');
        // The incoming '24/7' never reaches the write; the stored value survives untouched.
        expect(updateData().settings.businessHours).toEqual(STORED);
      });

      it('accepts a malformed legacy businessHours shape without a 400 (it is no longer validated)', async () => {
        const updateData = mockStoredPartner();
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        const res = await app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { timezone: 'UTC', businessHours: { preset: 'not-a-preset' } } })
        });
        expect(res.status).toBe(200);
        expect(updateData().settings.businessHours).toEqual(STORED);
      });
    });

    describe('PATCH /partners/me — inboundLocalPart', () => {
      function mockCurrentPartnerSelect() {
        const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([currentPartner])
              })
            })
          } as any)
          .mockReturnValue({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue([])
                }),
                limit: vi.fn().mockResolvedValue([])
              })
            })
          } as any);
        return currentPartner;
      }

      async function patchPartnerMe(body: unknown) {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        return app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
      }

      it('persists a valid inboundLocalPart', async () => {
        const currentPartner = mockCurrentPartnerSelect();
        let capturedUpdateData: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            capturedUpdateData = data;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ ...currentPartner, inboundLocalPart: data.inboundLocalPart }])
              })
            };
          })
        } as any);

        const res = await patchPartnerMe({ inboundLocalPart: 'support' });

        expect(res.status).toBe(200);
        expect(capturedUpdateData.inboundLocalPart).toBe('support');
      });

      it('rejects an invalid inboundLocalPart format with 422', async () => {
        const res = await patchPartnerMe({ inboundLocalPart: 'Bad Address!' });

        expect(res.status).toBe(422);
      });

      it('rejects a reserved inboundLocalPart with 422', async () => {
        mockCurrentPartnerSelect();

        const res = await patchPartnerMe({ inboundLocalPart: 'postmaster' });

        expect(res.status).toBe(422);
      });

      it('rejects an inboundLocalPart collision with another partner with 409', async () => {
        const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
        vi.mocked(db.select)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([currentPartner])
              })
            })
          } as any)
          .mockReturnValueOnce({
            from: vi.fn().mockReturnValue({
              where: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ id: 'other-partner' }])
              })
            })
          } as any);

        const res = await patchPartnerMe({ inboundLocalPart: 'taken' });

        expect(res.status).toBe(409);
      });

      it('clears inboundLocalPart when null is sent', async () => {
        const currentPartner = mockCurrentPartnerSelect();
        let capturedUpdateData: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            capturedUpdateData = data;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ ...currentPartner, inboundLocalPart: data.inboundLocalPart }])
              })
            };
          })
        } as any);

        const res = await patchPartnerMe({ inboundLocalPart: null });

        expect(res.status).toBe(200);
        expect(capturedUpdateData.inboundLocalPart).toBeNull();
      });
    });

    it('preserves existing settings keys when applying a partial update', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const existingSettings = { branding: { primaryColor: '#aabbcc' }, notifications: { emailEnabled: true } };
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: existingSettings };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);

      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                ...currentPartner,
                settings: data.settings
              }])
            })
          };
        })
      } as any);

      await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { branding: { primaryColor: '#ff0000' } } })
      });

      // Both the new branding key and the pre-existing notifications key must be present
      expect(capturedUpdateData.settings).toMatchObject({
        branding: { primaryColor: '#ff0000' },
        notifications: { emailEnabled: true }
      });
    });

    it('replaces the entire branding sub-object when updating settings (shallow merge)', async () => {
      // settings is merged at the top level only — updating settings.branding replaces
      // the whole branding object; keys within branding that are not in the request body
      // are not preserved. This is intentional shallow-merge behavior.
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const existingSettings = {
        branding: { primaryColor: '#000000', logoUrl: 'https://old.example.com/logo.png' },
        notifications: { emailEnabled: true }
      };
      const currentPartner = { id: 'partner-123', name: 'Test Partner', settings: existingSettings };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);

      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: data.settings }])
            })
          };
        })
      } as any);

      await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { branding: { primaryColor: '#ff0000' } } })
      });

      // branding is replaced wholesale — logoUrl from the existing record is NOT preserved
      expect(capturedUpdateData.settings.branding).toEqual({ primaryColor: '#ff0000' });
      // top-level settings keys not in the request body ARE preserved (top-level merge only)
      expect(capturedUpdateData.settings.notifications).toEqual({ emailEnabled: true });
    });

    // #1318: a valid tz in settings is mirrored to the first-class
    // `partners.timezone` column so resolveEffectiveTimezone can read it.
    it('mirrors settings.timezone into the partners.timezone column', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);

      let capturedUpdateData: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          capturedUpdateData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: data.settings }])
            })
          };
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { timezone: 'America/New_York' } })
      });

      expect(res.status).toBe(200);
      expect(capturedUpdateData.timezone).toBe('America/New_York');
      expect(capturedUpdateData.settings.timezone).toBe('America/New_York');
    });

    it('rejects an invalid IANA timezone in partner settings', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { timezone: 'Mars/Olympus_Mons' } })
      });

      expect(res.status).toBe(400);
    });

    it('accepts a fully populated address in settings', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              ...currentPartner,
              settings: {
                address: {
                  street1: '123 Main St',
                  street2: 'Suite 400',
                  city: 'Denver',
                  region: 'CO',
                  postalCode: '80202',
                  country: 'US',
                }
              }
            }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            address: {
              street1: '123 Main St',
              street2: 'Suite 400',
              city: 'Denver',
              region: 'CO',
              postalCode: '80202',
              country: 'US',
            }
          }
        })
      });

      expect(res.status).toBe(200);
    });

    it('rejects an address country code longer than 2 characters', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: {
            address: { country: 'USA' }
          }
        })
      });

      expect(res.status).toBe(400);
    });

    it('accepts an empty-string address country', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([currentPartner])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: { address: { country: '' } } }])
          })
        })
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: { address: { country: '' } } })
      });

      expect(res.status).toBe(200);
    });

    it('rejects an address street1 longer than 255 characters', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: { address: { street1: 'a'.repeat(256) } }
        })
      });

      expect(res.status).toBe(400);
    });

    describe('PATCH /partners/me — ipAllowlist', () => {
      function mockPartnerSettingsUpdate(currentSettings: Record<string, unknown>) {
        const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: currentSettings };
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              }),
              limit: vi.fn().mockResolvedValue([currentPartner])
            })
          })
        } as any);
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([currentPartner])
            })
          })
        } as any);
      }

      async function patchPartner(body: unknown) {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        return app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
      }

      it('rejects a malformed CIDR entry with 400', async () => {
        const res = await patchPartner({ settings: { security: { ipAllowlist: ['not-an-ip'] } } });
        expect(res.status).toBe(400);
      });

      it('rejects enabling the allowlist when proxy trust is not configured (proxy_trust_required)', async () => {
        mockPartnerSettingsUpdate({});
        vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue(undefined);

        const res = await patchPartner({ settings: { security: { ipAllowlist: ['203.0.113.0/24'] } } });

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'proxy_trust_required' });
      });

      it('accepts a valid allowlist when proxy trust is working', async () => {
        mockPartnerSettingsUpdate({});
        vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue('203.0.113.10');

        const res = await patchPartner({ settings: { security: { ipAllowlist: ['203.0.113.0/24'] } } });

        expect(res.status).toBe(200);
        expect(clearPartnerAllowlistCache).toHaveBeenCalledWith('partner-123');
      });

      function mockPartnerUpdateCapture(currentSettings: Record<string, unknown>) {
        const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: currentSettings };
        vi.mocked(db.select).mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([])
              }),
              limit: vi.fn().mockResolvedValue([currentPartner])
            })
          })
        } as any);
        let captured: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            captured = data;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ ...currentPartner, settings: data.settings }])
              })
            };
          })
        } as any);
        return () => captured;
      }

      it.each([true, false])('persists the explicit partner IdP step-up choice (%s) without replacing MFA policy', async allowIdpStepUp => {
        const getCaptured = mockPartnerUpdateCapture({
          security: { requireMfa: true, allowedMethods: { sms: false }, allowIdpStepUp: !allowIdpStepUp },
        });
        const res = await patchPartner({ settings: { security: { allowIdpStepUp } } });
        expect(res.status).toBe(200);
        expect(getCaptured().settings.security).toEqual({
          requireMfa: true, allowedMethods: { sms: false }, allowIdpStepUp,
        });
      });

      it('preserves IdP step-up opt-in on a sibling security edit and rejects non-boolean input', async () => {
        const getCaptured = mockPartnerUpdateCapture({ security: { allowIdpStepUp: true } });
        expect((await patchPartner({ settings: { security: { requireMfa: true } } })).status).toBe(200);
        expect(getCaptured().settings.security).toEqual({ allowIdpStepUp: true, requireMfa: true });
        expect((await patchPartner({ settings: { security: { allowIdpStepUp: 'true' } } })).status).toBe(400);
      });

      it('deep-merges security: a PATCH omitting ipAllowlist preserves the active allowlist and siblings', async () => {
        const getCaptured = mockPartnerUpdateCapture({
          security: { ipAllowlist: ['203.0.113.0/24'], sessionTimeout: 30 }
        });
        vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue('203.0.113.10');

        const res = await patchPartner({ settings: { security: { requireMfa: true } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security).toEqual({
          ipAllowlist: ['203.0.113.0/24'],
          sessionTimeout: 30,
          requireMfa: true
        });
      });

      it('a PATCH whose settings omit security entirely preserves the active allowlist', async () => {
        const getCaptured = mockPartnerUpdateCapture({
          security: { ipAllowlist: ['203.0.113.0/24'] }
        });
        vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue('203.0.113.10');

        const res = await patchPartner({ settings: { branding: { primaryColor: '#ff0000' } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security).toEqual({ ipAllowlist: ['203.0.113.0/24'] });
      });

      it('an explicit empty ipAllowlist still clears the list deliberately', async () => {
        const getCaptured = mockPartnerUpdateCapture({
          security: { ipAllowlist: ['203.0.113.0/24'], requireMfa: true }
        });
        vi.mocked(getTrustedClientIpOrUndefined).mockReturnValue('203.0.113.10');

        const res = await patchPartner({ settings: { security: { ipAllowlist: [] } } });

        expect(res.status).toBe(200);
        expect(getCaptured().settings.security.ipAllowlist).toEqual([]);
        expect(getCaptured().settings.security.requireMfa).toBe(true);
        expect(clearPartnerAllowlistCache).toHaveBeenCalledWith('partner-123');
      });
    });
  });

  // #5075 W04 — Service Management mode. `native`/`off` force the PSA
  // connection id to null; `external` requires a partner-wide (org_id IS
  // NULL) psa_connections row owned by THIS partner.
  describe('PATCH /orgs/partners/me — serviceManagementMode (#5075 W04)', () => {
    const validConnectionId = '11111111-1111-4111-8111-111111111111';
    const currentPartner = { id: 'partner-123', name: 'Acme MSP', settings: {} };

    function mockCurrentPartnerSelect() {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([currentPartner]),
          }),
        }),
      } as any;
    }

    function mockPsaConnectionSelect(rows: Array<{ id: string }>) {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      } as any;
    }

    it('sets mode to off and forces the connection id to null', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValueOnce(mockCurrentPartnerSelect());
      let setData: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((data: Record<string, unknown>) => {
          setData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                ...currentPartner,
                serviceManagementMode: 'off',
                serviceManagementPsaConnectionId: null,
              }]),
            }),
          };
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serviceManagementMode: 'off' }),
      });

      expect(res.status).toBe(200);
      expect(setData).toBeDefined();
      expect(setData!.serviceManagementMode).toBe('off');
      expect(setData!.serviceManagementPsaConnectionId).toBeNull();
    });

    it('rejects external mode with no connection id', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValueOnce(mockCurrentPartnerSelect());

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serviceManagementMode: 'external' }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/partner-wide PSA connections/);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects external mode when the connection lookup finds no row (cross-partner or org-scoped)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(mockCurrentPartnerSelect())
        .mockReturnValueOnce(mockPsaConnectionSelect([]));

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceManagementMode: 'external',
          serviceManagementPsaConnectionId: validConnectionId,
        }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/partner-wide PSA connections/);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('accepts external mode with a matching partner-wide connection', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(mockCurrentPartnerSelect())
        .mockReturnValueOnce(mockPsaConnectionSelect([{ id: validConnectionId }]));
      let setData: Record<string, unknown> | undefined;
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockImplementation((data: Record<string, unknown>) => {
          setData = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{
                ...currentPartner,
                serviceManagementMode: 'external',
                serviceManagementPsaConnectionId: validConnectionId,
              }]),
            }),
          };
        }),
      } as any);

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          serviceManagementMode: 'external',
          serviceManagementPsaConnectionId: validConnectionId,
        }),
      });

      expect(res.status).toBe(200);
      expect(setData).toBeDefined();
      expect(setData!.serviceManagementMode).toBe('external');
      expect(setData!.serviceManagementPsaConnectionId).toBe(validConnectionId);

      // The mocked `.where()` answers with its canned row whatever predicate it
      // is handed, so a 200 here proves only that SOME row came back — it does
      // NOT prove the probe asked for the right one. Assert the three ownership
      // conditions on the spies instead. Dropping any of them is a real
      // cross-tenant defect: without the partner_id equality a partner could
      // bind ANOTHER partner's PSA credentials, and without `org_id IS NULL` an
      // org-scoped connection would be bound as if it were partner-wide and
      // then serve every org under the partner from one org's credentials.
      expect(vi.mocked(eq)).toHaveBeenCalledWith(psaConnections.id, validConnectionId);
      expect(vi.mocked(eq)).toHaveBeenCalledWith(psaConnections.partnerId, 'partner-123');
      expect(vi.mocked(isNull)).toHaveBeenCalledWith(psaConnections.orgId);
    });

    it('rejects a connection id with no mode alongside it', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValueOnce(mockCurrentPartnerSelect());

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serviceManagementPsaConnectionId: validConnectionId }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toMatch(/requires serviceManagementMode/);
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('scope enforcement on /partners/me routes', () => {
    it('returns 403 when a system-scoped token hits GET /partners/me', async () => {
      setAuthContext({ scope: 'system' });

      const res = await app.request('/orgs/partners/me');

      expect(res.status).toBe(403);
    });

    it('returns 403 when an organization-scoped token hits GET /partners/me', async () => {
      setAuthContext({ scope: 'organization' });

      const res = await app.request('/orgs/partners/me');

      expect(res.status).toBe(403);
    });

    it('returns 403 when a system-scoped token hits PATCH /partners/me', async () => {
      setAuthContext({ scope: 'system' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' })
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when an organization-scoped token hits PATCH /partners/me', async () => {
      setAuthContext({ scope: 'organization' });

      const res = await app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Name' })
      });

      expect(res.status).toBe(403);
    });

  });

  describe('PATCH /orgs/organizations/order', () => {
    const id1 = '00000000-0000-0000-0000-000000000001';
    const id2 = '00000000-0000-0000-0000-000000000002';
    const id3 = '00000000-0000-0000-0000-000000000003';

    // The handler issues two `db.select` calls in order:
    //   1) list of partner orgs (sanitization allowlist)   — chain: from→where (awaited)
    //   2) read current partner settings (read-modify-write) — chain: from→where→limit (awaited)
    // Mock them in that order.
    function mockReorderHandler(opts: {
      partnerOrgIds: string[];
      currentSettings: Record<string, unknown>;
    }) {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(opts.partnerOrgIds.map((id) => ({ id })))
        })
      } as any);
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ settings: opts.currentSettings }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'Acme' }])
          })
        })
      } as any);
    }

    it.each(['selected', 'none'] as const)(
      'rejects partnerOrgAccess=%s before entering system context',
      async (partnerOrgAccess) => {
        setAuthContext({
          scope: 'partner',
          partnerOrgAccess,
          accessibleOrgIds: partnerOrgAccess === 'selected' ? [id1] : [],
        });

        const res = await app.request('/orgs/organizations/order', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ orderedIds: [id1] }),
        });

        expect(res.status).toBe(403);
        expect(withSystemDbAccessContext).not.toHaveBeenCalled();
        expect(db.update).not.toHaveBeenCalled();
      },
    );

    it('persists a sanitized order and returns 200', async () => {
      setAuthContext({ scope: 'partner', accessibleOrgIds: [id1, id2, id3] });
      mockReorderHandler({ partnerOrgIds: [id1, id2, id3], currentSettings: {} });

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: [id3, id1, id2] })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.organizationOrder).toEqual([id3, id1, id2]);
    });

    it('drops IDs that do not belong to the partner', async () => {
      const stranger = '99999999-9999-9999-9999-999999999999';
      setAuthContext({ scope: 'partner', accessibleOrgIds: [id1, id2] });
      // Partner-level allowlist (from DB) is the source of truth: id1, id2.
      mockReorderHandler({ partnerOrgIds: [id1, id2], currentSettings: {} });

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: [stranger, id2, id1] })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.organizationOrder).toEqual([id2, id1]);
    });

    // Regression test for the tenant-boundary fix: a partner admin whose JWT
    // accessibleOrgIds is narrower than the partner's full org list must be
    // able to persist an order that includes every partner org. Sanitization
    // is done against the DB-resolved partner org list, NOT auth.accessibleOrgIds.
    it('preserves partner orgs not present in caller accessibleOrgIds (tenant-boundary fix)', async () => {
      // Caller can only "see" id1 via RBAC, but the partner owns id1, id2, id3.
      setAuthContext({ scope: 'partner', accessibleOrgIds: [id1] });
      mockReorderHandler({ partnerOrgIds: [id1, id2, id3], currentSettings: {} });

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: [id3, id1, id2] })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // All three partner orgs survive — id2 and id3 would have been dropped
      // under the old auth.accessibleOrgIds-based sanitization.
      expect(body.organizationOrder).toEqual([id3, id1, id2]);
    });

    it('preserves other partner settings when merging', async () => {
      setAuthContext({ scope: 'partner', accessibleOrgIds: [id1, id2] });
      const setSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'Acme' }])
        })
      });
      // 1) Partner orgs allowlist
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: id1 }, { id: id2 }])
        })
      } as any);
      // 2) Current partner settings
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              settings: { timezone: 'America/Chicago', branding: { theme: 'dark' } }
            }])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({ set: setSpy } as any);

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: [id2, id1] })
      });

      expect(res.status).toBe(200);
      const writtenArg = setSpy.mock.calls[0]![0];
      expect(writtenArg.settings.timezone).toBe('America/Chicago');
      expect(writtenArg.settings.branding).toEqual({ theme: 'dark' });
      expect(writtenArg.settings.organizationOrder).toEqual([id2, id1]);
      expect(lockMfaPolicySettings).toHaveBeenCalledWith({ kind: 'partner', id: 'partner-123' });
      expect(vi.mocked(lockMfaPolicySettings).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(db.select).mock.invocationCallOrder[1]!);
    });

    it('rejects a system-scoped caller', async () => {
      setAuthContext({ scope: 'system' });

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: [id1] })
      });

      expect(res.status).toBe(403);
    });

    it('rejects an organization-scoped caller', async () => {
      setAuthContext({ scope: 'organization' });

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: [id1] })
      });

      expect(res.status).toBe(403);
    });

    it('rejects a non-uuid in the orderedIds array', async () => {
      setAuthContext({ scope: 'partner', accessibleOrgIds: [id1] });

      const res = await app.request('/orgs/organizations/order', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderedIds: ['not-a-uuid'] })
      });

      expect(res.status).toBe(400);
    });
  });

  // Regression test for the partner-settings load-failure observability fix:
  // when the partner-settings read inside GET /organizations throws, the
  // handler must still return the org list (soft-fail to createdAt order) AND
  // surface the failure via console.error + captureException so on-call can
  // see chronically broken settings reads.
  describe('GET /orgs/organizations partner-settings soft-fail', () => {
    it('logs and captures when the partner-settings read throws', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-1'] });

      // 1) count query
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ count: 1 }])
        })
      } as any);
      // 2) partner-settings read — throws. Since #4004 this runs BEFORE the
      // page query, because its result is the leading ORDER BY term; the
      // soft-fail therefore has to leave the list query itself still runnable.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockRejectedValue(new Error('db blew up'))
          })
        })
      } as any);
      // 3) main list query — still runs, ordered by the created_at, id fallback
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              offset: vi.fn().mockReturnValue({
                orderBy: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'Org 1' }])
              })
            })
          })
        })
      } as any);
      // 4) grouped per-org device counts (#3699) — runs after the soft-fail,
      // proving the settings failure degrades ordering only and still yields
      // a fully-shaped list response.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            groupBy: vi.fn().mockResolvedValue([{ orgId: 'org-1', count: 7 }])
          })
        })
      } as any);

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const captureSpy = vi.mocked(captureException);

      const res = await app.request('/orgs/organizations?page=1&limit=10');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('orgs.list.partnerSettings'),
        expect.objectContaining({ partnerId: 'partner-123' })
      );
      expect(captureSpy).toHaveBeenCalled();

      consoleSpy.mockRestore();
    });
  });

  describe('POST /orgs/import/preview and /orgs/import (#3242)', () => {
    const previewBody = { rows: [{ organization: 'Acme', site: 'HQ' }] };

    it.each([
      ['selected', '/orgs/import/preview', 'preview'],
      ['none', '/orgs/import/preview', 'preview'],
      ['selected', '/orgs/import', 'commit'],
      ['none', '/orgs/import', 'commit'],
    ] as const)(
      'rejects partnerOrgAccess=%s on %s before entering the system-context %s seam',
      async (partnerOrgAccess, path, seam) => {
        setAuthContext({
          scope: 'partner',
          partnerOrgAccess,
          accessibleOrgIds: partnerOrgAccess === 'selected' ? ['org-1'] : [],
        });

        const res = await app.request(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(previewBody),
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: 'ACCESS_DENIED' });
        expect(orgImportMocks.previewOrgImport).not.toHaveBeenCalled();
        expect(orgImportMocks.commitOrgImport).not.toHaveBeenCalled();
      },
    );

    it('preview returns the annotated rows for the partner scope caller', async () => {
      setAuthContext({ scope: 'partner' });
      orgImportMocks.previewOrgImport.mockResolvedValue([
        { index: 0, organization: 'Acme', site: 'HQ', annotation: 'create', slug: 'acme', organizationId: null },
      ]);

      const res = await app.request('/orgs/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rows).toHaveLength(1);
      expect(body.rows[0]).toMatchObject({ annotation: 'create', slug: 'acme' });
      expect(orgImportMocks.previewOrgImport).toHaveBeenCalledWith(previewBody.rows, 'partner-123');
    });

    it('rejects the organization scope (partner/system only)', async () => {
      setAuthContext({ scope: 'organization' });
      const res = await app.request('/orgs/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });
      expect(res.status).toBe(403);
      expect(orgImportMocks.previewOrgImport).not.toHaveBeenCalled();
    });

    it('403s when the caller lacks orgs:write', async () => {
      permissionMockState.granted = false;
      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });
      expect(res.status).toBe(403);
      expect(orgImportMocks.commitOrgImport).not.toHaveBeenCalled();
    });

    it('403s commit when the caller lacks sites:write (the import creates sites too)', async () => {
      permissionMockState.denied.add('sites:write');
      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });
      expect(res.status).toBe(403);
      expect(orgImportMocks.commitOrgImport).not.toHaveBeenCalled();
    });

    it('403s preview when the caller lacks sites:write (early honest failure)', async () => {
      permissionMockState.denied.add('sites:write');
      const res = await app.request('/orgs/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });
      expect(res.status).toBe(403);
      expect(orgImportMocks.previewOrgImport).not.toHaveBeenCalled();
    });

    it('rejects a partner-scope body naming a different partner', async () => {
      setAuthContext({ scope: 'partner' });
      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...previewBody, partnerId: '99999999-9999-9999-9999-999999999999' }),
      });
      expect(res.status).toBe(403);
      expect(orgImportMocks.commitOrgImport).not.toHaveBeenCalled();
    });

    it('400s when system scope supplies no partnerId', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });
      expect(res.status).toBe(400);
    });

    it('enforces the 1000-row cap at validation time', async () => {
      const rows = Array.from({ length: 1001 }, (_, i) => ({ organization: `Org ${i}` }));
      const res = await app.request('/orgs/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      expect(res.status).toBe(400);
      expect(orgImportMocks.previewOrgImport).not.toHaveBeenCalled();
    });

    it('rejects an invalid IANA timezone at validation time', async () => {
      const res = await app.request('/orgs/import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: [{ organization: 'Acme', timezone: 'Not/AZone' }] }),
      });
      expect(res.status).toBe(400);
    });

    it('commit forwards rows, partner, actor, and mode to the service and returns its summary', async () => {
      setAuthContext({ scope: 'partner' });
      const summary = {
        imported: [{
          index: 0, organization: 'Acme', organizationId: 'org-1', siteId: '55555555-5555-4555-8555-555555555555', siteName: 'HQ',
          createdOrganization: true, createdLink: true, slug: 'acme',
        }],
        updated: [],
        skipped: [],
        errors: [],
      };
      orgImportMocks.commitOrgImport.mockResolvedValue(summary);

      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: [{ organization: 'Acme', site: 'HQ', externalId: '1', externalSystem: 'datto_rmm', expectedAnnotation: 'create' }],
          mode: 'update',
        }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(summary);
      expect(orgImportMocks.commitOrgImport).toHaveBeenCalledWith(
        [expect.objectContaining({ organization: 'Acme', expectedAnnotation: 'create' })],
        'partner-123',
        { userId: 'user-123' },
        'update',
      );
    });

    it('commit defaults mode to skip', async () => {
      orgImportMocks.commitOrgImport.mockResolvedValue({ imported: [], updated: [], skipped: [], errors: [] });
      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(previewBody),
      });
      expect(res.status).toBe(200);
      expect(orgImportMocks.commitOrgImport).toHaveBeenCalledWith(
        expect.anything(), expect.anything(), expect.anything(), 'skip',
      );
    });

    it('rejects an unknown expectedAnnotation value', async () => {
      const res = await app.request('/orgs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: [{ organization: 'Acme', expectedAnnotation: 'conflict' }] }),
      });
      expect(res.status).toBe(400);
    });
  });

  // #6475 — configurable interactive AI approval timeout. Partner default at
  // settings.aiApprovals.interactiveTimeoutMinutes, validated by
  // aiApprovalSettingsSchema (packages/shared/src/validators/aiApprovalSettings.ts,
  // 5-60 int, .strict()). Merged into partner settings the same shallow way as
  // every other top-level key on this route (orgs.ts ~866, ~985) — NOT one of
  // the deep-merged sub-objects (security/ticketing/timeTracking/
  // topologyFeatureFlags/emailTemplates), so a partial aiApprovals block
  // replaces the whole block wholesale.
  //
  // Confirmed these tests are red against pre-#6475 code (git show HEAD~1):
  // `aiApprovals` did not exist anywhere in orgs.ts or the shared validators
  // package at that commit, so `partnerSettingsSchema` (a plain z.object, not
  // .passthrough()) stripped an `aiApprovals` key out of `body.settings` before
  // the handler ever saw it — the "persists" test's captured `settings.aiApprovals`
  // assertion would have been `undefined`, and the 400-rejection tests would
  // have seen 200s (silently-stripped unknown key, not a validation error).
  describe('PATCH /orgs/partners/me — aiApprovals (#6475)', () => {
    // Local copies of the emailSignature describe's helpers above — same
    // pattern, safe to duplicate.
    function mockCurrentPartnerSelect(settings: Record<string, unknown> = {}) {
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([])
            }),
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
          })
        })
      } as any);
    }

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchMe(body: unknown) {
      return app.request('/orgs/partners/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    beforeEach(() => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
    });

    it('persists interactiveTimeoutMinutes and keeps sibling settings keys', async () => {
      mockCurrentPartnerSelect({ security: { requireMfa: true } });
      const getCaptured = mockUpdateCapture();

      const res = await patchMe({ settings: { aiApprovals: { interactiveTimeoutMinutes: 30 } } });

      expect(res.status).toBe(200);
      const written = getCaptured().settings;
      expect(written.aiApprovals).toEqual({ interactiveTimeoutMinutes: 30 });
      expect(written.security).toEqual({ requireMfa: true });
      const body = await res.json();
      expect(body.settings.aiApprovals).toEqual({ interactiveTimeoutMinutes: 30 });
    });

    it.each([
      ['above the 60-minute ceiling', 61],
      ['below the 5-minute floor', 4],
      ['non-integer', 7.5],
    ] as const)('rejects interactiveTimeoutMinutes %s with 400 and never writes', async (_label, value) => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchMe({ settings: { aiApprovals: { interactiveTimeoutMinutes: value } } });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('rejects an unknown key inside aiApprovals with 400 (schema is .strict())', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchMe({ settings: { aiApprovals: { staleAfterMinutes: 10 } } });

      expect(res.status).toBe(400);
      expect(setSpy).not.toHaveBeenCalled();
    });
  });

  // #6475 — org override for the same setting. Deliberately NOT gated by
  // assertNotLocked (orgs.ts ~2333): `aiApprovals` is validated by
  // aiApprovalSettingsSchema.safeParse BEFORE the partner-lock loop over
  // ['security','notifications','eventLogs','defaults','branding'], and is not
  // itself one of those categories, so it can never reach that loop.
  //
  // Confirmed red against pre-#6475 code: `settingsObj.aiApprovals` validation
  // didn't exist, so `{ aiApprovals: { interactiveTimeoutMinutes: 1440 } }`
  // would have passed straight through to the wholesale settings write (200,
  // not the 400 this suite asserts) — org `settings` is z.any() with no schema
  // guard at all pre-#6475.
  describe('PATCH /orgs/organizations/:id — aiApprovals (#6475)', () => {
    beforeEach(() => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
    });

    function mockUpdateCapture() {
      let captured: any;
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => {
          captured = data;
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'org-1', name: 'O', settings: data.settings }])
            })
          };
        })
      } as any);
      return () => captured;
    }

    function patchOrg(body: unknown) {
      return app.request('/orgs/organizations/org-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('accepts a valid org override and writes it', async () => {
      const getCaptured = mockUpdateCapture();

      const res = await patchOrg({ settings: { aiApprovals: { interactiveTimeoutMinutes: 45 } } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings).toEqual({ aiApprovals: { interactiveTimeoutMinutes: 45 } });
    });

    it('rejects an out-of-range org override with 400 and does not write', async () => {
      const setSpy = vi.fn();
      vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

      const res = await patchOrg({ settings: { aiApprovals: { interactiveTimeoutMinutes: 1440 } } });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Invalid AI approval settings');
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('accepts a settings PATCH with no aiApprovals key at all', async () => {
      // Deliberately no locked category (security/notifications/eventLogs/
      // defaults/branding) in the body either, so assertNotLocked never runs
      // and this stays a pure "aiApprovals is optional" check rather than
      // also exercising the lock loop.
      const getCaptured = mockUpdateCapture();

      const res = await patchOrg({ settings: { timezone: 'America/Chicago' } });

      expect(res.status).toBe(200);
      expect(getCaptured().settings).toEqual({ timezone: 'America/Chicago' });
    });

    // db.select is left at the factory default (resolves []), which is what
    // assertNotLocked's org/partner lookup would see if it ran. An
    // aiApprovals-only body touches none of the five locked categories
    // (security/notifications/eventLogs/defaults/branding), so the loop that
    // calls assertNotLocked never executes for it — asserted here by never
    // wiring db.select for a partner-set aiApprovals value and still getting
    // 200, where a lock-model treatment would need that partner row to decide
    // whether to 403.
    it('does not run assertNotLocked for aiApprovals — an org override succeeds with no lock-check select wired', async () => {
      mockUpdateCapture();
      // assertNotLocked awaits `.where()` directly; the handler's own
      // stored-settings read goes through `.limit()`. Only the former fails.
      const lockReads = vi.fn();
      const selectSpy = vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => Promise.resolve([])),
            then: (resolve: unknown, reject: (err: unknown) => unknown) => {
              lockReads();
              return Promise.reject(new Error('assertNotLocked should not run for aiApprovals')).then(resolve as any, reject);
            },
          })),
        })),
      }));
      vi.mocked(db.select).mockImplementation(selectSpy as any);

      const res = await patchOrg({ settings: { aiApprovals: { interactiveTimeoutMinutes: 45 } } });

      expect(res.status).toBe(200);
      expect(lockReads).not.toHaveBeenCalled();
    });
  });

  // #6111 — Session Timeout ceiling is 720 min (12 h) at every write path, and
  // a stored value above it (written before the cap existed) reads back clamped.
  describe('security.sessionTimeout ceiling (#6111)', () => {
    function primeSelect(partnerSettings: Record<string, unknown> = {}) {
      const whereRet: any = Promise.resolve([{ partnerId: 'partner-123', id: 'partner-123', name: 'P', settings: partnerSettings }]);
      whereRet.limit = vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: partnerSettings }]);
      whereRet.orderBy = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue(whereRet) })
      } as any);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn().mockImplementation((data: any) => ({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'x', name: 'N', settings: data.settings }])
          })
        }))
      } as any);
    }
    function send(method: string, path: string, body: unknown) {
      return app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    const sec = (sessionTimeout: number) => ({ settings: { security: { sessionTimeout } } });

    const PATHS: Array<[string, string, string, () => void]> = [
      ['PATCH /partners/me', 'PATCH', '/orgs/partners/me', () => setAuthContext({ scope: 'partner', partnerId: 'partner-123' })],
      ['PATCH /partners/:id (system)', 'PATCH', '/orgs/partners/partner-1', () => {}],
      ['PATCH /organizations/:id', 'PATCH', '/orgs/organizations/org-1', () => setAuthContext({ scope: 'partner', partnerId: 'partner-123' })],
    ];

    describe.each(PATHS)('%s', (_name, method, path, auth) => {
      beforeEach(() => { auth(); primeSelect(); });

      it('rejects 721 with 400 and never writes', async () => {
        const res = await send(method, path, sec(721));
        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('accepts 720', async () => {
        const res = await send(method, path, sec(720));
        expect(res.status).toBe(200);
        expect(db.update).toHaveBeenCalled();
      });
    });

    it.each([
      ['POST /organizations', '/orgs/organizations', { name: 'O', slug: 'o', partnerId: '00000000-0000-4000-8000-000000000001' }],
      ['POST /partners', '/orgs/partners', { name: 'P', slug: 'p' }],
    ])('%s rejects security.sessionTimeout 721 with 400', async (_n, path, base) => {
      setAuthContext({ scope: 'system' });
      primeSelect();
      const res = await send('POST', path, { ...base, ...sec(721) });
      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects a non-integer or zero timeout on the free-form paths, accepts null (unset)', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      primeSelect();
      expect((await send('PATCH', '/orgs/organizations/org-1', sec(0))).status).toBe(400);
      expect((await send('PATCH', '/orgs/organizations/org-1', sec(60.5))).status).toBe(400);
      expect((await send('PATCH', '/orgs/organizations/org-1', { settings: { security: { sessionTimeout: null } } })).status).toBe(200);
    });

    it('GET /partners/me clamps a stored 1440 to 720', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: { security: { sessionTimeout: 1440, requireMfa: true } } }]),
          }),
        }),
      } as any);
      const res = await app.request('/orgs/partners/me');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.settings.security).toEqual({ sessionTimeout: 720, requireMfa: true });
    });

    // #12097: the wire carries the printed size (choice, else region default) plus the raw choice.
    it('GET /partners/me resolves a never-chosen page size from the partner country', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.stubEnv('BREEZE_REGION', 'us');
      vi.mocked(db.select).mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([{
              id: 'partner-123', name: 'P', documentPageSize: null, billingAddressCountry: null,
              settings: { address: { country: 'DE' } },
            }]),
          }),
        }),
      } as any);
      const res = await app.request('/orgs/partners/me');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ documentPageSize: 'a4', documentPageSizeChoice: null, documentPageSizeFallback: 'letter' });
      vi.unstubAllEnvs();
    });
  });

  // #6475 — GET /organizations/:id/effective-settings folds in the resolved
  // interactive AI approval timeout as a separate `aiApprovalTimeout` field
  // (orgs.ts ~2088), alongside — not merged into — `getEffectiveOrgSettings`'s
  // existing `{ effective, locked }` result.
  //
  // Confirmed red against pre-#6475 code: the route body ended at
  // `return c.json(result)` with no `getAiApprovalTimeout` import at all, so
  // `body.aiApprovalTimeout` would have been `undefined`.
  describe('GET /orgs/organizations/:id/effective-settings — aiApprovalTimeout (#6475)', () => {
    beforeEach(() => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      // getEffectiveOrgSettings does two selects: the org row (settings +
      // partnerId), then the partner row (settings) under
      // readWithPartnerAxisVisibility, which the db mock factory flattens to a
      // plain pass-through (getCurrentDbAccessContext -> undefined -> escape
      // taken -> runOutsideDbContext/withSystemDbAccessContext both no-ops).
      // Then a THIRD select reads the org's `aiBudgets` table row. All three
      // use `.where().then(...)`, so a thenable (a resolved Promise) is what
      // `.where()` must return for each in turn.
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Promise.resolve([{ settings: {}, partnerId: 'partner-123' }])),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Promise.resolve([{ settings: {} }])),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Promise.resolve([])),
          }),
        } as any);
    });

    it('includes aiApprovalTimeout from getAiApprovalTimeout in the response', async () => {
      vi.mocked(getAiApprovalTimeout).mockResolvedValueOnce({
        minutes: 30,
        source: 'org',
        inheritedMinutes: 5,
        inheritedSource: 'default',
      });

      const res = await app.request('/orgs/organizations/org-1/effective-settings');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.aiApprovalTimeout).toEqual({
        minutes: 30,
        source: 'org',
        inheritedMinutes: 5,
        inheritedSource: 'default',
      });
      expect(getAiApprovalTimeout).toHaveBeenCalledWith('org-1');
    });
  });

  // #9762 — the route must carry `partnerDefaults` through: OrgSettingsPage
  // reads it as the "partner has a pin" signal, and the web tests mock this
  // response, so only a route-level test catches it being dropped.
  describe('GET /orgs/organizations/:id/effective-settings — locked vs partnerDefaults (#9762)', () => {
    beforeEach(() => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      const partnerSettings = {
        defaults: { agentVersionPins: { agent: '0.120.0' }, agentUpdatePolicy: 'manual' },
        notifications: { pushoverDefaultSound: 'pushover' },
      };
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Promise.resolve([{ settings: {}, partnerId: 'partner-123' }])),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Promise.resolve([{ settings: partnerSettings }])),
          }),
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue(Promise.resolve([])),
          }),
        } as any);
    });

    it('reports overridable partner values in partnerDefaults and only in-force locks in locked', async () => {
      const res = await app.request('/orgs/organizations/org-1/effective-settings');

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.locked).toEqual(['defaults.agentUpdatePolicy']);
      expect(body.partnerDefaults).toEqual(['notifications.pushoverDefaultSound', 'defaults.agentVersionPins']);
      expect(body.effective.defaults.agentVersionPins).toEqual({ agent: '0.120.0' });
    });
  });

  // #13578 — the built-in organization roles do not hold organizations:read.
  // They may read their OWN organization's effective session timeout and its
  // name-level row, and nothing more; any other org id keeps today's refusal.
  describe('organization-scope own-org reads without organizations:read (#13578)', () => {
    const thenable = (rows: Record<string, unknown>[]) => ({ from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) });
    const queueEffectiveSettingsReads = () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(thenable([{
          settings: {
            security: { sessionTimeout: 45, ipAllowlist: ['203.0.113.0/24'], requireMfa: true },
            notifications: { emailRecipients: ['ops@example.com'] },
            branding: { primaryColor: '#123456' },
          },
          partnerId: 'partner-123',
        }]) as any)
        .mockReturnValueOnce(thenable([{ settings: { defaults: { agentUpdatePolicy: 'manual' }, aiBudgets: { monthlyBudgetCents: 5000 } } }]) as any)
        .mockReturnValueOnce(thenable([]) as any);
    };

    beforeEach(() => {
      ownOrgPermissionsState.none = false;
      ownOrgPermissionsState.allowedSiteIds = undefined;
      permissionMockState.denied.add('organizations:read');
      setAuthContext({ scope: 'organization', orgId: 'org-123', partnerId: 'partner-123', accessibleOrgIds: ['org-123'] });
    });

    it('effective-settings of its own org answers 200 with the session timeout only', async () => {
      queueEffectiveSettingsReads();
      const res = await app.request('/orgs/organizations/org-123/effective-settings');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ effective: { security: { sessionTimeout: 45 } } });
      expect(getAiApprovalTimeout).not.toHaveBeenCalled();
    });

    it('effective-settings naming another org is refused exactly as before (403, nothing read)', async () => {
      const res = await app.request('/orgs/organizations/org-999/effective-settings');
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Permission denied' });
      expect(db.select).not.toHaveBeenCalled();
    });

    it('a site-restricted organization user gets the same narrow answer', async () => {
      ownOrgPermissionsState.allowedSiteIds = ['site-1'];
      queueEffectiveSettingsReads();
      const res = await app.request('/orgs/organizations/org-123/effective-settings');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ effective: { security: { sessionTimeout: 45 } } });
    });

    it('an organization user with no role in the org is refused', async () => {
      ownOrgPermissionsState.none = true;
      const res = await app.request('/orgs/organizations/org-123/effective-settings');
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('an organization user that holds organizations:read keeps the full answer', async () => {
      permissionMockState.denied.clear();
      queueEffectiveSettingsReads();
      const res = await app.request('/orgs/organizations/org-123/effective-settings');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.effective.security.ipAllowlist).toEqual(['203.0.113.0/24']);
      expect(body.locked).toEqual(expect.any(Array));
      expect(getAiApprovalTimeout).toHaveBeenCalledWith('org-123');
    });

    it('a partner user without organizations:read is still refused effective-settings', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-123'] });
      const res = await app.request('/orgs/organizations/org-123/effective-settings');
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });

    it('GET /orgs answers its own org only, as a name-level row', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([{ id: 'org-123', name: 'Own Org', slug: 'own-org', status: 'active' }]),
          }),
        }),
      } as any);
      const res = await app.request('/orgs');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: [{ id: 'org-123', name: 'Own Org', slug: 'own-org', status: 'active' }] });
      // Projected in SQL, not filtered after the fact: settings, billing and SSO columns are never selected.
      expect(Object.keys(vi.mocked(db.select).mock.calls[0]![0] as object).sort()).toEqual(['id', 'name', 'slug', 'status']);
    });

    it('GET /orgs for a partner user without organizations:read is still refused', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: ['org-123'] });
      const res = await app.request('/orgs');
      expect(res.status).toBe(403);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  // Organization and partner `settings` hold log-forwarding credentials sealed
  // at rest. Responses report that a secret is set (the masked marker) instead
  // of returning the sealed value, and a save that echoes the marker keeps the
  // stored secret.
  describe('settings secrets in organization and partner responses', () => {
    const ORG_ID = '44444444-4444-4444-8444-444444444444';
    const SEALED_KEY = 'enc:v1:sealed-org-api-key';
    const SEALED_PASSWORD = 'enc:v1:sealed-org-password';
    const priorKey = process.env.APP_ENCRYPTION_KEY;
    const priorKeyId = process.env.APP_ENCRYPTION_KEY_ID;

    beforeEach(() => {
      process.env.APP_ENCRYPTION_KEY = 'orgs-route-test-key-material';
      process.env.APP_ENCRYPTION_KEY_ID = 'orgs-route-test';
    });

    afterEach(() => {
      if (priorKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
      else process.env.APP_ENCRYPTION_KEY = priorKey;
      if (priorKeyId === undefined) delete process.env.APP_ENCRYPTION_KEY_ID;
      else process.env.APP_ENCRYPTION_KEY_ID = priorKeyId;
      vi.mocked(db.select).mockImplementation((() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(() => ({ limit: vi.fn(() => Promise.resolve([])) })),
            limit: vi.fn(() => Promise.resolve([]))
          }))
        }))
      })) as any);
    });

    const storedOrgSettings = () => ({
      eventLogs: {
        enabled: true,
        elasticsearchUrl: 'https://es.trusted-vendor.example',
        elasticsearchApiKey: SEALED_KEY,
      },
      logForwarding: {
        enabled: true,
        elasticsearchUrl: 'https://logs.trusted-vendor.example',
        elasticsearchUsername: 'svc',
        elasticsearchPassword: SEALED_PASSWORD,
      },
      branding: { primaryColor: '#123456' },
    });

    function limitSelect(rows: Record<string, unknown>[]) {
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }) }) };
    }

    function thenableSelect(rows: Record<string, unknown>[]) {
      return { from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }) };
    }

    function expectNoSealedValue(body: unknown) {
      expect(JSON.stringify(body)).not.toContain('enc:');
    }

    it('GET /orgs/organizations/:id reports a set secret with the masked marker', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_ID] });
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ id: ORG_ID, name: 'Org', partnerId: 'partner-123', settings: storedOrgSettings() }]) as any)
        .mockReturnValueOnce(limitSelect([{ defaultTaxRate: null, invoiceTermsDays: null }]) as any);

      const res = await app.request(`/orgs/organizations/${ORG_ID}`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expectNoSealedValue(body);
      expect(body.settings.eventLogs.elasticsearchApiKey).toBe('********');
      expect(body.settings.logForwarding.elasticsearchPassword).toBe('********');
      expect(body.settings.eventLogs.elasticsearchUrl).toBe('https://es.trusted-vendor.example');
      expect(body.settings.branding).toEqual({ primaryColor: '#123456' });
    });

    it('GET /orgs lists organizations with masked settings secrets', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_ID] });
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue([{ id: ORG_ID, name: 'Org', settings: storedOrgSettings() }])
          })
        })
      } as any);

      const res = await app.request('/orgs');

      expect(res.status).toBe(200);
      const body = await res.json();
      expectNoSealedValue(body);
      expect(body.data[0].settings.eventLogs.elasticsearchApiKey).toBe('********');
    });

    it('GET /orgs/organizations/:id/effective-settings masks inherited partner secrets', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_ID] });
      vi.mocked(db.select)
        .mockReturnValueOnce(thenableSelect([{ settings: storedOrgSettings(), partnerId: 'partner-123' }]) as any)
        .mockReturnValueOnce(thenableSelect([{
          settings: { eventLogs: { enabled: true, elasticsearchUrl: 'https://es.partner.example', elasticsearchPassword: 'enc:v1:partner-password' } }
        }]) as any)
        .mockReturnValueOnce(thenableSelect([]) as any);

      const res = await app.request(`/orgs/organizations/${ORG_ID}/effective-settings`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expectNoSealedValue(body);
      expect(body.effective.eventLogs.elasticsearchPassword).toBe('********');
      expect(body.effective.eventLogs.elasticsearchApiKey).toBe('********');
      expect(body.locked).toContain('eventLogs.elasticsearchPassword');
    });

    describe('PATCH /orgs/organizations/:id', () => {
      beforeEach(() => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123', accessibleOrgIds: [ORG_ID] });
      });

      // assertNotLocked (org partnerId, partner settings) runs for eventLogs,
      // then the handler reads the org's stored settings.
      function queueSelects(stored: Record<string, unknown>) {
        vi.mocked(db.select)
          .mockReturnValueOnce(thenableSelect([{ partnerId: 'partner-123' }]) as any)
          .mockReturnValueOnce(thenableSelect([{ settings: {} }]) as any)
          .mockReturnValueOnce(limitSelect([{ settings: stored }]) as any);
      }

      function captureUpdate() {
        const captured: { settings?: any } = {};
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            captured.settings = data.settings;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: ORG_ID, name: 'Org', settings: data.settings }])
              })
            };
          })
        } as any);
        return captured;
      }

      function patchOrg(settings: Record<string, unknown>) {
        return app.request(`/orgs/organizations/${ORG_ID}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings }),
        });
      }

      it('keeps the stored secret when the masked marker is echoed back, and masks the response', async () => {
        const { encryptSecret, decryptSecret } = await import('../services/secretCrypto');
        const sealed = encryptSecret('stored-real-key')!;
        const sealedPassword = encryptSecret('stored-real-password')!;
        const stored = {
          ...storedOrgSettings(),
          eventLogs: { ...storedOrgSettings().eventLogs, elasticsearchApiKey: sealed },
          logForwarding: { ...storedOrgSettings().logForwarding, elasticsearchPassword: sealedPassword },
        };
        queueSelects(stored);
        const captured = captureUpdate();

        const res = await patchOrg({
          eventLogs: { enabled: false, elasticsearchUrl: 'https://es.trusted-vendor.example', elasticsearchApiKey: '********' },
          logForwarding: { ...storedOrgSettings().logForwarding, elasticsearchPassword: '********' },
        });

        expect(res.status).toBe(200);
        expect(decryptSecret(captured.settings.eventLogs.elasticsearchApiKey)).toBe('stored-real-key');
        expect(captured.settings.eventLogs.enabled).toBe(false);
        expect(decryptSecret(captured.settings.logForwarding.elasticsearchPassword)).toBe('stored-real-password');
        const body = await res.json();
        expectNoSealedValue(body);
        expect(body.settings.eventLogs.elasticsearchApiKey).toBe('********');
      });

      it('keeps org notification secrets behind echoed markers even where the partner sets the same field', async () => {
        const { encryptSecret, decryptSecret } = await import('../services/secretCrypto');
        const stored = {
          notifications: {
            slackWebhookUrl: encryptSecret('https://hooks.slack.example/services/org-secret')!,
            webhooks: [encryptSecret('https://hooks.example.com/org-secret')!],
          },
        };
        // assertNotLocked('notifications') sees a partner-set Slack URL.
        vi.mocked(db.select)
          .mockReturnValueOnce(thenableSelect([{ partnerId: 'partner-123' }]) as any)
          .mockReturnValueOnce(thenableSelect([{
            settings: { notifications: { slackWebhookUrl: encryptSecret('https://hooks.slack.example/services/partner')! } },
          }]) as any)
          .mockReturnValueOnce(limitSelect([{ settings: stored }]) as any);
        const captured = captureUpdate();

        const { maskSettingsSecrets } = await import('../services/settingsSecretMasking');
        const echoed = (maskSettingsSecrets(stored) as { notifications: { webhooks: string[] } }).notifications.webhooks;

        const res = await patchOrg({
          notifications: { slackWebhookUrl: '********', slackChannel: '#ops', webhooks: echoed },
        });

        expect(res.status).toBe(200);
        const n = captured.settings.notifications;
        expect(decryptSecret(n.slackWebhookUrl)).toBe('https://hooks.slack.example/services/org-secret');
        expect(n.webhooks).toEqual(stored.notifications.webhooks);
        const body = await res.json();
        expect(JSON.stringify(body)).not.toContain('org-secret');
        expect(body.settings.notifications.webhooks).toEqual(echoed);
      });

      it('replaces the stored secret with a freshly typed value', async () => {
        const { decryptSecret } = await import('../services/secretCrypto');
        queueSelects(storedOrgSettings());
        const captured = captureUpdate();

        const res = await patchOrg({
          eventLogs: { enabled: true, elasticsearchUrl: 'https://es.trusted-vendor.example', elasticsearchApiKey: 'typed-new-key' },
        });

        expect(res.status).toBe(200);
        expect(decryptSecret(captured.settings.eventLogs.elasticsearchApiKey)).toBe('typed-new-key');
      });

      it('clears the stored secret on an explicit empty string', async () => {
        queueSelects(storedOrgSettings());
        const captured = captureUpdate();

        const res = await patchOrg({
          eventLogs: { enabled: true, elasticsearchUrl: 'https://es.trusted-vendor.example', elasticsearchApiKey: '' },
        });

        expect(res.status).toBe(200);
        expect(captured.settings.eventLogs.elasticsearchApiKey).toBe('');
      });

      it('refuses a destination origin change when the masked marker would keep the stored key', async () => {
        queueSelects(storedOrgSettings());

        const res = await patchOrg({
          eventLogs: { enabled: true, elasticsearchUrl: 'https://es.other-origin.example', elasticsearchApiKey: '********' },
        });

        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('refuses a destination origin change when the key is omitted and so kept', async () => {
        queueSelects(storedOrgSettings());

        const res = await patchOrg({
          eventLogs: { enabled: true, elasticsearchUrl: 'https://es.other-origin.example' },
        });

        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('refuses a logForwarding destination origin change that keeps the stored password', async () => {
        // logForwarding is not a partner-lockable category, so no assertNotLocked reads.
        vi.mocked(db.select).mockReturnValueOnce(limitSelect([{ settings: storedOrgSettings() }]) as any);

        const res = await patchOrg({
          logForwarding: {
            enabled: true,
            elasticsearchUrl: 'https://logs.other-origin.example',
            elasticsearchUsername: 'svc',
            elasticsearchPassword: '********',
          },
        });

        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });

      it('refuses a sealed value that is not the one stored for the organization', async () => {
        queueSelects(storedOrgSettings());

        const res = await patchOrg({
          eventLogs: { enabled: true, elasticsearchUrl: 'https://es.trusted-vendor.example', elasticsearchApiKey: 'enc:v1:value-from-another-row' },
        });

        expect(res.status).toBe(400);
        expect(db.update).not.toHaveBeenCalled();
      });
    });

    describe('site settings', () => {
      const SITE_ORG = '11111111-1111-1111-1111-111111111111';

      function siteSelect(settings: Record<string, unknown>) {
        return limitSelect([{ id: '55555555-5555-4555-8555-555555555555', orgId: SITE_ORG, name: 'HQ', settings }]);
      }

      it('GET /orgs/sites/:id masks settings secrets', async () => {
        setAuthContext({ scope: 'organization', orgId: SITE_ORG });
        vi.mocked(db.select)
          .mockReturnValueOnce(siteSelect({ overrides: { apiKey: 'enc:v1:site-api-key' } }) as any)
          .mockReturnValue(mockSiteDeviceCounts([]));

        const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555');

        expect(res.status).toBe(200);
        const body = await res.json();
        expectNoSealedValue(body);
        expect(body.settings.overrides.apiKey).toBe('********');
      });

      it('PATCH /orgs/sites/:id keeps a stored secret echoed as the marker, and masks the response', async () => {
        const { encryptSecret, decryptSecret } = await import('../services/secretCrypto');
        setAuthContext({ scope: 'organization', orgId: SITE_ORG });
        vi.mocked(db.select).mockReturnValue(siteSelect({ overrides: { apiKey: encryptSecret('site-real-key')! } }) as any);
        let written: any;
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            written = data.settings;
            return { where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: '55555555-5555-4555-8555-555555555555', orgId: SITE_ORG, settings: data.settings }]) }) };
          })
        } as any);

        const res = await app.request('/orgs/sites/55555555-5555-4555-8555-555555555555', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { overrides: { apiKey: '********' } } }),
        });

        expect(res.status).toBe(200);
        expect(decryptSecret(written.overrides.apiKey)).toBe('site-real-key');
        expectNoSealedValue(await res.json());
      });
    });

    it('POST /orgs/organizations seals a secret supplied on create and masks the response', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      vi.mocked(db.select)
        .mockReturnValueOnce(limitSelect([{ currencyCode: 'USD', maxOrganizations: null }]) as any)
        .mockReturnValueOnce(limitSelect([]) as any);
      let inserted: any;
      vi.mocked(db.insert).mockReturnValue({
        values: vi.fn().mockImplementation((values: any) => {
          inserted = values;
          return { returning: vi.fn().mockResolvedValue([{ id: ORG_ID, name: 'Org', settings: values.settings }]) };
        })
      } as any);

      const res = await app.request('/orgs/organizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Org',
          slug: 'org-with-forwarding',
          settings: { logForwarding: { enabled: true, elasticsearchUrl: 'https://logs.example', elasticsearchApiKey: 'typed-on-create' } },
        }),
      });

      expect(res.status).toBe(201);
      expect(inserted.settings.logForwarding.elasticsearchApiKey).toMatch(/^enc:/);
      const body = await res.json();
      expectNoSealedValue(body);
      expect(body.settings.logForwarding.elasticsearchApiKey).toBe('********');
    });

    describe('partner settings', () => {
      const storedPartnerSettings = () => ({
        eventLogs: {
          enabled: true,
          elasticsearchUrl: 'https://es.partner.example',
          elasticsearchApiKey: 'enc:v1:partner-api-key',
        },
        remoteAccessProviders: {
          providers: [{
            id: 'rustdesk',
            name: 'RustDesk',
            urlTemplate: 'rustdesk://{id}?password={password}',
            customFieldKey: 'rustdesk_id',
            password: 'enc:v1:partner-launcher-password',
            enabled: true,
          }],
        },
      });

      function partnerRowSelect(settings: Record<string, unknown>) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
              limit: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings }])
            })
          })
        };
      }

      function patchMe(body: unknown) {
        return app.request('/orgs/partners/me', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      }

      function captureUpdate() {
        const captured: { settings?: any } = {};
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn().mockImplementation((data: any) => {
            captured.settings = data.settings;
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'partner-123', name: 'P', settings: data.settings }])
              })
            };
          })
        } as any);
        return captured;
      }

      it('GET /orgs/partners/me masks event-log and launcher secrets', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        vi.mocked(db.select).mockReturnValue(partnerRowSelect(storedPartnerSettings()) as any);

        const res = await app.request('/orgs/partners/me');

        expect(res.status).toBe(200);
        const body = await res.json();
        expectNoSealedValue(body);
        expect(body.settings.eventLogs.elasticsearchApiKey).toBe('********');
        expect(body.settings.remoteAccessProviders.providers[0].password).toBe('********');
      });

      it('GET /orgs/partners/:id masks settings secrets for system scope', async () => {
        setAuthContext({ scope: 'system' });
        vi.mocked(db.select).mockReturnValue(partnerRowSelect(storedPartnerSettings()) as any);

        const res = await app.request('/orgs/partners/partner-123');

        expect(res.status).toBe(200);
        expectNoSealedValue(await res.json());
      });

      it('PATCH /orgs/partners/me keeps stored secrets when the markers are echoed, and masks the response', async () => {
        const { encryptSecret, decryptSecret } = await import('../services/secretCrypto');
        const stored = storedPartnerSettings();
        stored.eventLogs.elasticsearchApiKey = encryptSecret('partner-real-key')!;
        stored.remoteAccessProviders.providers[0]!.password = encryptSecret('launcher-real-password')!;
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        vi.mocked(db.select).mockReturnValue(partnerRowSelect(stored) as any);
        const captured = captureUpdate();

        const masked = storedPartnerSettings();
        masked.eventLogs.elasticsearchApiKey = '********';
        masked.remoteAccessProviders.providers[0]!.password = '********';
        const res = await patchMe({ settings: masked });

        expect(res.status).toBe(200);
        expect(decryptSecret(captured.settings.eventLogs.elasticsearchApiKey)).toBe('partner-real-key');
        expect(decryptSecret(captured.settings.remoteAccessProviders.providers[0].password)).toBe('launcher-real-password');
        expectNoSealedValue(await res.json());
      });

      it('PATCH /orgs/partners/me refuses a destination origin change that keeps the stored key', async () => {
        setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
        vi.mocked(db.select).mockReturnValue(partnerRowSelect(storedPartnerSettings()) as any);
        const setSpy = vi.fn();
        vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

        const res = await patchMe({
          settings: { eventLogs: { enabled: true, elasticsearchUrl: 'https://es.elsewhere.example', elasticsearchApiKey: '********' } },
        });

        expect(res.status).toBe(400);
        expect(setSpy).not.toHaveBeenCalled();
      });

      describe('notification channel secrets', () => {
        const SLACK = 'https://hooks.slack.example/services/T000/B000/partner-secret';
        const EXTRA = 'https://hooks.example.com/incoming/partner?token=partner-secret';

        async function storedNotifications() {
          const { encryptSecret } = await import('../services/secretCrypto');
          return {
            notifications: {
              slackWebhookUrl: encryptSecret(SLACK)!,
              slackChannel: '#ops-alerts',
              pushoverAppToken: encryptSecret('azGDORePK8gMaC0QOYAMyEEuzJnyUi')!,
              pushoverDefaultUser: encryptSecret('uQiRzpo4DXghDmr9QzzfQu27cmVRsG')!,
              webhooks: [encryptSecret(EXTRA)!],
            },
          };
        }

        it('GET /orgs/partners/me never returns the stored values, plaintext or sealed', async () => {
          setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
          vi.mocked(db.select).mockReturnValue(partnerRowSelect({
            notifications: {
              slackWebhookUrl: SLACK,
              slackChannel: '#ops-alerts',
              pushoverAppToken: 'azGDORePK8gMaC0QOYAMyEEuzJnyUi',
              pushoverDefaultUser: 'uQiRzpo4DXghDmr9QzzfQu27cmVRsG',
              webhooks: [EXTRA],
            },
          }) as any);

          const res = await app.request('/orgs/partners/me');

          expect(res.status).toBe(200);
          const body = await res.json();
          const text = JSON.stringify(body);
          expect(text).not.toContain('partner-secret');
          expect(text).not.toContain('azGDORePK8gMaC0QOYAMyEEuzJnyUi');
          expect(text).not.toContain('uQiRzpo4DXghDmr9QzzfQu27cmVRsG');
          expect(body.settings.notifications).toEqual({
            slackWebhookUrl: '********',
            slackChannel: '#ops-alerts',
            pushoverAppToken: '********',
            pushoverDefaultUser: '********',
            webhooks: [expect.stringMatching(/^\*{8}:[0-9a-f]{16}$/)],
          });
        });

        it('PATCH /orgs/partners/me accepts the echoed markers, keeps every stored value, and masks the response', async () => {
          const { decryptSecret } = await import('../services/secretCrypto');
          setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
          const stored = await storedNotifications();
          vi.mocked(db.select).mockReturnValue(partnerRowSelect(stored) as any);
          const captured = captureUpdate();
          // Exactly what GET returns, sent straight back.
          const { maskSettingsSecrets } = await import('../services/settingsSecretMasking');

          const res = await patchMe({ settings: maskSettingsSecrets(stored) });

          expect(res.status).toBe(200);
          const n = captured.settings.notifications;
          expect(decryptSecret(n.slackWebhookUrl)).toBe(SLACK);
          expect(decryptSecret(n.pushoverAppToken)).toBe('azGDORePK8gMaC0QOYAMyEEuzJnyUi');
          expect(decryptSecret(n.pushoverDefaultUser)).toBe('uQiRzpo4DXghDmr9QzzfQu27cmVRsG');
          expect(n.webhooks.map((v: string) => decryptSecret(v))).toEqual([EXTRA]);
          const text = JSON.stringify(await res.json());
          expect(text).not.toContain('enc:');
          expect(text).not.toContain('partner-secret');
        });

        it('PATCH /orgs/partners/me stores a newly typed value sealed, and an empty string clears it', async () => {
          const { decryptSecret } = await import('../services/secretCrypto');
          setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
          vi.mocked(db.select).mockReturnValue(partnerRowSelect(await storedNotifications()) as any);
          const captured = captureUpdate();

          const res = await patchMe({
            settings: {
              notifications: {
                slackWebhookUrl: 'https://hooks.slack.example/services/new',
                pushoverAppToken: '',
                pushoverDefaultUser: '********',
                webhooks: ['', 'https://hooks.example.com/new'],
              },
            },
          });

          expect(res.status).toBe(200);
          const n = captured.settings.notifications;
          expect(n.slackWebhookUrl).toMatch(/^enc:/);
          expect(decryptSecret(n.slackWebhookUrl)).toBe('https://hooks.slack.example/services/new');
          expect(n.pushoverAppToken).toBe('');
          expect(n.webhooks).toHaveLength(1);
          expect(decryptSecret(n.webhooks[0])).toBe('https://hooks.example.com/new');
        });

        it('PATCH /orgs/partners/me still rejects a dangerous scheme typed into a webhook field', async () => {
          setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
          vi.mocked(db.select).mockReturnValue(partnerRowSelect(await storedNotifications()) as any);
          const setSpy = vi.fn();
          vi.mocked(db.update).mockReturnValue({ set: setSpy } as any);

          const res = await patchMe({ settings: { notifications: { webhooks: ['javascript:alert(1)'] } } });

          expect(res.status).toBe(400);
          expect(setSpy).not.toHaveBeenCalled();
        });
      });
    });
  });

  // #10325: the partner name heads every device prompt (and the org name shows
  // on remote prompts), so a plain reserved brand is refused at save.
  describe('reserved brand names are refused at save (#10325)', () => {
    async function send(method: 'POST' | 'PATCH', path: string, body: unknown) {
      const res = await app.request(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as { error?: string } };
    }

    function expectReservedRefusal(r: { status: number; body: { error?: string } }) {
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/reserved/i);
      expect(db.update).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    }

    it('PATCH /orgs/partners/me refuses "Microsoft Support"', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      expectReservedRefusal(await send('PATCH', '/orgs/partners/me', { name: 'Microsoft Support' }));
    });

    it('PATCH /orgs/partners/me refuses a spaced-out "Windows"', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      expectReservedRefusal(await send('PATCH', '/orgs/partners/me', { name: '  W i n d o w s ' }));
    });

    it('POST /orgs/partners refuses "Apple Help Desk"', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      expectReservedRefusal(await send('POST', '/orgs/partners', { name: 'Apple Help Desk', slug: 'apple-hd' }));
    });

    it('PATCH /orgs/partners/:id refuses "Google"', async () => {
      setAuthContext({ scope: 'system', partnerId: null });
      expectReservedRefusal(await send('PATCH', '/orgs/partners/partner-1', { name: 'Google' }));
    });

    it('POST /orgs/organizations refuses "Microsoft"', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      expectReservedRefusal(await send('POST', '/orgs/organizations', { name: 'Microsoft', slug: 'ms' }));
    });

    it('PATCH /orgs/organizations/:id refuses "Windows Security"', async () => {
      setAuthContext({ scope: 'partner', partnerId: 'partner-123' });
      expectReservedRefusal(await send('PATCH', '/orgs/organizations/org-1', { name: 'Windows Security' }));
    });
  });
});

describe('reserved brand org names (#10325)', () => {
  it('keeps a name that only mentions a brand next to the company name', () => {
    expect(createOrganizationSchema.safeParse({ name: 'Northwind Microsoft Partner', slug: 'nw' }).success).toBe(true);
    expect(updateOrganizationSchema.safeParse({ name: 'Pineapple IT' }).success).toBe(true);
  });

  it('refuses a reserved brand on create and update, on the name field', () => {
    for (const r of [
      createOrganizationSchema.safeParse({ name: 'Microsoft 365 Support', slug: 'm' }),
      updateOrganizationSchema.safeParse({ name: 'macOS' }),
    ]) {
      expect(r.success).toBe(false);
      expect(r.error!.issues.map((i) => i.path[0])).toEqual(['name']);
    }
  });
});

describe('org status is not manually settable to lifecycle states', () => {
  for (const status of ['merging', 'archived', 'purging']) {
    it(`create rejects status='${status}'`, () => {
      const r = createOrganizationSchema.safeParse({ name: 'X', slug: 'x', status });
      expect(r.success).toBe(false);
      expect(r.error!.issues.some(i => i.path[0] === 'status')).toBe(true);
    });
    it(`update rejects status='${status}'`, () => {
      const r = updateOrganizationSchema.safeParse({ status });
      expect(r.success).toBe(false);
      expect(r.error!.issues.some(i => i.path[0] === 'status')).toBe(true);
    });
  }
});

// Execution plane W05 (#5716, spec §8) — the per-org consent switch for
// sandboxed analysis.
describe('aiExternalProcessing consent flag', () => {
  it('is accepted on UPDATE', () => {
    expect(updateOrganizationSchema.safeParse({ aiExternalProcessing: true }).success).toBe(true);
    expect(updateOrganizationSchema.safeParse({ aiExternalProcessing: false }).success).toBe(true);
  });

  it('rejects a non-boolean rather than coercing it', () => {
    // A consent flag that accepts the string "false" and stores `true` is the
    // worst possible failure mode for this particular field.
    const r = updateOrganizationSchema.safeParse({ aiExternalProcessing: 'true' });
    expect(r.success).toBe(false);
  });

  it('is NOT settable at CREATE — an org is never born already consenting', () => {
    const r = createOrganizationSchema.safeParse({
      name: 'X', slug: 'x', aiExternalProcessing: true,
    });
    // Either the field is stripped or the parse fails; what must never happen is
    // a created org carrying consent nobody granted.
    expect(r.success ? (r.data as Record<string, unknown>).aiExternalProcessing : undefined)
      .toBeUndefined();
  });
});
