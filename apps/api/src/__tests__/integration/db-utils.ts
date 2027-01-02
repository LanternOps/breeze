/**
 * Database Test Utilities
 *
 * Factory functions and utilities for creating test data in integration tests.
 * All functions insert real data into the test database.
 *
 * Note: Type assertions are used here because these are integration tests
 * that will catch any actual type errors at runtime against a real database.
 */
import { randomUUID } from 'crypto';
import type { PlanType } from '@breeze/shared';
import { getTestDb, type TestDatabase } from './setup';
import { hashPassword } from '../../services/password';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import {
  users,
  roles,
  partners,
  organizations,
  sites,
  partnerUsers,
  organizationUsers,
  permissions,
  rolePermissions,
  catalogItems,
  catalogItemPrices
} from '../../db/schema';
import { and, eq, sql } from 'drizzle-orm';

// Use any for database to avoid complex type inference issues in tests
// Runtime errors will be caught by actual integration test execution
function db() {
  return getTestDb() as any;
}

// ============================================
// Durable Session-Binding Utilities
// ============================================

export interface AuthBindingFixture {
  /** Raw 64-hex binding value (the `breeze_auth_binding` cookie's value). */
  value: string;
  /** Ready-to-send `Cookie` header value, e.g. `breeze_auth_binding=<value>`. */
  cookie: string;
}

/**
 * Bootstraps a fresh durable session-binding the way a real browser client
 * does before calling any session-issuance route (login, mfa/passkey verify,
 * refresh, verify-email, accept-invite, register-partner, recovery-code
 * login, SSO callback, ...). Every such issuance path now requires a valid
 * `breeze_auth_binding` cookie (or the signed native header for mobile) and
 * answers 428 `auth_binding_rotation_required` without one — see
 * services/authBrowserTransition.ts. Mirrors the pattern used by
 * `freshBrowserBinding` in auth-browser-transition.integration.test.ts.
 *
 * Imports `routes/auth/binding` LAZILY (inside the function, not at this
 * file's top level): that module transitively loads `routes/auth/schemas.ts`,
 * which freezes module-level consts like `ENABLE_REGISTRATION` from
 * `process.env` at first import. Several integration suites (e.g.
 * registerPartnerMfaPolicy, emailRecoveryRegistration) set those env vars in
 * `beforeAll` and only THEN dynamically import the route modules that read
 * them — a static top-level import here would have forced that freeze at this
 * file's own (much earlier) import time, silently reading the pre-`beforeAll`
 * (unset) value instead. db-utils.ts is imported statically by nearly every
 * integration test file, so this file must never force-load route modules at
 * its own top level.
 */
export async function bootstrapAuthBinding(): Promise<AuthBindingFixture> {
  const { AUTH_BINDING_COOKIE_NAME, authBindingRoutes } = await import('../../routes/auth/binding');
  const response = await authBindingRoutes.request('/browser-binding/bootstrap', { method: 'POST' });
  if (response.status !== 204) {
    throw new Error(`auth binding bootstrap failed: ${response.status} ${await response.text()}`);
  }
  const setCookie = response.headers.get('set-cookie') ?? '';
  const value = new RegExp(`(?:^|,\\s*)${AUTH_BINDING_COOKIE_NAME}=([0-9a-f]{64})`).exec(setCookie)?.[1];
  if (!value) throw new Error(`bootstrap did not return an auth binding cookie: ${setCookie}`);
  return { value, cookie: `${AUTH_BINDING_COOKIE_NAME}=${value}` };
}

/**
 * Bootstraps a binding AND opens + immediately releases one issuance lease
 * against it, returning the live `{transitionId, generation}` pair that a
 * completion route (e.g. POST /auth/mfa/verify, POST /auth/mfa/passkey/verify)
 * independently re-derives from the SAME binding cookie at completion time.
 *
 * Use this when a test seeds a pending-MFA (or similar) record directly,
 * bypassing the real /auth/login step that would normally have captured this
 * pair — the pending record's `transitionId` / `browserGeneration` must match
 * what the completion route recomputes from the binding cookie it is sent, or
 * it 409s `Invalid or expired MFA session` (see routes/auth/mfa.ts and
 * routes/auth/passkeys.ts). `cancelAuthIssuance` releases the operation lease
 * without touching the transition's state/generation, exactly as a real
 * login's finishAuthIssuance does for its own capability.
 */
