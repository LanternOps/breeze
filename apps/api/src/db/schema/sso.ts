import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, pgTable, uuid, varchar, text, timestamp, boolean, jsonb, pgEnum, uniqueIndex, integer } from 'drizzle-orm/pg-core';
import { organizations, partners } from './orgs';
import { users } from './users';
import { authBrowserTransitions } from './authBrowserTransitions';

export const ssoProviderTypeEnum = pgEnum('sso_provider_type', ['oidc', 'saml']);
export const ssoProviderStatusEnum = pgEnum('sso_provider_status', ['active', 'inactive', 'testing']);

// SSO Provider Configuration — dual ownership (#2183): org-axis (orgId set,
// partnerId NULL — customer-org SSO) XOR partner-axis (partnerId set, orgId
// NULL — the MSP's own technician login). Enforced by sso_providers_one_owner_chk.
export const ssoProviders = pgTable('sso_providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').references(() => organizations.id),
  partnerId: uuid('partner_id').references(() => partners.id),

  // Provider identification
  name: varchar('name', { length: 255 }).notNull(),
  type: ssoProviderTypeEnum('type').notNull(),
  status: ssoProviderStatusEnum('status').notNull().default('inactive'),

  // OIDC Configuration
  issuer: varchar('issuer', { length: 500 }),
  clientId: varchar('client_id', { length: 255 }),
  clientSecret: text('client_secret'), // encrypted
  authorizationUrl: varchar('authorization_url', { length: 500 }),
  tokenUrl: varchar('token_url', { length: 500 }),
  userInfoUrl: varchar('userinfo_url', { length: 500 }),
  jwksUrl: varchar('jwks_url', { length: 500 }),
  scopes: varchar('scopes', { length: 500 }).default('openid profile email'),

  // SAML Configuration (future)
  entityId: varchar('entity_id', { length: 500 }),
  ssoUrl: varchar('sso_url', { length: 500 }),
  certificate: text('certificate'),

  // Attribute mapping
  attributeMapping: jsonb('attribute_mapping').$type<{
    email: string;
    name: string;
    firstName?: string;
    lastName?: string;
    groups?: string;
  }>().default({
    email: 'email',
    name: 'name'
  }),

  // Behavior settings
  autoProvision: boolean('auto_provision').notNull().default(true),
  defaultRoleId: uuid('default_role_id'),
  allowedDomains: varchar('allowed_domains', { length: 1000 }), // comma-separated
  enforceSSO: boolean('enforce_sso').notNull().default(false), // disable password login
  // security review #2 (H-1): when true AND the verified id_token's `amr`
  // attests multi-factor (`mfa`) or phishing-resistant (`phr`, #6137)
  // authentication, SSO logins mint mfa:true (so the org can satisfy
  // Breeze MFA-gated routes via their IdP). Off by default — fail-safe.
  trustsIdpMfa: boolean('trusts_idp_mfa').notNull().default(false),
  // Opt-in assurance context mapped by the IdP to mandatory fresh MFA.
  stepUpAcr: varchar('step_up_acr', { length: 255 }),

  // Monotonic config generation (SR2-11). Bumped by PATCH /providers/:id and by
  // POST /providers/:id/status. Pending sso_sessions snapshot this value; the
  // callback rejects a session whose snapshot no longer matches, so a provider
  // reconfigured or disabled mid-flow cannot complete a login or a link.
  configVersion: integer('config_version').notNull().default(1),

  // Which callback address this provider's sign-ins return to
  // (services/ssoCallbackAddress.ts). 'per_provider' -> /api/v1/sso/callback/<id>;
  // 'shared' -> /api/v1/sso/callback, kept only by providers that existed
  // before per-provider addresses, until an administrator switches them.
  // The create route sets 'per_provider' explicitly; nothing in this release
  // sets 'shared'. The column default stays 'shared' so a row written by a
  // previous-release writer, which does not know the column, keeps the
  // shared address that writer tells the administrator to register.
  // CHECK sso_providers_redirect_uri_mode_chk lives in the migration.
  redirectUriMode: varchar('redirect_uri_mode', { length: 16 })
    .$type<'shared' | 'per_provider'>()
    .notNull()
    .default('shared'),

  // SR2-10: the admin who LAST SET defaultRoleId — the principal whose LIVE
  // permission ceiling the callback re-checks the delegated role against just
  // before JIT provisioning. Stamped by POST /providers and by every PATCH that
  // sets defaultRoleId, so "re-save the default role" is a first-class repair
  // when the previous configurer is offboarded. NOT createdBy: that names the
  // original creator (who may never have touched defaultRoleId), and no route
  // ever rewrites it.
  //
  // ON DELETE SET NULL (2026-07-17): a hard-deleted configurer must REVOKE the
  // standing delegation, not preserve it. NULL here makes JIT fail closed
  // (`default_role_configurer_unknown` in revalidateSsoDefaultRole); the repair
  // is a current admin re-saving the default role, which re-stamps this column.
  defaultRoleConfiguredBy: uuid('default_role_configured_by').references(() => users.id, { onDelete: 'set null' }),

  // Metadata
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
});