export async function bootstrapAuthTransition(): Promise<
  AuthBindingFixture & { transitionId: string; generation: number }
> {
  const { beginAuthIssuance, cancelAuthIssuance } = await import('../../services/authBrowserTransition');
  const binding = await bootstrapAuthBinding();
  const capability = await beginAuthIssuance({ kind: 'browser', value: binding.value });
  await cancelAuthIssuance(capability);
  return { ...binding, transitionId: capability.transitionId, generation: capability.generation };
}

// ============================================
// User Utilities
// ============================================

export interface CreateUserOptions {
  /** The MSP (partner) this user belongs to. Required — users.partner_id is NOT NULL. */
  partnerId: string;
  /** Customer org the user is primarily a member of. Null/undefined = MSP staff. */
  orgId?: string | null;
  email?: string;
  name?: string;
  password?: string;
  status?: 'active' | 'invited' | 'disabled';
  mfaEnabled?: boolean;
  /**
   * Also create a tenant membership (organization_users when orgId is set, else
   * partner_users) plus a minimal role, so the user can actually log in. Token
   * issuance now requires a membership — a membership-less non-admin is rejected
   * (security review #2 / resolveCurrentUserTokenContext). Default false to keep
   * the many RLS/isolation fixtures (which only need the `users` row) unchanged.
   */
  withMembership?: boolean;
  /** Grants of the role that `withMembership` creates. Default: none. */
  membershipPermissions?: Array<{ resource: string; action: string }>;
}

export async function createUser(options: CreateUserOptions) {
  const database = db();
  const passwordHash = await hashPassword(options.password || 'TestPass123!');

  const [user] = await database
    .insert(users)
    .values({
      partnerId: options.partnerId,
      orgId: options.orgId ?? null,
      email: options.email || `test-${Date.now()}@example.com`,
      name: options.name || 'Test User',
      passwordHash,
      status: options.status || 'active',
      mfaEnabled: options.mfaEnabled || false
    })
    .returning();

  if (options.withMembership) {
    if (options.orgId) {
      const role = await createRole({ scope: 'organization', orgId: options.orgId, partnerId: options.partnerId });
      await grantRolePermissions(role.id, options.membershipPermissions ?? []);
      await assignUserToOrganization(user.id, options.orgId, role.id);
    } else {
      const role = await createRole({ scope: 'partner', partnerId: options.partnerId });
      await grantRolePermissions(role.id, options.membershipPermissions ?? []);
      await assignUserToPartner(user.id, options.partnerId, role.id, 'all');
    }
  }

  return user;
}

// ============================================
// Partner Utilities
// ============================================

export interface CreatePartnerOptions {
  name?: string;
  slug?: string;
  type?: 'msp' | 'enterprise' | 'internal';
  plan?: PlanType;
  /** Defaults to 'active'. Use 'suspended' / 'churned' / 'pending' to test the tenant-status gate. */
  status?: 'pending' | 'active' | 'suspended' | 'churned' | 'offboarding';
  /** Set to a Date to soft-delete the partner (drives the deletedAt branch in tenantStatus.ts). */
  deletedAt?: Date | null;
  /** ISO-4217 partner default currency (multi-currency). Defaults to 'USD'. */
  currencyCode?: string;
}

export async function createPartner(options: CreatePartnerOptions = {}) {
  const database = db();
  const timestamp = Date.now();
  // Random suffix prevents slug collisions when multiple partners are created
  // within the same millisecond in a single test (status-gate suite needs a
  // suspended partner + an active partner side-by-side).
  const rand = Math.random().toString(36).slice(2, 8);

  const [partner] = await database
    .insert(partners)
    .values({
      name: options.name || `Test Partner ${timestamp}-${rand}`,
      slug: options.slug || `test-partner-${timestamp}-${rand}`,
      type: options.type || 'msp',
      plan: options.plan || 'pro',
      status: options.status || 'active',
      deletedAt: options.deletedAt ?? null,
      currencyCode: options.currencyCode ?? 'USD'
    })
    .returning();

  return partner;
}

// ============================================
// Organization Utilities
// ============================================

export interface CreateOrganizationOptions {
  partnerId: string;
  name?: string;
  slug?: string;
  type?: 'customer' | 'internal' | 'quick_support' | 'unassigned_pool';
  status?: 'active' | 'suspended' | 'trial' | 'churned' | 'offboarding';
  /** Set to a Date to soft-delete the org (drives the deletedAt branch in tenantStatus.ts). */
  deletedAt?: Date | null;
  /** ISO-4217 org billing currency (multi-currency wave 1). Defaults to 'USD'. */
  currencyCode?: string;
  /** organizations.settings JSONB (e.g. `{ helper: { enabled: true } }`). Defaults to the column default. */
  settings?: Record<string, unknown>;
}

export async function createOrganization(options: CreateOrganizationOptions) {
  const database = db();
  const timestamp = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);

  const [org] = await database
    .insert(organizations)
    .values({
      partnerId: options.partnerId,
      currencyCode: options.currencyCode ?? 'USD',
      name: options.name || `Test Organization ${timestamp}-${rand}`,
      slug: options.slug || `test-org-${timestamp}-${rand}`,
      type: options.type || 'customer',
      status: options.status || 'active',
      deletedAt: options.deletedAt ?? null,
      ...(options.settings ? { settings: options.settings } : {}),
    })
    .returning();

  return org;
}

// ============================================
// Catalog Utilities
// ============================================

export interface CreateCatalogItemWithPriceOptions {
  partnerId: string;
  name: string;
  /** Currency of the single price-book row. */
  currencyCode: string;
  unitPrice: string;
  costBasis?: string | null;
  /** Defaults to currencyCode. */
  costCurrency?: string;
  itemType?: 'hardware' | 'software' | 'service';
}

/**
 * Insert a catalog item plus ONE catalog_item_prices row (multi-currency wave
 * 3). Document services resolve sell prices from the price book, never from
 * a column on catalog_items, so a fixture item with no
 * price-book row hits NO_PRICE_FOR_CURRENCY when a line is added from it.
 * Caller supplies the DB context (system scope for seeds).
 */
export async function createCatalogItemWithPrice(opts: CreateCatalogItemWithPriceOptions): Promise<{ id: string }> {
  const database = db();
  const [item] = await database
    .insert(catalogItems)
    .values({
      partnerId: opts.partnerId,
      itemType: opts.itemType ?? 'service',
      name: opts.name,
      costBasis: opts.costBasis ?? null,
      costCurrency: opts.costCurrency ?? opts.currencyCode,
      billingType: 'one_time',
      taxable: true,
      isBundle: false
    })
    .returning({ id: catalogItems.id });
  if (!item) throw new Error('createCatalogItemWithPrice: item insert returned no row');
  await database.insert(catalogItemPrices).values({
    itemId: item.id,
    partnerId: opts.partnerId,
    currencyCode: opts.currencyCode,
    unitPrice: opts.unitPrice
  });
  return { id: item.id };
}

// ============================================
// Site Utilities
// ============================================

export interface CreateSiteOptions {
  orgId: string;
  name?: string;
  timezone?: string;
}

export async function createSite(options: CreateSiteOptions) {
  const database = db();
  const timestamp = Date.now();

  const [site] = await database
    .insert(sites)
    .values({
      orgId: options.orgId,
      name: options.name || `Test Site ${timestamp}`,
      timezone: options.timezone || 'UTC'
    })
    .returning();

  return site;
}

// ============================================
// Device Utilities
// ============================================

export interface CreateDeviceOptions {
  orgId: string;
  siteId: string;
  hostname?: string;
}