// User SSO identity links. Unique (provider_id, external_id): one IdP subject
// maps to at most one Breeze user — enforced at the DB layer (#2195) so the
// callback's code-only identity-in-use check can't be raced (TOCTOU).
export const userSsoIdentities = pgTable('user_sso_identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id),
  providerId: uuid('provider_id').notNull().references(() => ssoProviders.id),

  // External identity
  externalId: varchar('external_id', { length: 255 }).notNull(),
  email: varchar('email', { length: 255 }).notNull(),

  // Profile data from provider
  profile: jsonb('profile'),

  // Tokens (encrypted)
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  tokenExpiresAt: timestamp('token_expires_at'),

  lastLoginAt: timestamp('last_login_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull()
}, (t) => ({
  providerExternalUnique: uniqueIndex('user_sso_identities_provider_external_idx').on(t.providerId, t.externalId),
}));

// SSO Login sessions (for CSRF protection)
export const ssoSessions = pgTable('sso_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  providerId: uuid('provider_id').notNull().references(() => ssoProviders.id),

  state: varchar('state', { length: 64 }).notNull().unique(),
  nonce: varchar('nonce', { length: 64 }).notNull(),
  codeVerifier: varchar('code_verifier', { length: 128 }), // for PKCE
  redirectUrl: varchar('redirect_url', { length: 500 }),

  // Link-mode marker (#2183 Connect SSO): when set, the callback links the
  // verified identity to this user instead of minting login tokens.
  // ON DELETE CASCADE: an abandoned link session (never completed, so never
  // deleted by the callback) must not block a hard user delete — sso_sessions
  // has no partner_id/org_id, so the tenant-cascade sweep never reaches it.
  linkUserId: uuid('link_user_id').references(() => users.id, { onDelete: 'cascade' }),

  // Reauth-mode marker (#4018): when set, the callback mints a single-use
  // enrollment step-up grant for this user instead of logging in or linking.
  // Same ON DELETE CASCADE rationale as linkUserId above. Mutually exclusive
  // with linkUserId (sso_sessions_single_mode_chk).
  reauthUserId: uuid('reauth_user_id').references(() => users.id, { onDelete: 'cascade' }),

  // Test-mode marker: when set, the callback exchanges the code and verifies
  // the ID token, then reports the result to this administrator without
  // signing anyone in or linking any account. Only completes on the provider's
  // own callback address. Same ON DELETE CASCADE rationale as linkUserId; at
  // most one of linkUserId / reauthUserId / testUserId is set
  // (sso_sessions_single_mode_chk).
  testUserId: uuid('test_user_id').references(() => users.id, { onDelete: 'cascade' }),

  // SR2-11 pending-transaction binding.
  //
  // providerVersion: sso_providers.config_version at creation. NULL only for
  // rows written before this column existed — the callback REJECTS those.
  providerVersion: integer('provider_version'),

  // The three initiating_* columns are set by BOTH user-initiated modes — link
  // (POST /sso/link/start, alongside linkUserId) and reauth (POST
  // /sso/reauth/start, alongside reauthUserId). A login session has no
  // initiating user, so they stay NULL there — which is why they are nullable.
  // Both callbacks require all three to be present AND to still match live
  // state (validateSessionBinding), which is what makes logout / password reset
  // / MFA reset / suspension / global revocation invalidate a pending
  // transaction in either mode.
  //
  // Reauth leans on them twice: once for that binding check, and again to stamp
  // the minted step-up grant with the epochs and sid the transaction STARTED
  // under, so a grant cannot outlive the session that authorized it.
  initiatingAuthEpoch: integer('initiating_auth_epoch'),
  initiatingMfaEpoch: integer('initiating_mfa_epoch'),
  // = refresh_token_families.family_id == the initiating access token's `sid`.
  initiatingSessionId: uuid('initiating_session_id'),

  // Nullable for link mode and pre-deploy in-flight SSO rows. New login starts
  // refuse initiation without a live browser binding and capture both fields,
  // so callbacks recover the exact transition generation durably.
  browserTransitionId: uuid('browser_transition_id'),
  browserGeneration: bigint('browser_generation', { mode: 'number' }),

  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (table) => ({
  browserTransitionPairCheck: check(
    'sso_sessions_browser_transition_pair_chk',
    sql`(${table.browserTransitionId} IS NULL) = (${table.browserGeneration} IS NULL)`,
  ),
  browserGenerationCheck: check(
    'sso_sessions_browser_generation_chk',
    sql`${table.browserGeneration} IS NULL OR ${table.browserGeneration} >= 1`,
  ),
  browserTransitionFk: foreignKey({
    columns: [table.browserTransitionId],
    foreignColumns: [authBrowserTransitions.id],
    name: 'sso_sessions_browser_transition_fk',
  }).onDelete('cascade'),
}));

// SSO Verified Domains — org proves DNS ownership before JIT-provisioning is
// allowed for addresses in the domain (security review #2, H-2, Plan B).
// RLS shape 1: direct org_id, breeze_has_org_access(org_id).
export const ssoVerifiedDomains = pgTable('sso_verified_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  domain: varchar('domain', { length: 253 }).notNull(),
  verificationToken: varchar('verification_token', { length: 128 }).notNull(),
  verifiedAt: timestamp('verified_at'),
  lastCheckedAt: timestamp('last_checked_at'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  orgDomainUnique: uniqueIndex('sso_verified_domains_org_domain_idx').on(t.orgId, t.domain),
}));