/**
 * Minimal device row, inserted over the superuser test connection (so every
 * devices trigger — including the ownership-epoch init trigger — fires as it
 * does in production).
 */
export async function createDevice(options: CreateDeviceOptions): Promise<{ id: string }> {
  const id8 = randomUUID().slice(0, 8);
  const [device] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO devices (
      org_id, site_id, agent_id, hostname, os_type, os_version,
      architecture, agent_version
    ) VALUES (
      ${options.orgId}, ${options.siteId}, ${`agent-${randomUUID()}`},
      ${options.hostname ?? `host-${id8}`}, 'windows', '11', 'amd64', '2.0.0'
    )
    RETURNING id
  `);
  if (!device) throw new Error('createDevice: insert returned no row');
  return { id: device.id };
}

/**
 * A device's current `agent_id`: what an agent authenticated as that device
 * carries into a command claim (#8318 §6.4 — the claim's flip re-checks it).
 */
export async function deviceAgentId(deviceId: string): Promise<string> {
  const [row] = await getTestDb().execute<{ agent_id: string }>(
    sql`SELECT agent_id FROM devices WHERE id = ${deviceId}::uuid`,
  );
  if (!row) throw new Error(`deviceAgentId: no device ${deviceId}`);
  return row.agent_id;
}

// ============================================
// Role Utilities
// ============================================

export interface CreateRoleOptions {
  name?: string;
  scope: 'system' | 'partner' | 'organization';
  partnerId?: string;
  orgId?: string;
  isSystem?: boolean;
}

export async function createRole(options: CreateRoleOptions) {
  const database = db();
  const timestamp = Date.now();

  const [role] = await database
    .insert(roles)
    .values({
      name: options.name || `Test Role ${timestamp}`,
      scope: options.scope,
      partnerId: options.partnerId,
      orgId: options.orgId,
      isSystem: options.isSystem || false
    })
    .returning();

  return role;
}

/**
 * Grant resource/action permissions to a role through the real
 * permissions catalog + role_permissions join (the same tables
 * getUserPermissions resolves at request time). Rows in the global
 * `permissions` catalog are found-or-created so repeated runs stay
 * idempotent regardless of whether cleanup truncates the catalog.
 */
export async function grantRolePermissions(
  roleId: string,
  perms: Array<{ resource: string; action: string }>
) {
  const database = db();

  for (const perm of perms) {
    let [permissionRow] = await database
      .select({ id: permissions.id })
      .from(permissions)
      .where(and(eq(permissions.resource, perm.resource), eq(permissions.action, perm.action)))
      .limit(1);

    if (!permissionRow) {
      [permissionRow] = await database
        .insert(permissions)
        .values({
          resource: perm.resource,
          action: perm.action,
          description: 'integration test grant'
        })
        .returning({ id: permissions.id });
    }

    await database.insert(rolePermissions).values({
      roleId,
      permissionId: permissionRow.id
    });
  }
}

// ============================================
// User Assignment Utilities
// ============================================

export async function assignUserToPartner(
  userId: string,
  partnerId: string,
  roleId: string,
  orgAccess: 'all' | 'selected' | 'none' = 'all'
) {
  const database = db();

  const [assignment] = await database
    .insert(partnerUsers)
    .values({
      userId,
      partnerId,
      roleId,
      orgAccess
    })
    .returning();

  return assignment;
}

/**
 * A partner service principal is bounded by its owner's live authority on
 * every request: the owner must stay an active partner member with all-org
 * access whose role backs the principal's scopes. Fixtures that seed a
 * principal for a bare user call this to make that user a partner-wide admin
 * (every permission, all-org access). A user who already belongs to the
 * partner is left exactly as the test set them up.
 */
export async function ensurePartnerServicePrincipalOwner(userId: string, partnerId: string) {
  const database = db();
  const [existing] = await database
    .select({ id: partnerUsers.id })
    .from(partnerUsers)
    .where(and(eq(partnerUsers.userId, userId), eq(partnerUsers.partnerId, partnerId)))
    .limit(1);
  if (existing) return;
  const role = await createRole({ scope: 'partner', partnerId, name: `Principal owner ${randomUUID().slice(0, 8)}` });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(userId, partnerId, role.id, 'all');
}

/**
 * A user's current session epochs (what their access token would carry as
 * `aep` / `mep`) and credential epoch. Fixtures that issue partner service
 * principal keys pass the session pair as `actorSessionEpochs`, and fixtures
 * that insert key rows directly stamp the owner's credential / MFA epochs.
 */
export async function userEpochs(userId: string): Promise<{
  authEpoch: number;
  mfaEpoch: number;
  credentialEpoch: number;
}> {
  const [row] = await getTestDb()
    .select({ authEpoch: users.authEpoch, mfaEpoch: users.mfaEpoch, credentialEpoch: users.credentialEpoch })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new Error(`userEpochs: user ${userId} not found`);
  return row;
}

export async function assignUserToOrganization(
  userId: string,
  orgId: string,
  roleId: string
) {
  const database = db();

  const [assignment] = await database
    .insert(organizationUsers)
    .values({
      userId,
      orgId,
      roleId
    })
    .returning();

  return assignment;
}

// ============================================
// Complete Test Environment Setup
// ============================================

export interface TestEnvironment {
  user: Awaited<ReturnType<typeof createUser>>;
  partner: Awaited<ReturnType<typeof createPartner>>;
  organization: Awaited<ReturnType<typeof createOrganization>>;
  site: Awaited<ReturnType<typeof createSite>>;
  role: Awaited<ReturnType<typeof createRole>>;
  token: string;
}

export interface SetupTestEnvironmentOptions {
  // partnerId/orgId are derived from the partner + organization created
  // inside setupTestEnvironment, so callers only supply overrides for the
  // optional fields.
  userOptions?: Partial<Omit<CreateUserOptions, 'partnerId' | 'orgId'>>;
  partnerOptions?: CreatePartnerOptions;
  /**
   * Overrides for the organization created by setupTestEnvironment — notably
   * `currencyCode`, so an HTTP-level test can seed a non-USD org without a
   * post-hoc `UPDATE organizations SET currency_code` (multi-currency #3778).
   */
  organizationOptions?: Partial<Omit<CreateOrganizationOptions, 'partnerId'>>;
  scope?: 'system' | 'partner' | 'organization';
  /**
   * Permissions granted to the created role. Defaults to a `*`/`*` wildcard
   * so the client passes `requirePermission` gates the way a real admin role
   * would (production seeds grant every device-viewing role DEVICES_READ
   * etc. — a role with zero permission rows only exists in tests). Pass an
   * explicit array (or `[]` for a permissionless role) to test RBAC denials.
   */
  rolePermissions?: Array<{ resource: string; action: string }>;
  /**
   * Sign the session the way a sign-in that completed a second factor does
   * (`mfa: true`, `mfa_src: 'factor'`, as `routes/auth/mfa.ts` mints it).
   * Default: a session without MFA (`mfa: false`).
   */
  sessionWithSecondFactor?: boolean;
}

/**
 * Creates a complete test environment with:
 * - A user
 * - A partner
 * - An organization under the partner
 * - A site under the organization
 * - A role with the specified scope
 * - User assigned to the appropriate level
 * - A valid JWT token
 */
export async function setupTestEnvironment(
  options: SetupTestEnvironmentOptions = {}
): Promise<TestEnvironment> {
  const scope = options.scope || 'organization';

  // Create base entities. Partner/organization must exist before the
  // user so we can populate users.partner_id / users.org_id correctly —
  // partner-scope tests create an MSP staff user (partner_id set, org_id
  // null); org-scope tests create a customer-org user (both set).
  const partner = await createPartner(options.partnerOptions);
  const organization = await createOrganization({
    partnerId: partner.id,
    ...options.organizationOptions,
  });
  const site = await createSite({ orgId: organization.id });
  const user = await createUser({
    partnerId: partner.id,
    orgId: scope === 'organization' ? organization.id : null,
    ...options.userOptions,
  });

  // Create role with appropriate scope
  const role = await createRole({
    scope,
    partnerId: scope === 'partner' ? partner.id : undefined,
    orgId: scope === 'organization' ? organization.id : undefined
  });

  // Grant permissions so requirePermission-gated routes behave as they do
  // for a real seeded role (wildcard by default; see option docs).
  await grantRolePermissions(
    role.id,
    options.rolePermissions ?? [{ resource: '*', action: '*' }]
  );

  // Assign user based on scope
  if (scope === 'partner') {
    await assignUserToPartner(user.id, partner.id, role.id, 'all');
  } else if (scope === 'organization') {
    await assignUserToOrganization(user.id, organization.id, role.id);
  }

  // Create JWT token
  const tokenPayload: Omit<TokenPayload, 'type'> = {
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId: scope === 'organization' ? organization.id : null,
    partnerId: scope !== 'system' ? partner.id : null,
    scope,
    ...(options.sessionWithSecondFactor
      ? { mfa: true, mfa_src: 'factor' as const }
      : { mfa: false }),
    // Seeded fixture users keep the DB default auth_epoch/mfa_epoch = 1
    // (see users.ts), so the minted token matches the live row. sid must
    // be non-empty — Task 8's authMiddleware rejects sid-less access
    // tokens.
    aep: 1,
    mep: 1,
    sid: randomUUID()
  };
  const token = await createAccessToken(tokenPayload);

  return {
    user,
    partner,
    organization,
    site,
    role,
    token
  };
}

// ============================================
// Authenticated Request Helper
// ============================================

import { Hono } from 'hono';

export interface IntegrationTestClient {
  token: string;
  env: TestEnvironment;
  get: (path: string) => Promise<Response>;
  post: (path: string, body?: unknown) => Promise<Response>;
  patch: (path: string, body?: unknown) => Promise<Response>;
  put: (path: string, body?: unknown) => Promise<Response>;
  delete: (path: string) => Promise<Response>;
}

/**
 * Creates an authenticated test client with a full test environment.
 * Use this for integration tests that need a real database.
 */
export async function createIntegrationTestClient(
  app: Hono,
  options: SetupTestEnvironmentOptions = {}
): Promise<IntegrationTestClient> {
  const env = await setupTestEnvironment(options);

  const makeRequest = async (
    method: string,
    path: string,
    body?: unknown
  ): Promise<Response> => {
    const requestOptions: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${env.token}`,
        'Content-Type': 'application/json'
      }
    };
    if (body !== undefined) {
      requestOptions.body = JSON.stringify(body);
    }
    return app.request(path, requestOptions);
  };

  return {
    token: env.token,
    env,
    get: (path: string) => makeRequest('GET', path),
    post: (path: string, body?: unknown) => makeRequest('POST', path, body),
    patch: (path: string, body?: unknown) => makeRequest('PATCH', path, body),
    put: (path: string, body?: unknown) => makeRequest('PUT', path, body),
    delete: (path: string) => makeRequest('DELETE', path)
  };
}

// ============================================
// Deferrable-FK Replay Restoration
// ============================================

/**
 * Restores the org-lifecycle deferrable-FK contract
 * (`migrations/2026-09-12-100001-org-lifecycle-foundations.sql` Section 2)
 * for the NAMED constraints only: every composite FK referencing an `org_id`
 * column must be `DEFERRABLE INITIALLY IMMEDIATE`, because the org-merge
 * transaction (Wave 2) runs `SET CONSTRAINTS ALL DEFERRED` and re-points
 * parent+child `org_id` in separate statements — a non-deferrable composite
 * FK breaks it. `orgLifecycleFoundations.integration.test.ts` asserts this
 * against live `pg_constraint` state at test-run time, so it cannot
 * distinguish "never fixed" from "fixed, then un-fixed by a later migration
 * replay in the same shared test DB."
 *
 * A handful of already-shipped migrations, replayed raw by other integration
 * suites for their own idempotency/regression coverage, unconditionally
 * recreate a composite `org_id` FK non-deferrable — an unguarded
 * `ALTER CONSTRAINT ... NOT DEFERRABLE` in the partner-export material-state
 * hardening migration, and unconditional `DROP CONSTRAINT` + `ADD CONSTRAINT`
 * (with no `DEFERRABLE` clause) in the m365 graph-read-consent and
 * agent-originated-intents migrations. Per CLAUDE.md, never edit a shipped
 * migration to "fix" this. Instead, every suite that replays one of these
 * migrations raw must call this helper immediately after, naming the
 * constraint(s) its own replay just un-deferred.
 *
 * `constraintNames` is REQUIRED and the repair is scoped to it. This helper
 * used to run the migration's whole-database sweep, which repaired every
 * non-deferrable composite `org_id` FK it found — including ones no replay
 * had touched. That silently papered over a genuine defect: the three FKs
 * added non-deferrable by `2026-10-01-100000-ai-agents-graduation-evidence.sql`
 * were repaired by `m365ConnectionsRls` and `agentIntentConstraints` running
 * earlier in the same CI shard, so the contract test read GREEN in CI for
 * days while failing on any fresh database. A blanket sweep here cannot tell
 * "damaged by the replay I just ran" from "shipped broken", and the second is
 * exactly what the contract test exists to catch — so it must not be repaired.
 *
 * Throws when a named constraint does not exist, so a rename fails loudly here
 * instead of silently leaving the contract un-restored.
 *
 * The initial mode is read from the catalog rather than hard-coded: the org
 * lifecycle sweep's `INITIALLY IMMEDIATE` is the right default for the FKs it
 * converted, but several later migrations declare a composite `org_id` FK
 * `DEFERRABLE INITIALLY DEFERRED` on purpose
 * (`2026-09-13-agent-rollback-lifecycle.sql`,
 * `2026-09-28-100002-software-inventory-observations.sql`). Forcing IMMEDIATE
 * would silently downgrade one the first time a caller named it, changing when
 * Postgres checks that FK for the rest of the shard.
 *
 * Contract test: `orgIdFkDeferrabilityHelper.integration.test.ts`.
 */
export async function reapplyOrgIdFkDeferrability(
  db: TestDatabase,
  constraintNames: readonly string[],
): Promise<void> {
  if (constraintNames.length === 0) {
    throw new Error(
      'reapplyOrgIdFkDeferrability: name the constraint(s) your migration replay un-deferred. ' +
        'A blanket sweep would hide genuinely non-deferrable composite org_id FKs from ' +
        'orgLifecycleFoundations.integration.test.ts.',
    );
  }

  const rows = (await db.execute(sql`
    SELECT con.conname, con.conrelid::regclass::text AS child_table, con.condeferred
    FROM pg_constraint con
    WHERE con.contype = 'f'
      AND con.connamespace = 'public'::regnamespace
      AND con.conname IN (${sql.join(
        constraintNames.map((name) => sql`${name}`),
        sql`, `,
      )})
  `)) as unknown as Array<{ conname: string; child_table: string; condeferred: boolean }>;

  const byName = new Map(rows.map((row) => [row.conname, row]));
  const missing = constraintNames.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `reapplyOrgIdFkDeferrability: no such foreign-key constraint(s) in public: ${missing.join(', ')}. ` +
        'Was one renamed by a later migration? Update the caller.',
    );
  }

  for (const { conname, child_table: childTable, condeferred } of byName.values()) {
    // Keep whatever initial mode the constraint currently carries; a replay
    // that knocked it to NOT DEFERRABLE also cleared condeferred, so those
    // come back INITIALLY IMMEDIATE as the org-lifecycle sweep intends.
    const initialMode = condeferred ? 'INITIALLY DEFERRED' : 'INITIALLY IMMEDIATE';
    // `child_table` comes from regclass::text, which Postgres already quotes
    // when the identifier needs it; conname is quoted here for the same reason.
    await db.execute(
      sql.raw(`ALTER TABLE ${childTable} ALTER CONSTRAINT "${conname}" DEFERRABLE ${initialMode}`),
    );
  }
}
