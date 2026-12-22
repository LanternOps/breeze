import { readPartnerTrayIcon } from '../services/trayIcon';
import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from '../services/deviceGroupOwnership';
import { deleteSiteTopologyAiSessions } from '../services/topology/siteTopologySessions';
import { removeUnreferencedScreenshotFiles } from '../services/screenshotStorage';
import { ensureDefaultProfile } from '../services/billingProfileService';
import { lockMfaPolicySettings, countMfaPolicyLockouts, mfaPolicyLockoutResponse } from '../services/mfaPolicyActivation';
import { MFA_ENROLLMENT_GRACE_DAYS_MAX } from '../services/mfaEnrollmentGrace';
import { isDeepStrictEqual } from 'node:util';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Context, Next } from 'hono';
import { zValidator } from '../lib/validation';
import { refuseReservedBrandName } from '../lib/reservedBrandName';
import { z } from 'zod';
import { and, eq, ilike, inArray, isNull, ne, not, notInArray, or, sql } from 'drizzle-orm';
import { scheduleServingRefreshForPartner } from '../services/trustPage/servingSet';
import { db, runAfterDbContextExit, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import { resolveAuditOrgIdForPartner } from '../services/auditOrgResolver';
import { deleteSiteOwnedTopologyAlerts, lockSiteForDelete } from '../services/siteOwnedAlerts';
import { partners, organizations, sites, devices, agentVersions, partnerUsers } from '../db/schema';
// Imported from the CONCRETE schema module, not the '../db/schema' barrel:
// several suites mock that barrel with a non-partial factory, and a plain
// constant added to it would throw "No export is defined on the mock" at the
// exact moment this 409 mapping runs.
import { ORG_SLUG_UNIQUE_INDEX } from '../db/schema/orgs';
// Imported from the concrete schema module rather than the '../db/schema'
// barrel: several route tests partially mock that barrel, and a new named
// import there fails their module load ("No 'psaConnections' export is defined
// on the mock") before a single test runs.
import { psaConnections } from '../db/schema/integrations';
import { authMiddleware, requireMfa, requirePermission, requireScope, requirePartner, type AuthContext } from '../middleware/auth';
import { isAutomationPrincipal } from '../middleware/principalKind';
import { markPermissionGate } from '../middleware/permissionGate';
import { isOwnOrgOnlyRead, requireOrgReadOrOwnOrgRead } from '../middleware/orgReadOrOwnOrgRead';
import { wispEnabled } from '../config/env';
import { writeAuditEvent, writeRouteAudit } from '../services/auditEvents';
import { getEffectiveOrgSettings, assertNotLocked } from '../services/effectiveSettings';
import {
  clampSessionTimeoutInSettings,
  sessionTimeoutSettingsError,
} from '../services/sessionTimeoutLimits';
import { getAiApprovalTimeout } from '../services/aiApprovalTimeout';
import { normalizeAlertThresholds } from '../services/aiBudgetAlerts';
import { enqueueAiBudgetEvaluationForPartner } from '../jobs/aiBudgetAlertDelivery';
import { clearPartnerScopePolicyCache } from '../oauth/partnerScopePolicy';
import { invalidateAgentOrgSettingsCaches } from '../services/agentOrgSettingsCache';
import { PERMISSIONS, canAccessSite, getUserPermissions, type UserPermissions } from '../services/permissions';
import { defaultAssigneeSettingsError, isAssignableInboundDefaultUser, listAssignableInboundDefaultUsers } from '../services/inboundEmail/defaultAssigneeEligibility';
import {
  closeAgentConnectionsForInactivePartner,
  restoreOrganizationTenantAccess,
  restorePartnerTenantAccess,
  revokeOrganizationTenantAccess,
  revokePartnerTenantAccess,
} from '../services/tenantLifecycle';
import {
  abortOrganizationOffboardingAroundStatusChange,
  abortPartnerOffboardingAroundStatusChange,
  queueOrganizationOffboardingDrain,
  queuePartnerOffboardingDrain,
  revokeOrganizationAccessForOffboarding,
  revokePartnerAccessForOffboarding,
} from '../services/tenantOffboarding';
import { sanitizeOrganizationOrder } from '../services/orgOrdering';
import { buildOrganizationListQuery } from './orgs.listQuery';
import {
  archiveLifecycleCondition,
  isArchiveLifecycleRow,
  listArchivedOrgs,
  loadArchivedOrg,
  type ArchivedOrgScope,
} from '../services/archivedOrgReads';
import { resolvePartnerOrgReach } from '../services/partnerOrgSelection';
import { stripOrgLifecycleInternalSettings } from '../services/orgSettingsInternalKeys';
import { captureException } from '../services/sentry';
import { encryptColumnValueForWrite } from '../services/encryptedColumnRegistry';
import {
  LOG_FORWARDING_ORIGIN_CHANGE_MESSAGE,
  LOG_FORWARDING_SECRET_DESTINATIONS,
  REMOTE_ACCESS_LAUNCHER_ORIGIN_CHANGE_MESSAGE,
  REMOTE_ACCESS_LAUNCHER_SECRET_DESTINATIONS,
  SettingsSecretInputError,
  maskSettingsSecrets,
  restoreMaskedSettingsSecrets,
  withMaskedSettings,
} from '../services/settingsSecretMasking';
import { settingsSecretWouldFollowNewOrigin } from '../services/credentialOriginBinding';
import { isMaskedIntegrationSecret } from '../services/notificationChannelSecrets';
import {
  lockOrganizationForProjection,
  refuseBillingContactAddressChange,
  refuseSiteContactAddressChange,
  syncBillingContactRow,
  syncSiteContactRow,
} from '../services/contacts/compat';
import { updateSiteInOrg } from '../services/siteRowUpdate';
import { escapeLike } from '../utils/sql';
import { PG_UUID_REGEX } from '../utils/uuid';
import { isPgUniqueViolation } from '../utils/pgErrors';
import { isAllowedLauncherScheme, isValidIanaTimezone, canonicalizeTimezone, isValidMaintenanceWindow, MAINTENANCE_WINDOW_ERROR_MESSAGE, normalizeVersionPin, PINNABLE_COMPONENTS, agentVersionPinsSchema, enrollmentDefaultsSchema, aiApprovalSettingsSchema, httpUrlField, keptSecretOrHttpUrlValue, SUPPORTED_LOCALES, ticketingInboundSettingsSchema, aiReplyDisclosureSettingsSchema, readAiReplyDisclosureSettings, timeTrackingSessionSuggestionsSchema, EMAIL_TEMPLATE_IDS, isBlankEmailTemplateHtml, securityLimitSchemas, portalCustomCssSchema, PORTAL_PRIMARY_COLOR_PATTERN, isPortalLogoUrl } from '@breeze/shared';
import type { IpAllowlistStatus, ResolvedEnrollmentDefaults, SupportedLocale } from '@breeze/shared';
import { ERROR_CODES, siteLocationFieldsShape, siteLocationPairIsConsistent, SITE_LOCATION_PAIR_MESSAGE, DEFAULT_SIGNUP_INTENT } from '@breeze/shared';
import { siteLocationRoutes } from './siteLocation';
import { partnerSettingsInheritanceRoutes } from './partnerSettingsInheritance';
import { getEnrollmentDefaultsForOrg } from '../services/enrollmentDefaults';
import { isValidIpOrCidr } from '../services/ipMatch';
import { applyNewPartnerDefaultSettings } from '../services/partnerDefaultSettings';
import { seedSystemTicketStatuses } from '../services/ticketConfigService';
import { ensureBuiltInMonitorsForPartner } from '../services/monitors/builtInMonitors';
import { getTrustedClientIpOrUndefined } from '../services/clientIp';
import {
  richTextStripWarning,
  sanitizeRichTextHtmlWithReport,
  type RichTextStripWarning,
} from '../services/richTextSanitize';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
} from '../services/partnerWideAccess';
import { clearPartnerAllowlistCache, ipAllowlistMode, readPartnerAllowlist } from '../services/ipAllowlist';
import { commitOrgImport, previewOrgImport, MAX_IMPORT_ROWS } from '../services/orgImport';
import { writeOrgImportAudits } from '../services/orgImport/audit';
import { commitImportRowSchema, importRowSchema } from '../services/orgImport/schemas';
import { resolveImportPartnerId } from './importScope';
import { registerOrgContactsRoutes } from './orgContacts';
import { registerOrgContactResponsibilitiesRoutes } from './orgContactResponsibilities';
import { registerOrgPortalSettingsRoutes } from './orgPortalSettings';
import { registerPortalAccessPolicyRoutes } from './orgPortalAccessPolicy';
import { registerPortalEntraTenantRoutes } from './orgPortalEntraTenant';
import { registerOrgPortalDirectoryRoutes } from './orgPortalDirectory';
import { registerOrgPortalScimRoutes } from './orgPortalScim';
import { registerOrgCustomerDomainRoutes } from './orgCustomerDomains';
import { registerOrgPortalPreviewRoutes } from './orgPortalPreview';
import { registerOrgPortalUsersRoutes } from './orgPortalUsers';
import { registerOrgPortalAccessRequestRoutes } from './orgPortalAccessRequests';
import { registerOrgTicketSettingsRoutes } from './orgTicketSettings';
import { registerOrgBillingProfileRoutes } from './orgBillingProfile';
import { registerOrgAuditRetentionSettingsRoutes } from './orgAuditRetentionSettings';
import { TOPOLOGY_FLAG_KEYS } from '../services/topology/flags';
import { toolRateLimitMultiplierSchema } from '../services/aiToolRateLimits';
import { managedOrgRefusal } from '../services/unassignedPool/protectedOrg';

import { notHiddenOrgType, notInHiddenOrgCondition } from '../services/unassignedPool/visibility';
import { partnerVisibleOrgConditions } from '../services/partnerVisibleOrgs';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { partnerPageSizeWire } from '../services/documentThemes';
/**
 * Fold the legacy `security.allowedMfaMethods` input alias into the canonical
 * `security.allowedMethods` and drop the alias key so it is never persisted.
 * Canonical wins on conflict. Mutates and returns the same settings object.
 */
function foldAllowedMfaMethodsAlias(settings: unknown): unknown {
  if (!settings || typeof settings !== 'object') return settings;
  const s = settings as Record<string, unknown>;
  const security = s.security;
  if (!security || typeof security !== 'object') return settings;
  const sec = security as Record<string, unknown>;
  if (sec.allowedMfaMethods && typeof sec.allowedMfaMethods === 'object') {
    sec.allowedMethods = {
      ...(sec.allowedMfaMethods as Record<string, unknown>),
      ...((sec.allowedMethods as Record<string, unknown> | undefined) ?? {}),
    };
    delete sec.allowedMfaMethods;
  }
  return settings;
}

const emailTemplateOverrideSchema = z.object({
  subject: z.string().max(200).nullable().optional(),
  heading: z.string().max(200).nullable().optional(),
  buttonLabel: z.string().max(80).nullable().optional(),
  html: z.string().max(20_000).nullable().optional(),
}).strict();

function blankToNull(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizePartnerEmailTemplates(
  incoming: Partial<Record<string, z.infer<typeof emailTemplateOverrideSchema>>>,
): {
  templates: Record<string, {
    subject: string | null;
    heading: string | null;
    buttonLabel: string | null;
    html: string | null;
  }>;
  warnings: RichTextStripWarning[];
} {
  const templates: Record<string, {
    subject: string | null;
    heading: string | null;
    buttonLabel: string | null;
    html: string | null;
  }> = {};
  const warnings: RichTextStripWarning[] = [];
  for (const [id, raw] of Object.entries(incoming)) {
    if (raw == null) continue;
    const subject = blankToNull(raw.subject);
    const heading = blankToNull(raw.heading);
    const buttonLabel = blankToNull(raw.buttonLabel);
    let html = blankToNull(raw.html);
    if (html != null) {
      const report = sanitizeRichTextHtmlWithReport(html);
      html = blankToNull(report.html);
      if (html && isBlankEmailTemplateHtml(html)) html = null;
      const warning = richTextStripWarning(`emailTemplates.${id}.html`, report);
      if (warning) warnings.push(warning);
    }
    templates[id] = { subject, heading, buttonLabel, html };
  }
  return { templates, warnings };
}

export const orgRoutes = new Hono();
const requireOrgRead = requirePermission(PERMISSIONS.ORGS_READ.resource, PERMISSIONS.ORGS_READ.action);
const requireOrgWrite = requirePermission(PERMISSIONS.ORGS_WRITE.resource, PERMISSIONS.ORGS_WRITE.action);
const requireSiteRead = requirePermission(PERMISSIONS.SITES_READ.resource, PERMISSIONS.SITES_READ.action);
const requireSiteWrite = requirePermission(PERMISSIONS.SITES_WRITE.resource, PERMISSIONS.SITES_WRITE.action);

const RESERVED_INBOUND_LOCAL_PARTS = new Set([
  'postmaster',
  'abuse',
  'noreply',
  'no-reply',
  'mailer-daemon',
  'webmaster',
]);

const paginationSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional()
});

/** UUID enrollment defaults name groups; legacy sentinels remain valid. */
async function partnerEnrollmentGroupIds(settings: unknown): Promise<string[]> {
  if (!settings || typeof settings !== 'object') return [];
  const defaults = (settings as Record<string, unknown>).defaults;
  if (!defaults || typeof defaults !== 'object') return [];
  const groupId = (defaults as Record<string, unknown>).deviceGroup;
  if (typeof groupId !== 'string' || !z.string().guid().safeParse(groupId).success) return [];
  return findPartnerOwnedGroupIds([groupId]);
}

/**
 * Save-time validation for agent/watchdog version pins on a `settings.defaults`
 * object (issue #2124). A pin of 'latest' / unset is always valid. A concrete
 * version must reference a registered `agent_versions` row for that component;
 * an unknown version is rejected so operators get immediate feedback rather than
 * a silent heartbeat freeze. Per-platform/arch existence is enforced later at
 * heartbeat resolution (fail-closed) — a version is legitimately registered for
 * only some platforms, so we don't reject on a per-arch basis here. Returns an
 * error message to reject with (HTTP 400), or null when the pins are clean.
 */
async function validateAgentVersionPins(defaults: unknown): Promise<string | null> {
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) return null;
  const pinsRaw = (defaults as Record<string, unknown>).agentVersionPins;
  if (pinsRaw === undefined || pinsRaw === null) return null;
  if (typeof pinsRaw !== 'object' || Array.isArray(pinsRaw)) {
    return 'agentVersionPins must be an object with optional agent/watchdog version strings.';
  }
  const pins = pinsRaw as Record<string, unknown>;
  for (const component of PINNABLE_COMPONENTS) {
    const version = normalizeVersionPin(pins[component]);
    if (version === null) continue; // unset / 'latest' → tracks global latest
    const [row] = await db
      .select({ id: agentVersions.id })
      .from(agentVersions)
      .where(and(eq(agentVersions.component, component), eq(agentVersions.version, version)))
      .limit(1);
    if (!row) {
      return `Unknown ${component} version "${version}" — pin a registered version or choose Latest.`;
    }
  }
  return null;
}

function preparePartnerTrayIconForWrite(settings: unknown) {
  const icon = readPartnerTrayIcon(settings);
  if (icon && !icon.ok) {
    return { error: 'Tray icon must be a square PNG from 64 to 1024 pixels per side and at most 64 KiB', code: icon.code };
  }
  if (icon === null) {
    const branding = (settings as { branding?: Record<string, unknown> } | null)?.branding;
    if (branding && typeof branding === 'object') delete branding.trayIconUrl;
  }
}

const createPartnerSchema = z.object({
  name: refuseReservedBrandName(z.string().min(1)),
  slug: z.string().min(1).max(100),
  type: z.enum(['msp', 'enterprise', 'internal']).optional(),
  // plan and maxDevices are managed by the billing service (via direct DB writes).
  // They are intentionally excluded from the API schema to prevent self-service changes.
  maxOrganizations: z.number().int().nullable().optional(),
  settings: z.any().optional().refine((settings) => sessionTimeoutSettingsError(settings) === null, {
    message: 'security.sessionTimeout must be an integer between 1 and 720 minutes (12 hours)',
  }),
  billingEmail: z.string().email().optional()
});

// The system-scoped partner routes accept free-form settings (z.any()), but
// security.ipAllowlist entries must still be valid IPs/CIDRs — otherwise a
// platform-admin write would bypass the validation /partners/me enforces and
// store entries the matcher can never satisfy (silent fail-open).
function settingsAllowlistEntriesValid(settings: unknown): boolean {
  if (settings === null || typeof settings !== 'object') return true;
  const security = (settings as Record<string, unknown>).security;
  if (security === null || typeof security !== 'object') return true;
  const list = (security as Record<string, unknown>).ipAllowlist;
  if (list === undefined) return true;
  return Array.isArray(list) && list.every((entry) => typeof entry === 'string' && isValidIpOrCidr(entry));
}

const updatePartnerSchema = createPartnerSchema.partial().extend({
  // `offboarding` (#2774): terminal-intent drain — see services/tenantOffboarding.ts.
  status: z.enum(['pending', 'active', 'suspended', 'churned', 'offboarding']).optional(),
  // Operator-only per-partner AI for Office entitlement. Settable here (system
  // scope) but NOT on /partners/me (partner scope) — partners can't self-enable.
  aiForOfficeEnabled: z.boolean().optional(),
  // Operator-only: remove the "Powered by Breeze" attribution from this partner's
  // public trust pages. Settable here (system scope), NOT on /partners/me.
  trustPageUnbranded: z.boolean().optional(),
  settings: z.any().optional().refine(settingsAllowlistEntriesValid, {
    message: 'Each IP allowlist entry must be a valid IP address or CIDR range',
  }).refine((settings) => sessionTimeoutSettingsError(settings) === null, {
    message: 'security.sessionTimeout must be an integer between 1 and 720 minutes (12 hours)',
  }),
});

/**
 * A settings subtree with its own home (e.g. `flows`, written only by
 * PUT /flows/limits): a wholesale settings write keeps the stored subtree and
 * ignores an incoming one, so it can neither erase nor set it. Mutates `next`.
 */
function keepOwnedSettingsSubtree(next: Record<string, unknown>, currentSettings: unknown, key: string): void {
  const stored = currentSettings && typeof currentSettings === 'object' && !Array.isArray(currentSettings)
    ? (currentSettings as Record<string, unknown>)[key]
    : undefined;
  if (stored === undefined) delete next[key]; else next[key] = stored;
}

// PATCH /partners/:id writes the settings column wholesale. A write whose
// settings (or security object) simply omits `ipAllowlist` must not silently
// delete an active allowlist (fail-open); an explicit `ipAllowlist: []` still
// clears it deliberately. (/partners/me instead deep-merges `security`, which
// gives the same guarantee there.)
function preserveIpAllowlistOnOmit(
  currentSettings: unknown,
  incomingSettings: Record<string, unknown>,
): Record<string, unknown> {
  const currentSecurity = (currentSettings as Record<string, unknown> | null | undefined)?.security;
  const currentList = (currentSecurity as Record<string, unknown> | null | undefined)?.ipAllowlist;
  if (!Array.isArray(currentList) || currentList.length === 0) return incomingSettings;

  const incomingSecurity = incomingSettings.security;
  if (
    incomingSecurity !== undefined
    && (incomingSecurity === null || typeof incomingSecurity !== 'object' || Array.isArray(incomingSecurity))
  ) {
    return incomingSettings; // malformed security value — leave the write as-is
  }
  const security = (incomingSecurity ?? {}) as Record<string, unknown>;
  if ('ipAllowlist' in security) return incomingSettings; // explicit value (incl. []) wins
  return { ...incomingSettings, security: { ...security, ipAllowlist: currentList } };
}

export const createOrganizationSchema = z.object({
  partnerId: z.string().guid().optional(),
  name: refuseReservedBrandName(z.string().min(1)),
  slug: z.string().min(1).max(100),
  type: z.enum(['customer', 'internal']).optional(),
  status: z.enum(['active', 'suspended', 'trial', 'churned']).optional(),
  // maxDevices is managed by the billing service — excluded from API schema
  settings: z.any().optional().refine((settings) => sessionTimeoutSettingsError(settings) === null, {
    message: 'security.sessionTimeout must be an integer between 1 and 720 minutes (12 hours)',
  }),
  contractStart: z.string().nullable().optional(),
  contractEnd: z.string().nullable().optional(),
  billingContact: z.any().optional()
});

// Update (not create) additionally accepts `offboarding` (#2774) — the
// terminal-intent drain state. Creating an org directly in `offboarding`
// makes no sense, so the create schema keeps the original set.
export const updateOrganizationSchema = createOrganizationSchema.partial().omit({ partnerId: true }).extend({
  status: z.enum(['active', 'suspended', 'trial', 'churned', 'offboarding']).optional(),
  // Execution plane W05 (spec §8). Consent for sandboxed analysis to run on
  // rented compute. Settable on UPDATE only — an org is never created already
  // consenting, and the create schema deliberately stays as it was.
  aiExternalProcessing: z.boolean().optional(),
});

// #3967 — `organizations.slug` is unique PER PARTNER, case-insensitively, and
// for the lifetime of the row (`organizations_partner_slug_uniq`; see
// migrations/2026-09-08-organizations-partner-slug-unique.sql for why each of
// those three properties was chosen).
//
// Two things enforce it and they are not interchangeable:
//   * the index, which is the actual guarantee; and
//   * this pre-check, which exists only so the caller gets a 409 with a
//     sentence instead of a raw 23505 rendered as a 500.
// The pre-check is inherently racy (two concurrent creates both pass it), so
// every write path below ALSO maps the unique violation to the same 409.
//
// It has to run under a SYSTEM db context: `organizations` is policed by
// breeze_has_org_access(id), so a partner-scope caller whose accessible org set
// excludes the clashing org would read zero rows here and fall through to the
// 23505 anyway.
//
// `ORG_SLUG_UNIQUE_INDEX` (imported at the top from the schema declaration) is
// the name every one of those mappings has to match EXACTLY: an unconstrained
// "any 23505 is a slug conflict" check misdiagnoses unrelated unique
// violations raised by the same statement (#3982).

interface OrgSlugConflict {
  id: string;
  deletedAt: Date | null;
}

async function findOrgSlugConflict(
  partnerId: string,
  slug: string,
  excludeOrgId?: string
): Promise<OrgSlugConflict | null> {
  const conditions = [
    eq(organizations.partnerId, partnerId),
    sql`lower(${organizations.slug}) = lower(${slug})`
  ];
  if (excludeOrgId) conditions.push(ne(organizations.id, excludeOrgId));

  const [row] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ id: organizations.id, deletedAt: organizations.deletedAt })
        .from(organizations)
        .where(and(...conditions))
        .limit(1)
    )
  );
  return row ?? null;
}

// A clash against a soft-deleted org is invisible to the caller, so say so —
// otherwise "already in use" points at an organization they cannot find.
function orgSlugConflictMessage(conflict: OrgSlugConflict | null): string {
  return conflict?.deletedAt
    ? 'That organization slug is still reserved by a deleted organization'
    : 'That organization slug is already in use';
}

const listSitesSchema = z.object({
  orgId: z.string().guid().optional(),
  organizationId: z.string().guid().optional(), // Alias for orgId (frontend compatibility)
  page: z.string().optional(),
  limit: z.string().optional(),
  // Opt-in: resolve and attach the org's enrollment defaults (#2776). Costs an
  // extra org⋈partner settings read that runs in an escaped system context, so
  // it is OFF by default — see the call site for the pool-exhaustion reason.
  includeEnrollmentDefaults: z.enum(['1', 'true']).optional(),
  // Case-insensitive substring match on the site name (#12465).
  search: z.string().max(100).optional()
});

// IANA timezone validation lives in @breeze/shared (`isValidIanaTimezone`) so
// the API route, workers, and web all share one implementation (issue #1318).

// Stored as-is into a JSONB column; `.passthrough()` keeps unknown keys for
// forward compatibility. Email format is policed when present so downstream
// `mailto:` consumers don't render garbage; empty string is accepted because
// the form sends `''` for an absent value.
const siteContactSchema = z
  .object({
    name: z.string().optional(),
    email: z.union([z.string().email(), z.literal('')]).optional(),
    phone: z.string().optional(),
  })
  .passthrough();

const siteBaseSchema = z.object({
  orgId: z.string().guid(),
  name: z.string().min(1),
  address: z.any().optional(),
  timezone: z.string().refine(isValidIanaTimezone, 'Invalid IANA timezone').optional(),
  contact: siteContactSchema.optional(),
  settings: z.any().optional()
});

const createSiteSchema = siteBaseSchema.extend({
  timezone: z.string().refine(isValidIanaTimezone, 'Invalid IANA timezone').default('UTC')
});

// Location fields are PATCH-only: create never accepts them (zod strips them), so
// POST /sites cannot write an unstamped pin. latitude/longitude are a pair.
const updateSiteSchema = siteBaseSchema
  .partial()
  .omit({ orgId: true })
  .extend(siteLocationFieldsShape)
  .superRefine((v, ctx) => {
    if (!siteLocationPairIsConsistent(v)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: SITE_LOCATION_PAIR_MESSAGE, path: ['latitude'] });
    }
  });

function getPagination(query: { page?: string; limit?: string }) {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));
  return { page, limit, offset: (page - 1) * limit };
}

async function ensureOrgAccess(
  orgId: string,
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'orgId' | 'canAccessOrg'>
) {
  if (auth.scope === 'organization') {
    return auth.orgId === orgId;
  }

  if (auth.scope === 'partner') {
    return auth.canAccessOrg(orgId);
  }

  return true;
}


/**
 * Resolve an incoming `settings` value (organization, partner or site) against
 * the stored one before it is sealed and written: masked markers and omitted
 * secret keys keep the stored secret, and a log-forwarding destination or a
 * remote-access launcher may not move to a new origin while a stored
 * credential is kept rather than re-entered. `stored` is undefined on create, where there is nothing to keep.
 */
function resolveIncomingSettingsSecrets(
  incoming: unknown,
  stored: unknown,
): { ok: true; settings: unknown } | { ok: false; error: string } {
  if (settingsSecretWouldFollowNewOrigin(incoming, stored, LOG_FORWARDING_SECRET_DESTINATIONS, isMaskedIntegrationSecret)) {
    return { ok: false, error: LOG_FORWARDING_ORIGIN_CHANGE_MESSAGE };
  }
  if (settingsSecretWouldFollowNewOrigin(incoming, stored, REMOTE_ACCESS_LAUNCHER_SECRET_DESTINATIONS, isMaskedIntegrationSecret)) {
    return { ok: false, error: REMOTE_ACCESS_LAUNCHER_ORIGIN_CHANGE_MESSAGE };
  }
  try {
    return { ok: true, settings: restoreMaskedSettingsSecrets(incoming, stored) };
  } catch (err) {
    if (err instanceof SettingsSecretInputError) return { ok: false, error: err.message };
    throw err;
  }
}

orgRoutes.use('*', authMiddleware);

// Mounted after authMiddleware so the pin route inherits authentication.
orgRoutes.route('/', siteLocationRoutes);
// Partner settings inheritance read model (#9170): after authMiddleware, before
// /partners/:id. Its middleware is per endpoint, never a wildcard.
orgRoutes.route('/', partnerSettingsInheritanceRoutes);

// GET / - List organizations accessible to the current user
orgRoutes.get('/', requireScope('organization', 'partner', 'system'), requireOrgReadOrOwnOrgRead(), async (c) => {
  const auth = c.get('auth') as AuthContext;

  // The per-partner 'quick_support' org stays inside accessibleOrgIds so RLS
  // lets a tech reach their own support session — it must never be enumerated.
  const conditions = [isNull(organizations.deletedAt), notHiddenOrgType()];

  // #13578 — an organization user admitted without organizations:read (the
  // built-in org roles) gets its own org as a name-level row, the same
  // projection GET /organizations gives it. Devices names orgs from this list.
  if (isOwnOrgOnlyRead(c)) {
    const data = await db
      .select({ id: organizations.id, name: organizations.name, slug: organizations.slug, status: organizations.status })
      .from(organizations)
      .where(and(...conditions, eq(organizations.id, auth.orgId as string)))
      .orderBy(organizations.name);
    return c.json({ data });
  }

  if (auth.scope === 'organization' && auth.orgId) {
    conditions.push(eq(organizations.id, auth.orgId));
  } else if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    if (orgIds.length === 0) {
      return c.json({ data: [] });
    }
    conditions.push(inArray(organizations.id, orgIds));
  }
  // system scope: no extra filter

  const data = await db
    .select()
    .from(organizations)
    .where(and(...conditions))
    .orderBy(organizations.name);

  return c.json({ data: data.map(withMaskedSettings) });
});

// --- Partners (system admins) ---

// Explicit wire shape for partner rows. Every handler that serializes a partner
// row (the /partners list/create/get/patch handlers and GET/PATCH /partners/me)
// must project through this map instead of returning the whole `partners` row,
// so internal/operational columns never reach API clients — and a column added
// to the schema later does not silently start appearing in responses until it
// is deliberately added here. Intentionally excluded: signupIp,
// signupUserAgent, mcpOrigin, mcpOriginIp, mcpOriginUserAgent (signup
// attribution), emailVerifiedAt (activation-gate bookkeeping read by
// middleware), paymentMethodAttachedAt, stripeCustomerId (billing-provider
// linkage), ssoConfig (may carry IdP secrets; managed via dedicated SSO
// routes), deletedAt (soft-delete bookkeeping — these handlers already filter
// deleted rows out).
//
// Built lazily (a function, not a module-scope object) so importing this module
// never dereferences `partners.*` at load time. Test files that
// `vi.mock('../db/schema')` with a partial mock would otherwise fail to import
// orgs.ts at all ("No 'partners' export is defined on the mock").
// #12097: `documentPageSize` on the wire is the size the partner's documents
// print on (its choice, else its region default) — never the raw nullable
// column. `documentPageSizeChoice` carries the stored choice for the Billing →
// Documents form. Every partner-row response goes through this beside
// withMaskedSettings.
function withPartnerPageSize<T extends { documentPageSize: string | null; billingAddressCountry: string | null; settings: unknown }>(row: T) {
  return { ...row, ...partnerPageSizeWire(row) };
}

const partnerPublicColumns = () => ({
  id: partners.id,
  name: partners.name,
  slug: partners.slug,
  inboundLocalPart: partners.inboundLocalPart,
  type: partners.type,
  plan: partners.plan,
  status: partners.status,
  maxOrganizations: partners.maxOrganizations,
  maxDevices: partners.maxDevices,
  timezone: partners.timezone,
  settings: partners.settings,
  billingEmail: partners.billingEmail,
  emailSignature: partners.emailSignature,
  currencyCode: partners.currencyCode,
  defaultTaxRate: partners.defaultTaxRate,
  invoiceNumberPrefix: partners.invoiceNumberPrefix,
  invoiceTermsDays: partners.invoiceTermsDays,
  invoiceFooter: partners.invoiceFooter,
  autoEmailInvoiceOnQuoteAccept: partners.autoEmailInvoiceOnQuoteAccept,
  notifyCustomerOnBehalfAcceptance: partners.notifyCustomerOnBehalfAcceptance,
  documentTheme: partners.documentTheme,
  documentPageSize: partners.documentPageSize,
  billingCompanyName: partners.billingCompanyName,
  billingPhone: partners.billingPhone,
  billingWebsite: partners.billingWebsite,
  billingAddressLine1: partners.billingAddressLine1,
  billingAddressLine2: partners.billingAddressLine2,
  billingAddressCity: partners.billingAddressCity,
  billingAddressRegion: partners.billingAddressRegion,
  billingAddressPostalCode: partners.billingAddressPostalCode,
  billingAddressCountry: partners.billingAddressCountry,
  billingTermsAndConditions: partners.billingTermsAndConditions,
  defaultMarkupPercent: partners.defaultMarkupPercent,
  autoTaxHardware: partners.autoTaxHardware,
  invoiceDeviceAppendix: partners.invoiceDeviceAppendix,
  invoiceLineGrouping: partners.invoiceLineGrouping,
  invoiceLineShowDate: partners.invoiceLineShowDate,
  invoiceLineShowNote: partners.invoiceLineShowNote,
  invoiceLineShowWorkedTime: partners.invoiceLineShowWorkedTime,
  catalogAiStyle: partners.catalogAiStyle,
  // #9075 W4a: Settings → Billing → Agreements reads these back.
  agreementDefaultExpiryDays: partners.agreementDefaultExpiryDays,
  agreementReminderIntervalDays: partners.agreementReminderIntervalDays,
  agreementMaxReminders: partners.agreementMaxReminders,
  aiForOfficeEnabled: partners.aiForOfficeEnabled,
  trustPageUnbranded: partners.trustPageUnbranded,
  serviceManagementMode: partners.serviceManagementMode,
  serviceManagementPsaConnectionId: partners.serviceManagementPsaConnectionId,
  createdAt: partners.createdAt,
  updatedAt: partners.updatedAt,
});

orgRoutes.get('/partners', requireScope('system'), requireOrgRead, zValidator('query', paginationSchema), async (c) => {
  const { page, limit, offset } = getPagination(c.req.valid('query'));

  const conditions = isNull(partners.deletedAt);
  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(partners)
    .where(conditions);
  const count = countResult[0]?.count ?? 0;

  const data = await db
    .select(partnerPublicColumns())
    .from(partners)
    .where(conditions)
    .limit(limit)
    .offset(offset)
    .orderBy(partners.createdAt, partners.id);

  return c.json({
    data: data.map((row) => withMaskedSettings(withPartnerPageSize(row))),
    pagination: { page, limit, total: Number(count) }
  });
});

orgRoutes.post('/partners', requireScope('system'), requireOrgWrite, requireMfa(), zValidator('json', createPartnerSchema), async (c) => {
  const auth = c.get('auth');
  const data = c.req.valid('json');
  // M8: fold the legacy `security.allowedMfaMethods` alias into the canonical
  // `security.allowedMethods` on CREATE too — the update paths already do, and
  // without this a create carrying the alias persists a key the resolver ignores
  // (silent no-op the alias-fold set out to kill).
  data.settings = foldAllowedMfaMethodsAlias(data.settings);
  // #4520: this handler inserts partners directly rather than going through
  // createPartner(), so it has to apply the shared new-partner defaults itself —
  // otherwise it mints `{}`-settings partners that the inbound readers' legacy
  // absent-means-enabled fallback treats as opted IN (the #3608 regression).
  data.settings = applyNewPartnerDefaultSettings(data.settings);
  // A partner being created has no members, so it cannot have a default
  // inbound assignee yet (settings is free-form on this system route).
  const createAssigneeError = await defaultAssigneeSettingsError(data.settings, null);
  if (createAssigneeError) {
    return c.json({ error: createAssigneeError, code: 'DEFAULT_ASSIGNEE_NOT_ASSIGNABLE' }, 400);
  }
  const trayError = preparePartnerTrayIconForWrite(data.settings);
  if (trayError) return c.json(trayError, 400);
  const partnerGroupIds = await partnerEnrollmentGroupIds(data.settings);
  if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

  const createSecrets = resolveIncomingSettingsSecrets(data.settings, undefined);
  if (!createSecrets.ok) {
    return c.json({ error: createSecrets.error }, 400);
  }
  // settings.flows is owned by PUT /flows/limits (W05 #5220): a create cannot seed it.
  if (createSecrets.settings && typeof createSecrets.settings === 'object' && !Array.isArray(createSecrets.settings)) {
    keepOwnedSettingsSubtree(createSecrets.settings as Record<string, unknown>, undefined, 'flows');
  }

  const clash = await db
    .select({ id: partners.id })
    .from(partners)
    .where(and(
      or(eq(partners.inboundLocalPart, data.slug), eq(partners.slug, data.slug)),
      isNull(partners.deletedAt)
    ))
    .limit(1);
  if (clash[0]) {
    return c.json({ error: 'That partner identifier is already in use', code: ERROR_CODES.CONFLICT }, 409);
  }

  const [partner] = await db.transaction(async (tx) => {
    const [newPartner] = await tx
      .insert(partners)
      .values({
        name: data.name,
        slug: data.slug,
        type: data.type,
        maxOrganizations: data.maxOrganizations,
        // This route bypasses createPartner. Persist the fresh-business offer
        // here too; existing partners' absent intent remains a legacy commitment.
        purchaseSelection: { ...DEFAULT_SIGNUP_INTENT },
        settings: encryptColumnValueForWrite('partners', 'settings', createSecrets.settings),
        billingEmail: data.billingEmail
      })
      .returning(partnerPublicColumns());
    if (newPartner) {
      await ensureDefaultProfile(newPartner.id, newPartner.currencyCode, tx);
      await seedSystemTicketStatuses(tx, newPartner.id);
      // createdBy stays NULL: the platform admin creating this partner is a
      // foreign tenant identifier here, and users.id has no ON DELETE on this FK.
      await ensureBuiltInMonitorsForPartner(newPartner.id, { createdBy: null, exec: tx });
    }
    return [newPartner];
  });

  writeAuditEvent(c, {
    orgId: auth.orgId,
    actorId: auth.user?.id,
    actorEmail: auth.user?.email,
    action: 'partner.create',
    resourceType: 'partner',
    resourceId: partner?.id,
    resourceName: partner?.name,
    details: {
      slug: partner?.slug,
      type: partner?.type,
      plan: partner?.plan
    }
  });

  return c.json(withMaskedSettings(partner ? withPartnerPageSize(partner) : partner), 201);
});

// --- Partner Self-Service (partner-scoped users) ---
// NOTE: all /partners/me handlers (GET, PATCH) must stay above /partners/:id in this file
// so Hono's router matches the static segment "me" before the dynamic :id handler.

const supportedLocales = SUPPORTED_LOCALES;

/*
 * The partner-settings URL fields below are restricted to http/https by the
 * shared `httpUrlValue`/`httpUrlField` helpers (`@breeze/shared`). They split
 * into two risk classes and both land on the same guard:
 *
 *  - `contact.website` — a partner-authored value shaped like a link. As of
 *    #6228, this is no longer form-only: `buildSellerSnapshot` (sellerSnapshot.ts)
 *    falls back to `contact.website`/`contact.phone` on branded PDFs/invoices/
 *    quotes whenever the billing letterhead override (`partners.billing_website`,
 *    validated by `partnerBillingSettingsSchema` in `@breeze/shared`) is blank —
 *    so this guard is now a genuine second line of defense for a real render
 *    sink, not just a courtesy for a future `href`.
 *  - values the SERVER dials outbound (Slack webhook, extra webhooks, the
 *    Elasticsearch endpoint), where a non-http scheme like `file://` is a
 *    scheme-confusion problem rather than an XSS one. This guard covers the
 *    SCHEME only — it is NOT an SSRF control, and deliberately still permits
 *    `http://localhost` / link-local hosts, which some self-hosted deployments
 *    legitimately point at.
 *
 * None has a legitimate custom-scheme use — unlike the remote-access launcher
 * template further down this file, which deliberately allows `rustdesk:` and
 * similar and therefore keeps its own wider allowlist.
 *
 * The helpers used to live here; they moved to the shared package (#3430) so
 * the web form and the billing-settings schema enforce the identical rule.
 */

export const mlSettingsSchema = z.object({
  anomalies: z.object({
    enabled: z.boolean().optional(),
    create_alerts: z.boolean().optional(),
  }).optional(),
  remediation_suggestions: z.object({
    enabled: z.boolean().optional(),
  }).optional(),
});

const partnerSettingsSchema = z.object({
  // Partner tz is the canonical default for every downstream tz field (#1318),
  // so police it as a real IANA zone on write (was previously unvalidated).
  timezone: z.string().refine(isValidIanaTimezone, 'Invalid IANA timezone').optional(),
  dateFormat: z.enum(['MM/DD/YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD']).optional(),
  timeFormat: z.enum(['12h', '24h']).optional(),
  language: z.enum(supportedLocales).optional(),
  // businessHours retired (#8973 W4, Gate B5): business hours are business
  // calendars now (routes/businessCalendars.ts). Zod strips the key, so a stale
  // client's value never reaches the shallow merge below and the stored blob
  // (imported into a calendar by 2027-01-03-160000) is left untouched.
  contact: z.object({
    name: z.string().optional(),
    email: z.string().email().optional().or(z.literal('')),
    phone: z.string().optional(),
    // Rendered as a link in branded PDFs, invoices and email footers, so an
    // unvalidated scheme here is stored XSS against the partner's own
    // customers.
    website: httpUrlField('Website'),
    supportPhone: z.string().max(50).optional(),
    supportEmail: z.string().email().max(255).optional().or(z.literal('')),
  }).optional(),
  address: z.object({
    street1: z.string().max(255).optional(),
    street2: z.string().max(255).optional(),
    city: z.string().max(255).optional(),
    region: z.string().max(255).optional(),
    postalCode: z.string().max(32).optional(),
    country: z.string().length(2).optional().or(z.literal('')),
  }).optional(),
  security: z.object({
    // The scalar limits below accept an explicit `null` meaning "clear back to
    // the inherited default" (#8976). The handler deep-merges `security`, so an
    // omitted key keeps the stored value; `null` is the only way to unset one.
    // The numeric bounds live in @breeze/shared (securityLimits.ts) so the
    // partner settings form validates against the same limits (#10081).
    minLength: securityLimitSchemas.minLength.nullable().optional(),
    complexity: z.enum(['standard', 'strict', 'passphrase']).nullable().optional(),
    expirationDays: securityLimitSchemas.expirationDays.nullable().optional(),
    requireMfa: z.boolean().optional(),
    allowIdpStepUp: z.boolean().optional(),
    // #5306 — how long a user whose ROLE forces MFA (roles.force_mfa) may keep
    // working before enrolment is enforced. Optional on purpose: a PATCH that
    // omits it must not overwrite a configured window with the default. 0 means
    // enforce immediately; the 30-day ceiling is deliberate — a longer standing
    // exception is a policy decision, not a grace period. Lowering it SHORTENS
    // windows already granted (services/mfaEnrollmentGrace.ts takes the min);
    // raising it only affects grants made afterwards.
    mfaEnrollmentGraceDays: z
      .number()
      .int()
      .min(0)
      .max(MFA_ENROLLMENT_GRACE_DAYS_MAX)
      .optional(),
    allowedMethods: z.object({ totp: z.boolean().optional(), sms: z.boolean().optional() }).optional(),
    // Legacy input alias. Accepted so older clients don't 400, folded into
    // `allowedMethods` at write time (foldAllowedMfaMethodsAlias) and never
    // persisted as a second source of truth.
    allowedMfaMethods: z.object({ totp: z.boolean().optional(), sms: z.boolean().optional() }).optional(),
    sessionTimeout: securityLimitSchemas.sessionTimeout.nullable().optional(),
    maxSessions: securityLimitSchemas.maxSessions.nullable().optional(),
    ipAllowlist: z
      .array(z.string())
      .optional()
      .refine(
        (list) => !list || list.every((entry) => isValidIpOrCidr(entry)),
        { message: 'Each IP allowlist entry must be a valid IP address or CIDR range' },
      ),
  }).optional(),
  notifications: z.object({
    fromAddress: z.string().optional(),
    replyTo: z.string().optional(),
    useCustomSmtp: z.boolean().optional(),
    smtpHost: z.string().optional(),
    smtpPort: z.number().int().optional(),
    smtpUsername: z.string().optional(),
    smtpEncryption: z.enum(['tls', 'ssl', 'none']).optional(),
    // Server dials this outbound; `file://`/internal targets are SSRF.
    // Stored sealed and returned masked; the marker keeps the stored value.
    // keptSecretOrHttpUrlValue accepts that marker (`********`, or
    // `********:<key>` for a list entry — settingsSecretMasking.ts) or a typed
    // http(s) URL; a rejection carries the human message, never the marker
    // regex (#8369).
    slackWebhookUrl: keptSecretOrHttpUrlValue('Slack webhook URL').optional(),
    slackChannel: z.string().optional(),
    // Each saved entry comes back as a keyed marker; sending it keeps that
    // entry, leaving it out removes it, and a typed URL is added.
    webhooks: z.array(keptSecretOrHttpUrlValue('Webhook URL')).optional(),
    preferences: z.record(z.string(), z.record(z.string(), z.boolean())).optional(),
    pushoverAppToken: z.string().max(30).optional(),
    pushoverDefaultUser: z.string().max(30).optional(),
    pushoverDefaultSound: z.string().max(40).optional(),
    pushoverDefaultPriority: z.number().int().min(-2).max(2).optional(),
    pushoverTicketAssignmentFallback: z.boolean().optional(),
  }).optional(),
  eventLogs: z.object({
    enabled: z.boolean().optional(),
    // Server dials this outbound too — same SSRF reasoning as the Slack hook.
    elasticsearchUrl: httpUrlField('Log endpoint URL'),
    elasticsearchApiKey: z.string().optional(),
    elasticsearchUsername: z.string().optional(),
    elasticsearchPassword: z.string().optional(),
    indexPrefix: z.string().optional(),
  }).optional(),
  defaults: z.object({
    policyDefaults: z.record(z.string(), z.string()).optional(),
    // #9617: a real device_groups.id (org level only; a partner-level value
    // cannot name a per-org group). Legacy display strings are accepted so old
    // clients don't 400, but enrollment ignores anything that isn't a group id.
    // `alertThreshold` and `autoEnrollment.sendWelcome` were removed (no
    // consumer); z.object strips them from old clients' payloads rather than 400.
    deviceGroup: z.string().optional(),
    autoEnrollment: z.object({
      enabled: z.boolean(),
      requireApproval: z.boolean(),
    }).optional(),
    agentUpdatePolicy: z.string().optional(),
    // Reject malformed windows on the partner (/partners/me) write path at save
    // time (issue #1963), for consistency with the org route. As of issue #2123
    // the agent heartbeat gate reads the EFFECTIVE settings (partner defaults
    // merged over org-local; see getOrgAgentUpdatePolicy), so a partner-locked
    // window now reaches the gate directly — this save-time check protects it
    // just as the org-route check does. Accepts the "24/7"/empty always-state or
    // a "[Day ]HH:MM-HH:MM" window.
    maintenanceWindow: z.string().max(64).optional().refine(
      (v) => v === undefined || isValidMaintenanceWindow(v),
      { message: MAINTENANCE_WINDOW_ERROR_MESSAGE },
    ),
    // Per-component update version pins (issue #2124). Structural check only;
    // the "version must be registered" check needs a DB lookup and is done in
    // the handler via validateAgentVersionPins (same as the org PATCH path).
    agentVersionPins: agentVersionPinsSchema.optional(),
    // Enrollment link defaults/cap (issue #2776). Spread the shared schema's
    // shape rather than redefining bounds here — this block has no
    // `.passthrough()`, so without these three keys listed explicitly a
    // partner PATCH carrying them would have them silently stripped, not
    // rejected.
    ...enrollmentDefaultsSchema.shape,
  }).optional(),
  branding: z.object({
    // #11823: shape only here; the colour/logo rules (shared portal validators) run in the
    // PATCH handler against the STORED value, so a legacy value the form re-sends
    // unchanged on an unrelated tab save is not rejected. See `invalidBrandingChanges`.
    logoUrl: z.string().max(400_000, 'Logo data exceeds maximum size (400 KB)').optional(),
    // readPartnerTrayIcon validates the field and supplies its wire error code.
    trayIconUrl: z.unknown().optional(),
    primaryColor: z.string().max(100).optional(),
    secondaryColor: z.string().max(100).optional(),
    theme: z.enum(['light', 'dark', 'system']).optional(),
    // #9674: layered ahead of each child org's own CSS on the portal
    // (routes/portal/portalCustomCss.ts), so it gets the org path's rules.
    customCss: portalCustomCssSchema,
  }).optional(),
  aiBudgets: z.object({
    enabled: z.boolean().optional(),
    monthlyBudgetCents: z.number().int().min(0).nullable().optional(),
    dailyBudgetCents: z.number().int().min(0).nullable().optional(),
    maxTurnsPerSession: z.number().int().min(1).max(200).optional(),
    messagesPerMinutePerUser: z.number().int().min(1).max(100).optional(),
    messagesPerHourPerOrg: z.number().int().min(1).max(10000).optional(),
    approvalMode: z.enum(['per_step', 'action_plan', 'auto_approve', 'hybrid_plan']).optional(),
    alertThresholdPercents: z.array(z.number().int().min(1).max(99)).max(5).optional(),
    // #6476 — partner value wins and locks, like every other aiBudgets key.
    toolRateLimitMultiplier: toolRateLimitMultiplierSchema.optional(),
  }).optional(),
  organizationOrder: z.array(z.string().guid()).max(10_000).optional(),
  remoteAccessProviders: z.object({
    defaultProviderId: z.string().max(100).optional(),
    providers: z.array(z.object({
      id: z.string().min(1).max(100),
      name: z.string().min(1).max(100),
      // urlTemplate may be either a custom-scheme template
      // (e.g. 'rustdesk://{id}?password={password}') or an https launcher
      // (e.g. 'https://acme.screenconnect.com/Host#Access///{id}/Join').
      // The browser auto-detects launch mode by prefix.
      // {id} must appear or the launcher would always resolve to the same
      // URL and ignore the per-device identifier.
      // Dangerous schemes (javascript:, data:, vbscript:, file:, about:,
      // chrome:, jar:, blob:, view-source:, filesystem:) are rejected by
      // isAllowedLauncherScheme so a malicious partner admin cannot plant
      // stored XSS that fires when an org-scope user clicks Connect Desktop.
      // The web client repeats the same check before firing the URL.
      urlTemplate: z.string()
        .min(1)
        .max(2000)
        .refine(
          (t) => t.includes('{id}'),
          'Template must include the {id} placeholder for the per-device value',
        )
        .refine(
          (t) => isAllowedLauncherScheme(t),
          'Template must start with an allowed URL scheme (https, http, rustdesk, teamviewer, anydesk, splashtop, etc.); javascript:, data:, vbscript:, file:, about:, chrome:, jar:, blob:, view-source:, filesystem: are rejected',
        ),
      customFieldKey: z.string().min(1).max(100),
      password: z.string().max(2000).optional(),
      enabled: z.boolean(),
    })).max(50).optional(),
  }).superRefine((remoteAccess, ctx) => {
    // Provider ids are hand-typed strings referenced from defaultProviderId and
    // from users.preferences.remoteAccessProviderId, and resolution is a
    // first-match find over this array — so a duplicated id makes credential
    // selection order-dependent, and a dangling default silently disables the
    // Connect button. Reject both at save time. (Issue #3401.)
    const seen = new Set<string>();
    for (const [idx, provider] of (remoteAccess.providers ?? []).entries()) {
      if (seen.has(provider.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['providers', idx, 'id'],
          message: `Duplicate provider id "${provider.id}" — provider ids must be unique`,
        });
      }
      seen.add(provider.id);
    }
    // Empty string means "no default" (the UI's cleared state), so only a
    // non-empty default must name a configured provider. The settings merge
    // replaces this sub-object wholesale, so the payload always carries the
    // full provider list alongside the default.
    if (remoteAccess.defaultProviderId && !seen.has(remoteAccess.defaultProviderId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['defaultProviderId'],
        message: `defaultProviderId "${remoteAccess.defaultProviderId}" does not name a configured provider`,
      });
    }
  }).optional(),
  // W06 (#3900): partner-wide time-tracking suggestion flags. Deep-merged one
  // level in the PATCH handler so the location spec's sibling
  // `timeTracking.locationSuggestions` survives a save that only carries this key.
  // Schema promoted to @breeze/shared (W02-API / M14) so the reads in
  // timeSuggestionSettings.ts validate against the same contract this write
  // boundary enforces; its `.strict()`/`.passthrough()` rationale lives there.
  timeTracking: timeTrackingSessionSuggestionsSchema.optional(),

  // Network Topology feature flags (read by services/topology/flags.ts). Keys
  // come from TOPOLOGY_FLAG_KEYS so the write boundary and the reader can never
  // drift; `.strict()` rejects a misspelled flag instead of storing it silently.
  // Deep-merged one level in the PATCH handler so a save that carries only
  // `{ ui: true }` keeps the other stored flags.
  topologyFeatureFlags: z.object(
    Object.fromEntries(TOPOLOGY_FLAG_KEYS.map((key) => [key, z.boolean().optional()])) as Record<
      (typeof TOPOLOGY_FLAG_KEYS)[number],
      z.ZodOptional<z.ZodBoolean>
    >,
  ).strict().optional(),

  // PATCH /partners/me deep-merges `ticketing` one level (see the handler), so a
  // future sibling like `ticketing.outbound` survives — but the `inbound` sub-object
  // is replaced wholesale, so the card must send the COMPLETE ticketing.inbound
  // object each time (incl. the `address` self-hosted override read back via
  // getTicketConfig).
  ticketing: z.object({
    // Schema promoted to @breeze/shared (W02-API / M14) so the three read
    // sites validate against the same contract this write boundary enforces.
    inbound: ticketingInboundSettingsSchema.optional(),
    // W07 (#4176): the partner's AI reply disclosure wording. The client sends
    // only `line`; the handler below stores `{ line, revision }` and bumps
    // `revision` whenever the line changes (it versions offered reply intents).
    aiReplies: aiReplyDisclosureSettingsSchema.optional(),
  }).optional(),
  // #6475 — partner DEFAULT for the interactive AI approval timeout (5-60 min).
  // Replaced wholesale (one field); `{}` clears it back to the product default.
  // Inherit-with-override: an org value at the same key WINS (resolver:
  // resolveAiApprovalTimeout in @breeze/shared) — NOT partner-locked.
  aiApprovals: aiApprovalSettingsSchema.optional(),
  // One-level merge by template id (see PATCH /partners/me). Unknown ids 400.
  emailTemplates: z.partialRecord(z.enum(EMAIL_TEMPLATE_IDS), emailTemplateOverrideSchema).optional(),
  // ML feature switches, read by services/mlFeatureFlags.ts (nested shape:
  // `settings.ml.<feature>.<flag>`). Partner value is the default every child
  // org inherits; an org sets the same key on its own settings to override.
  // PATCH /partners/me deep-merges `ml` one level, so each card section sends
  // only the feature block it owns (`ml.anomalies`, `ml.remediation_suggestions`)
  // and must send that block COMPLETE.
  ml: mlSettingsSchema.optional(),
  // Network Proxy transport (#8155). Partner-only: no org override, since
  // it chooses how every session of this partner is served. Read by
  // services/tunnelOriginOptIn.ts. Replaced wholesale (one field).
  networkProxy: z.object({ dedicatedTunnelOrigin: z.boolean().optional() }).strict().optional(),
});

// Scalar security limits a partner can clear back to "inherit" by sending null.
const PARTNER_SECURITY_CLEARABLE_KEYS = [
  'minLength',
  'complexity',
  'expirationDays',
  'sessionTimeout',
  'maxSessions',
] as const;

// #11823: brand colour / logo rules, enforced only on a value that CHANGES. Existing stored
// values (free-text colours, jpeg/webp or http logos from before validation) are never
// rewritten and must not block an unrelated settings save that re-sends them.
const BRANDING_FIELD_RULES = {
  primaryColor: { ok: (v: string) => PORTAL_PRIMARY_COLOR_PATTERN.test(v), message: 'Primary color must be a hex colour such as #2563eb' },
  secondaryColor: { ok: (v: string) => PORTAL_PRIMARY_COLOR_PATTERN.test(v), message: 'Secondary color must be a hex colour such as #0f766e' },
  logoUrl: { ok: isPortalLogoUrl, message: 'Logo must be a PNG image of at most 400 KB, or an https URL' },
} as const;

function invalidBrandingChanges(incoming: unknown, stored: unknown) {
  const next = (incoming ?? {}) as Record<string, unknown>;
  const prev = (stored ?? {}) as Record<string, unknown>;
  const issues: Array<{ path: string[]; message: string }> = [];
  for (const [field, rule] of Object.entries(BRANDING_FIELD_RULES)) {
    const value = next[field];
    if (typeof value !== 'string' || value === '' || value === prev[field]) continue;
    if (!rule.ok(value)) issues.push({ path: ['settings', 'branding', field], message: rule.message });
  }
  return issues;
}

const updatePartnerSettingsSchema = z.object({
  settings: partnerSettingsSchema.optional(),
  name: refuseReservedBrandName(z.string().min(1)).optional(),
  billingEmail: z.string().email().optional(),
  // Plain-text signature appended to outbound customer emails (quote sends).
  emailSignature: z.string().max(2000).nullable().optional(),
  inboundLocalPart: z
    .string()
    .max(63)
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, 'Use lowercase letters, numbers, and hyphens only')
    .nullable()
    .optional(),
  // #5075 W04 — which service-desk/billing module this partner runs. Unlike
  // `aiForOfficeEnabled` (platform-granted, writable only on PATCH /partners/:id),
  // this is the partner's own product choice, so it lives here and NOT on the
  // system-scoped partner schema.
  //
  // `external` is accepted by the API today even though the UI does not offer it
  // yet — the follow-on external service-desk feature turns the radio on without
  // needing an API change, and rejecting it here would make that a breaking one.
  serviceManagementMode: z.enum(['native', 'external', 'off']).optional(),
  serviceManagementPsaConnectionId: z.string().uuid().nullable().optional()
});

// Get own partner details (for partner-scoped users)
orgRoutes.get('/partners/me', requireScope('partner'), requirePartner, requireOrgRead, async (c) => {
  const auth = c.get('auth');

  const [partner] = await db
    .select(partnerPublicColumns())
    .from(partners)
    .where(and(eq(partners.id, auth.partnerId as string), isNull(partners.deletedAt)))
    .limit(1);

  if (!partner) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // #6111 — a session timeout stored above the 720-minute ceiling reads back clamped.
  // wispEnabled (Wisp W03): computed per request, not a column — the web nav gate
  // for the Wisp memory page, sat beside the platform-granted aiForOfficeEnabled.
  return c.json(withMaskedSettings({
    ...withPartnerPageSize(partner),
    settings: clampSessionTimeoutInSettings(partner.settings),
    wispEnabled: wispEnabled(),
  }));
});

// Candidates for the Inbound email card's default-assignee picker. Gated like
// the PATCH that saves the setting (minus MFA, which gates writes), so anyone
// who can save it can list who it accepts, without needing users:read.
orgRoutes.get(
  '/partners/me/default-assignee-candidates',
  requireScope('partner'),
  requirePartner,
  requireOrgWrite,
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: 'Full partner access required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const data = await listAssignableInboundDefaultUsers(auth.partnerId as string);
    return c.json({ data });
  },
);

orgRoutes.get('/partners/me/ip-allowlist/status', requireScope('partner'), requirePartner, requireOrgRead, async (c) => {
  const auth = c.get('auth');
  const partnerId = auth.partnerId as string;

  const currentIp = getTrustedClientIpOrUndefined(c) ?? null;
  const allowlist = await readPartnerAllowlist(partnerId);
  const enforced = ipAllowlistMode() === 'enforce' && allowlist.length > 0;
  const proxyTrustOk = currentIp !== null;

  // Typed against the shared contract so a field rename breaks this build too.
  const status: IpAllowlistStatus = {
    currentIp,
    proxyTrustOk,
    enforced,
    active: enforced && proxyTrustOk,
  };
  return c.json(status);
});

// Update own partner settings (for partner-scoped users)
orgRoutes.patch(
  '/partners/me',
  requireScope('partner'),
  requirePartner,
  requireOrgWrite,
  requireMfa(),
  async (c, next) => {
    if (!canManagePartnerWidePolicies(c.get('auth'))) {
      return c.json({ error: 'Full partner access required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    await next();
  },
  zValidator('json', updatePartnerSettingsSchema, (result, c) => {
    if (!result.success && result.error.issues.some((issue) => issue.path[0] === 'inboundLocalPart')) {
      return c.json({ error: 'Use lowercase letters, numbers, and hyphens only' }, 422);
    }
  }),
  async (c) => {
  const auth = c.get('auth');
  const body = c.req.valid('json');

  const trayError = preparePartnerTrayIconForWrite(body.settings);
  if (trayError) return c.json(trayError, 400);
  const partnerGroupIds = await partnerEnrollmentGroupIds(body.settings);
  if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

  // Agent/watchdog version pins (issue #2124) — reject unknown versions at save
  // time so a partner-locked pin can't silently freeze every child org's fleet.
  // Mirrors the org PATCH path; the zod schema already checked the shape.
  const pinError = await validateAgentVersionPins(body.settings?.defaults);
  if (pinError) {
    return c.json({ error: pinError }, 400);
  }

  // This endpoint always writes the merged settings, even on name-only edits.
  await lockMfaPolicySettings({ kind: 'partner', id: auth.partnerId! });

  // Get current partner to merge settings
  const [current] = await db
    .select()
    .from(partners)
    .where(and(eq(partners.id, auth.partnerId as string), isNull(partners.deletedAt)))
    .limit(1);

  if (!current) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // Merge settings (top-level shallow merge, except `security` and `ticketing` below)
  const currentSettings = (current.settings as Record<string, unknown>) || {};
  const brandingIssues = invalidBrandingChanges(body.settings?.branding, currentSettings.branding);
  if (brandingIssues.length > 0) {
    return c.json({ error: brandingIssues[0]!.message, details: brandingIssues }, 400);
  }
  if (body.settings) {
    const resolvedSecrets = resolveIncomingSettingsSecrets(body.settings, currentSettings);
    if (!resolvedSecrets.ok) {
      return c.json({ error: resolvedSecrets.error }, 400);
    }
    body.settings = resolvedSecrets.settings as typeof body.settings;
  }
  const newSettings: Record<string, unknown> = body.settings
    ? { ...currentSettings, ...body.settings }
    : { ...currentSettings };

  // Older Company tabs replace contact without the support fields. Keep those
  // two values on omission; a blank string explicitly restores the fallback.
  if (body.settings?.contact && currentSettings.contact && typeof currentSettings.contact === 'object') {
    const previous = currentSettings.contact as Record<string, unknown>;
    const contact = body.settings.contact;
    newSettings.contact = {
      ...(typeof previous.supportPhone === 'string' ? { supportPhone: previous.supportPhone } : {}),
      ...(typeof previous.supportEmail === 'string' ? { supportEmail: previous.supportEmail } : {}),
      ...contact,
    };
  }

  // Deep-merge the `security` sub-object: it carries many sibling fields (MFA
  // policy, session limits, ipAllowlist, ...), so a wholesale replace would let
  // a PATCH that merely omits `ipAllowlist` silently delete an active allowlist
  // (fail-open). Incoming security fields still override individually, and an
  // explicit `ipAllowlist: []` still clears the list deliberately.
  if (body.settings?.security) {
    foldAllowedMfaMethodsAlias(body.settings); // canonicalize before deep-merge
    const mergedSecurity: Record<string, unknown> = {
      ...((currentSettings.security as Record<string, unknown> | undefined) ?? {}),
      ...body.settings.security,
    };
    // An explicit null unsets the key (#8976) so it falls back to the inherited
    // default instead of persisting a literal null that readers must special-case.
    for (const key of PARTNER_SECURITY_CLEARABLE_KEYS) {
      if (mergedSecurity[key] === null) delete mergedSecurity[key];
    }
    newSettings.security = mergedSecurity;
  }

  // Deep-merge the `ticketing` sub-object one level for the same reason: today it
  // holds only `inbound` (the email-to-ticket settings card sends the COMPLETE
  // `inbound` object, so replacing that key wholesale is intended), but a future
  // sibling (e.g. `ticketing.outbound`) must NOT be silently wiped by a PATCH that
  // only carries `ticketing.inbound`. Sub-keys present in the body still override.
  if (body.settings?.ticketing) {
    newSettings.ticketing = {
      ...((currentSettings.ticketing as Record<string, unknown> | undefined) ?? {}),
      ...body.settings.ticketing,
    };
  }

  // W07 (#4176): `ticketing.aiReplies` is stored as `{ line, revision }`. The
  // revision is server-owned: it bumps whenever the stored line changes, so a
  // reply offered under the old wording carries a version the release can no
  // longer rebuild, and it holds instead of sending the old text.
  if (body.settings?.ticketing?.aiReplies) {
    const previous = readAiReplyDisclosureSettings(currentSettings);
    const nextLine = body.settings.ticketing.aiReplies.line ?? null;
    const revision = nextLine === previous.line ? previous.revision : previous.revision + 1;
    (newSettings.ticketing as Record<string, unknown>).aiReplies = { line: nextLine, revision };
  }

  // Deep-merge `timeTracking` one level for the same reason (W06 #3900): the
  // location-suggestions wave owns a sibling `timeTracking.locationSuggestions`
  // block, and a save that carries only `sessionSuggestions` must not wipe it.
  if (body.settings?.timeTracking) {
    newSettings.timeTracking = {
      ...((currentSettings.timeTracking as Record<string, unknown> | undefined) ?? {}),
      ...body.settings.timeTracking,
    };
  }

  // Deep-merge `topologyFeatureFlags` one level for the same reason: the flags
  // are independent booleans toggled one at a time from the UI, and a save that
  // carries only `{ ui: true }` must not wipe the other stored flags.
  if (body.settings?.topologyFeatureFlags) {
    newSettings.topologyFeatureFlags = {
      ...((currentSettings.topologyFeatureFlags as Record<string, unknown> | undefined) ?? {}),
      ...body.settings.topologyFeatureFlags,
    };
  }

  // Deep-merge `ml` one level: the AI-features card sends only the feature
  // block it owns (e.g. `ml.anomalies` or `ml.remediation_suggestions`), and
  // the sibling blocks must not be wiped by it.
  if (body.settings?.ml) {
    newSettings.ml = {
      ...((currentSettings.ml as Record<string, unknown> | undefined) ?? {}),
      ...body.settings.ml,
    };
  }

  let emailTemplateWarnings: RichTextStripWarning[] = [];
  if (body.settings?.emailTemplates) {
    const { templates, warnings } = normalizePartnerEmailTemplates(body.settings.emailTemplates);
    emailTemplateWarnings = warnings;
    newSettings.emailTemplates = {
      ...((currentSettings.emailTemplates as Record<string, unknown> | undefined) ?? {}),
      ...templates,
    };
  }

  // Normalise aiBudgets.alertThresholdPercents (sorted, deduped) before
  // persisting — this partner-wide write path is the equivalent of PUT
  // /ai/budget's per-org normalisation, and skipping it here would let the
  // partner-wide rungs be stored in whatever order the client submitted them,
  // which downstream isDeepStrictEqual-based lock comparisons are sensitive to.
  if (body.settings?.aiBudgets?.alertThresholdPercents != null) {
    newSettings.aiBudgets = {
      ...((newSettings.aiBudgets as Record<string, unknown> | undefined) ?? {}),
      alertThresholdPercents: normalizeAlertThresholds(body.settings.aiBudgets.alertThresholdPercents),
    };
  }

  // Tenant-isolation guard: defaultTriageOrgId is stored verbatim, but the
  // future auto-triage path will route mail INTO that org. A cross-partner id
  // here would route a partner's inbound mail to an org outside their tenant.
  // Validate it references an org in THIS partner (the read runs under the
  // request RLS context, so the partner_id equality is the security boundary).
  const triageOrgId = body.settings?.ticketing?.inbound?.defaultTriageOrgId;
  if (typeof triageOrgId === 'string') {
    const [orgOk] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, triageOrgId), eq(organizations.partnerId, auth.partnerId as string)))
      .limit(1);
    if (!orgOk) {
      return c.json({ error: 'defaultTriageOrgId must reference an organization in your partner' }, 400);
    }
  }

  // Default inbound assignee: every save that carries a user must name an
  // active member of THIS partner with ticket access
  // (isAssignableInboundDefaultUser; its partner_id predicates are the tenant
  // boundary), like defaultTriageOrgId above. The card re-sends the complete
  // inbound object, so a user who stopped qualifying after being picked must be
  // replaced or cleared before the card saves again; the card shows them as
  // unavailable. Ingest also re-checks per ticket.
  const nextDefaultAssignee = body.settings?.ticketing?.inbound?.defaultAssigneeUserId;
  if (typeof nextDefaultAssignee === 'string') {
    if (!(await isAssignableInboundDefaultUser(nextDefaultAssignee, auth.partnerId as string))) {
      return c.json({
        error: 'defaultAssigneeUserId must be an active member of your partner who can be assigned tickets',
        code: 'DEFAULT_ASSIGNEE_NOT_ASSIGNABLE',
      }, 400);
    }
  }

  // Enable-gate: turning the allowlist on (empty -> non-empty) requires that
  // the API can actually see real client IPs, otherwise enforcement would
  // silently fail open (false security).
  const prevAllowlist = ((((current.settings as Record<string, unknown>)?.security) as Record<string, unknown>)?.ipAllowlist) as string[] | undefined;
  const nextAllowlist = ((newSettings.security as Record<string, unknown>)?.ipAllowlist) as string[] | undefined;
  const turningOn = (!prevAllowlist || prevAllowlist.length === 0) && Array.isArray(nextAllowlist) && nextAllowlist.length > 0;
  if (turningOn && getTrustedClientIpOrUndefined(c) === undefined) {
    return c.json(
      {
        code: 'proxy_trust_required',
        error:
          'Configure proxy trust (TRUST_PROXY_HEADERS + TRUSTED_PROXY_CIDRS) before enabling the IP allowlist, so the API can see real client IPs.',
      },
      400,
    );
  }

  if (body.settings !== undefined) {
    const count = await countMfaPolicyLockouts({ kind: 'partner', id: auth.partnerId! }, newSettings);
    if (count) return c.json(mfaPolicyLockoutResponse(count), 409);
  }

  // #5075 W04 — Service Management mode. `external` binds a PSA connection that
  // must belong to THIS partner and be partner-wide (org_id IS NULL): a
  // cross-partner id here would point a partner's whole service desk at another
  // tenant's PSA credentials, and an org-scoped connection cannot serve every
  // org under the partner. The read runs under the request RLS context, so the
  // partner_id equality is a defence-in-depth check, not the only boundary.
  //
  // `native`/`off` FORCE the connection id to null rather than leaving whatever
  // was there: partners_service_management_connection_chk is a biconditional, so
  // a retained id would abort the UPDATE with 23514 (a 500 to the caller).
  let nextMode: 'native' | 'external' | 'off' | undefined;
  if (body.serviceManagementMode !== undefined) {
    nextMode = body.serviceManagementMode;
    if (nextMode === 'external') {
      const connectionId = body.serviceManagementPsaConnectionId;
      if (!connectionId) {
        return c.json({ error: 'External mode requires one of your partner-wide PSA connections' }, 400);
      }
      const [connectionOk] = await db
        .select({ id: psaConnections.id })
        .from(psaConnections)
        .where(and(
          eq(psaConnections.id, connectionId),
          eq(psaConnections.partnerId, auth.partnerId as string),
          isNull(psaConnections.orgId),
        ))
        .limit(1);
      if (!connectionOk) {
        return c.json({ error: 'External mode requires one of your partner-wide PSA connections' }, 400);
      }
    }
  } else if (body.serviceManagementPsaConnectionId !== undefined) {
    // A connection id with no mode alongside it can only ever contradict the
    // stored mode (native/off forbid one; external already has one), so refuse
    // rather than write a row the CHECK will reject with an opaque 500.
    return c.json({ error: 'serviceManagementPsaConnectionId requires serviceManagementMode' }, 400);
  }

  // Encrypt secret-bearing fields (e.g. remoteAccessProviders[*].password)
  // BEFORE writing. Without this, every PATCH from the UI would regress the
  // column to plaintext between deploy-day batch re-encrypt runs.
  const updateData: Record<string, unknown> = {
    settings: encryptColumnValueForWrite('partners', 'settings', newSettings),
    updatedAt: new Date()
  };

  if (nextMode !== undefined) {
    updateData.serviceManagementMode = nextMode;
    updateData.serviceManagementPsaConnectionId =
      nextMode === 'external' ? (body.serviceManagementPsaConnectionId as string) : null;
  }
  if (body.name) updateData.name = body.name;
  if (body.billingEmail) updateData.billingEmail = body.billingEmail;
  // Explicit null (or an all-whitespace value) clears the signature.
  if (body.emailSignature !== undefined) updateData.emailSignature = body.emailSignature?.trim() || null;
  if (body.inboundLocalPart !== undefined) {
    if (body.inboundLocalPart === null) {
      updateData.inboundLocalPart = null;
    } else {
      const candidate = body.inboundLocalPart.toLowerCase();
      if (RESERVED_INBOUND_LOCAL_PARTS.has(candidate)) {
        return c.json({ error: 'That inbound address is reserved' }, 422);
      }
      const clash = await db
        .select({ id: partners.id })
        .from(partners)
        .where(and(
          or(eq(partners.inboundLocalPart, candidate), eq(partners.slug, candidate)),
          ne(partners.id, auth.partnerId as string),
          isNull(partners.deletedAt)
        ))
        .limit(1);
      if (clash[0]) {
        return c.json({ error: 'That inbound address is already taken', code: ERROR_CODES.CONFLICT }, 409);
      }
      updateData.inboundLocalPart = candidate;
    }
  }

  // Keep the first-class `partners.timezone` column in sync with the legacy
  // `settings.timezone` JSONB key the UI writes (issue #1318). The column is the
  // source of truth for `resolveEffectiveTimezone`; the validator above already
  // guarantees a valid IANA zone here, and canonicalizeTimezone folds any UTC
  // casing ('utc' -> 'UTC') so the sentinel comparison in the resolver holds.
  if (typeof body.settings?.timezone === 'string' && body.settings.timezone.length > 0) {
    const canonicalTz = canonicalizeTimezone(body.settings.timezone);
    if (canonicalTz !== null) {
      updateData.timezone = canonicalTz;
    }
  }

  const [partner] = await db
    .update(partners)
    .set(updateData)
    .where(and(eq(partners.id, auth.partnerId as string), isNull(partners.deletedAt)))
    .returning(partnerPublicColumns());

  if (!partner) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // Invalidate the OAuth scope-policy cache so a change to
  // `settings.oauth_scope_policy.mcp_allowed_scopes` takes effect on the
  // next token mint without waiting for the 60s TTL.
  clearPartnerScopePolicyCache(partner.id);
  clearPartnerAllowlistCache(partner.id);
  // Partner defaults feed every org's agent update policy and topology flags
  // (#8053 heartbeat cache); a partner write can touch any of its orgs.
  invalidateAgentOrgSettingsCaches();

  // Caps or rungs changed fleet-wide: re-evaluate every org off-request (spec
  // §4.2 #3). Compare the value actually PERSISTED (post-normalisation) against
  // what was stored, not merely `!== undefined`: the settings card re-posts the
  // whole aiBudgets block on every save, so a presence check fans a full
  // partner-wide evaluation — one per org, each opening its own DB context —
  // out of an edit to some unrelated field. `isDeepStrictEqual` matches the
  // comparison `assertNotLocked` (services/effectiveSettings.ts) already uses
  // on this same JSONB, and normalisation above makes a reordered rung array a
  // true no-op rather than a spurious change.
  if (body.settings?.aiBudgets !== undefined && !isDeepStrictEqual(newSettings.aiBudgets, currentSettings.aiBudgets)) {
    void enqueueAiBudgetEvaluationForPartner(auth.partnerId as string).catch((err: unknown) => {
      console.error('[orgs] aiBudgets fan-out enqueue failed:', err instanceof Error ? err.message : err);
    });
  }

  const auditOrgId = await resolveAuditOrgIdForPartner(auth.partnerId);
  writeRouteAudit(c, {
    orgId: auditOrgId,
    action: 'partner.settings.update',
    resourceType: 'partner',
    resourceId: partner.id,
    resourceName: partner.name,
    details: { changedFields: Object.keys(body) }
  });

  if (emailTemplateWarnings.length > 0) {
    return c.json({ ...withMaskedSettings(withPartnerPageSize(partner)), warnings: emailTemplateWarnings });
  }
  return c.json(withMaskedSettings(withPartnerPageSize(partner)));
});

// --- Individual partner management (system-scoped) ---

orgRoutes.get('/partners/:id', requireScope('system'), requireOrgRead, async (c) => {
  const id = c.req.param('id')!;

  const [partner] = await db
    .select(partnerPublicColumns())
    .from(partners)
    .where(and(eq(partners.id, id), isNull(partners.deletedAt)))
    .limit(1);

  if (!partner) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  return c.json(withMaskedSettings(withPartnerPageSize(partner)));
});

orgRoutes.patch('/partners/:id', requireScope('system'), requireOrgWrite, requireMfa(), zValidator('json', updatePartnerSchema), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id')!;

  const data = c.req.valid('json');
  const trayError = preparePartnerTrayIconForWrite(data.settings);
  if (trayError) return c.json(trayError, 400);
  const partnerGroupIds = await partnerEnrollmentGroupIds(data.settings);
  if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

  const updates: Record<string, unknown> = { ...data, updatedAt: new Date() };

  if (Object.keys(data).length === 0) {
    return c.json({ error: 'No updates provided', code: ERROR_CODES.NO_UPDATES_PROVIDED }, 400);
  }

  if (data.slug !== undefined) {
    const clash = await db
      .select({ id: partners.id })
      .from(partners)
      .where(and(
        or(eq(partners.inboundLocalPart, data.slug), eq(partners.slug, data.slug)),
        ne(partners.id, id),
        isNull(partners.deletedAt)
      ))
      .limit(1);
    if (clash[0]) {
      return c.json({ error: 'That partner identifier is already in use', code: ERROR_CODES.CONFLICT }, 409);
    }
  }

  if (updates.settings !== undefined) {
    await lockMfaPolicySettings({ kind: 'partner', id });
    // Fold the legacy `security.allowedMfaMethods` alias into the canonical
    // `security.allowedMethods` before anything else touches settings. This
    // is a wholesale-replace path (updatePartnerSchema uses `settings: z.any()`),
    // so without this fold a caller sending the alias key here would persist
    // it verbatim as a second, un-canonicalized key — the resolver only reads
    // `security.allowedMethods`, so that would silently no-op the MFA-method
    // change (see foldAllowedMfaMethodsAlias above).
    updates.settings = foldAllowedMfaMethodsAlias(updates.settings);

    // Wholesale settings write: keep an active security.ipAllowlist unless the
    // caller explicitly clears it (see preserveIpAllowlistOnOmit).
    if (updates.settings && typeof updates.settings === 'object' && !Array.isArray(updates.settings)) {
      const [currentPartner] = await db
        .select()
        .from(partners)
        .where(and(eq(partners.id, id), isNull(partners.deletedAt)))
        .limit(1);
      const resolvedSecrets = resolveIncomingSettingsSecrets(updates.settings, currentPartner?.settings);
      if (!resolvedSecrets.ok) {
        return c.json({ error: resolvedSecrets.error }, 400);
      }
      updates.settings = resolvedSecrets.settings;
      if (currentPartner) {
        updates.settings = preserveIpAllowlistOnOmit(
          currentPartner.settings,
          updates.settings as Record<string, unknown>,
        );
        // settings.ai is owned by /ai/models/residency (one home, W04 #7602): a
        // wholesale settings write keeps the stored subtree and ignores any incoming one.
        const next = updates.settings as Record<string, unknown>;
        const stored = (currentPartner.settings as Record<string, unknown> | null)?.ai;
        if (stored === undefined) delete next.ai; else next.ai = stored;
        // settings.flows is owned by PUT /flows/limits (W05 #5220): same rule.
        keepOwnedSettingsSubtree(next, currentPartner.settings, 'flows');

        // Same contract as PATCH /partners/me: a default inbound assignee
        // must be an assignable member of THIS partner.
        const assigneeError = await defaultAssigneeSettingsError(next, id);
        if (assigneeError) {
          return c.json({ error: assigneeError, code: 'DEFAULT_ASSIGNEE_NOT_ASSIGNABLE' }, 400);
        }
      }

      // Keep the first-class `partners.timezone` column in sync with the
      // settings.timezone JSONB key on this system-scoped wholesale write — the
      // same mirroring PATCH /partners/me does (issue #1318). Without this, a
      // platform-admin settings write would update the JSONB key but leave the
      // column stale, and resolveEffectiveTimezone reads the column first, so
      // the partner-tz default would silently desync.
      //
      // updatePartnerSchema uses `settings: z.any()`, so unlike /partners/me
      // there is no zod IANA refine here. Validate the tz on the system path
      // too: an invalid value (e.g. 'Mars/Olympus_Mons') must be REJECTED, not
      // silently dropped — otherwise canonicalizeTimezone(null) skips the column
      // write while the garbage persists in the JSONB, the exact column<->
      // settings desync #1318 exists to prevent. canonicalizeTimezone folds any
      // UTC casing ('utc' -> 'UTC') and returns null for a non-IANA value.
      // Read the value BEFORE encryption (settings is plaintext here).
      const settingsObj = updates.settings as Record<string, unknown>;
      const rawTz = settingsObj.timezone;
      if (rawTz !== undefined && rawTz !== null) {
        const canonicalTz = canonicalizeTimezone(rawTz);
        if (canonicalTz === null) {
          return c.json({ error: 'Invalid IANA timezone in settings.timezone' }, 400);
        }
        // Write the canonical form back into settings so the JSONB and the
        // column hold the identical value (e.g. 'utc' is normalized to 'UTC' in
        // both places, never one casing in JSONB and another in the column).
        settingsObj.timezone = canonicalTz;
        updates.timezone = canonicalTz;
      }
    }
    const count = await countMfaPolicyLockouts({ kind: 'partner', id }, updates.settings);
    if (count) return c.json(mfaPolicyLockoutResponse(count), 409);

    // Encrypt secret-bearing fields in partners.settings before writing.
    updates.settings = encryptColumnValueForWrite('partners', 'settings', updates.settings);
  }

  const runPartnerUpdate = async () => {
    const [row] = await db
      .update(partners)
      .set(updates)
      .where(and(eq(partners.id, id), isNull(partners.deletedAt)))
      .returning(partnerPublicColumns());
    return row;
  };

  // #3996 — same ordering contract as the org route: a status write that ends
  // a partner drain locks and cancels the queued uninstalls in its OWN
  // transaction, because the moment the partner stops reading as `offboarding`
  // every agent under every one of its orgs is back on the ordinary claim
  // path. Scoped to exactly the statuses that abort below (`pending` is
  // deliberately not one of them — see the branch comments).
  const statusEndsPartnerDrain =
    'status' in data
    && (data.status === 'suspended' || data.status === 'churned' || data.status === 'active');
  // A suspension or churn cuts the partner's credentials, and offboarding
  // entry runs its drain revocation, only once the status write has matched
  // the partner, inside that write's transaction (the org update route
  // explains why): a cut that fails rolls the status back, and a write that
  // misses cuts nothing. Offboarding stamps and queues the drain only after.
  const statusRevokesPartnerAccess = 'status' in data
    && (data.status === 'suspended' || data.status === 'churned');
  let offboardingRevocation = null as Awaited<ReturnType<typeof revokePartnerAccessForOffboarding>> | null;
  // A cut, a drain revocation or a reactivation's restore runs in a second
  // transaction while this request holds the partner row it wrote. The slug
  // is a key column of that row (a plain unique constraint), so a write that
  // changes it takes the row FOR UPDATE, which blocks the KEY SHARE an org
  // merge's event insert takes on its partner: a merge that already holds
  // this partner's devices would wait on this request while the second
  // transaction waits on the merge. The status is therefore written without
  // the slug, and the slug in its own statement once that step is done.
  const slugAfterStatus = 'status' in data
    && (data.status === 'active' || data.status === 'offboarding' || statusRevokesPartnerAccess)
    && data.slug !== undefined
    ? data.slug
    : undefined;
  if (slugAfterStatus !== undefined) delete updates.slug;
  const writeThenCut = async () => {
    const row = await runPartnerUpdate();
    if (row && statusRevokesPartnerAccess) await revokePartnerTenantAccess(id);
    if (row && 'status' in data && data.status === 'offboarding') {
      offboardingRevocation = await revokePartnerAccessForOffboarding(id);
    }
    return row;
  };
  let partner = statusEndsPartnerDrain
    ? (await withDbTransaction(() => abortPartnerOffboardingAroundStatusChange(id, writeThenCut))).statusChange
    : await withDbTransaction(writeThenCut);

  if (!partner) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // Trust Center (Ruling 26): a slug/status change can publish or hide this partner's trust pages.
  if (data.slug !== undefined || data.status !== undefined) scheduleServingRefreshForPartner(partner.id, 'partner.update');

  // Invalidate the OAuth scope-policy cache (settings may have changed).
  clearPartnerScopePolicyCache(partner.id);
  // Settings writes can change security.ipAllowlist — drop the 30s cache so
  // enforcement picks up the new list immediately (mirrors /partners/me).
  if (data.settings !== undefined) {
    clearPartnerAllowlistCache(partner.id);
    // Partner defaults feed every org's agent update policy and topology flags
    // (#8053 heartbeat cache).
    invalidateAgentOrgSettingsCaches();
  }
  // Only the terminal-ish states sever the fleet. `pending` is reversible
  // (signup/billing limbo): severing would expire enrollment keys
  // irreversibly on a transient state, so it keeps every credential and only
  // closes the open agent connections under the partner (the tenant gate
  // refuses their reconnect until the partner is active again).
  let slugFailure: 'conflict' | 'error' | null = null;
  let drainSkipped = false;
  if ('status' in data && data.status === 'pending') {
    await closeAgentConnectionsForInactivePartner(partner.id);
  } else if (offboardingRevocation) {
    // #2774 — terminal-intent drain across every org under the partner:
    // users out now, agents narrowed to self_uninstall delivery until the
    // drain reaper severs and flips to churned. The queue step re-reads the
    // partner under its row lock and does nothing if it is not offboarding.
    drainSkipped = !(await queuePartnerOffboardingDrain(partner.id, auth.user?.id ?? null, offboardingRevocation));
  } else if ('status' in data && data.status === 'active') {
    // Reactivation: restore agent tokens this partner's revoke suspended. A
    // restore that fails answers 500 with the active status written and the
    // agents still locked out; asking again re-runs the restore.
    await restorePartnerTenantAccess(partner.id);
  }
  if (slugAfterStatus !== undefined) {
    // Only a slug claimed between the pre-check above and this statement
    // refuses here (409); any other failure of it answers 500. Either way
    // the status change and the step beside it are done, so the answer says
    // so instead of rolling the request back.
    try {
      const renamed = await withDbTransaction(async () => {
        const [row] = await db
          .update(partners)
          .set({ slug: slugAfterStatus, updatedAt: new Date() })
          .where(and(eq(partners.id, partner!.id), isNull(partners.deletedAt)))
          .returning(partnerPublicColumns());
        return row;
      });
      if (renamed) partner = renamed;
    } catch (error) {
      if (isPgUniqueViolation(error, 'partners_slug_unique')) {
        slugFailure = 'conflict';
      } else {
        console.error('[orgs] partner slug write after the status change failed:', error);
        captureException(error, c);
        slugFailure = 'error';
      }
    }
  }

  const auditOrgId = auth.orgId ?? await resolveAuditOrgIdForPartner(id);
  writeAuditEvent(c, {
    orgId: auditOrgId,
    actorId: auth.user?.id,
    actorEmail: auth.user?.email,
    action: 'partner.update',
    resourceType: 'partner',
    resourceId: partner.id,
    resourceName: partner.name,
    details: {
      changedFields: Object.keys(data).filter((field) => !(slugFailure && field === 'slug')),
      ...(drainSkipped ? { offboardingDrainSkipped: true } : {})
    }
  });

  if (slugFailure === 'conflict') {
    return c.json({
      error: 'That partner identifier is already in use; the other changes were applied',
      code: ERROR_CODES.CONFLICT,
    }, 409);
  }
  if (slugFailure === 'error') {
    return c.json({
      error: 'The partner identifier could not be saved; the other changes were applied',
    }, 500);
  }
  if (drainSkipped) {
    return c.json({
      error: 'The partner changed status before its offboarding could start; nothing was queued',
      code: ERROR_CODES.CONFLICT,
    }, 409);
  }
  return c.json(withMaskedSettings(withPartnerPageSize(partner)));
});

orgRoutes.delete('/partners/:id', requireScope('system'), requireOrgWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id')!;

  // Hard delete keeps the immediate-sever semantics; if a drain was in
  // progress, cancel its uninstalls so nothing lingers (no-op otherwise) —
  // locked and committed with the status write, never after it (#3996).
  // Credentials are cut once the delete has matched the partner, inside its
  // transaction, so a cut that fails leaves the partner undeleted and a
  // delete that misses cuts nothing (see the org update route).
  const { statusChange: partner } = await withDbTransaction(() => abortPartnerOffboardingAroundStatusChange(
    id,
    async () => {
      const [row] = await db
        .update(partners)
        .set({ status: 'churned', deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(partners.id, id), isNull(partners.deletedAt)))
        .returning();
      if (row) await revokePartnerTenantAccess(id);
      return row;
    }
  ));

  if (!partner) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  scheduleServingRefreshForPartner(partner.id, 'partner.delete');

  const auditOrgId = auth.orgId ?? await resolveAuditOrgIdForPartner(id);
  writeAuditEvent(c, {
    orgId: auditOrgId,
    actorId: auth.user?.id,
    actorEmail: auth.user?.email,
    action: 'partner.delete',
    resourceType: 'partner',
    resourceId: partner.id,
    resourceName: partner.name
  });

  return c.json({ success: true });
});

// --- Organizations (partner-scoped) ---

const listOrganizationsSchema = z.object({
  partnerId: z.string().guid().optional(),
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().optional(),
  // Archived orgs are invisible to the request's own RLS context by design, so
  // they are never part of the paginated query below — they are read through
  // the READ ONLY archived context and appended (see below).
  includeArchived: z.enum(['true', 'false']).optional()
});

/**
 * True when this page holds the tail of the paginated (live) result set, so
 * appended archived orgs land exactly once across a full page walk.
 * `apps/web/src/lib/fetchAllOrganizations.ts` walks every page and concatenates;
 * appending unconditionally would repeat every archived org on every page.
 *
 * The `pageLength > 0` clause is what makes the exact-multiple case behave:
 * with total=50 and limit=50, page 2 is empty but its offset (50) still
 * satisfies both inequalities, so it would append a SECOND copy. An empty page
 * is only the tail when it is also the first page (an empty result set).
 */
function isFinalOrganizationsPage(offset: number, pageLength: number, total: number): boolean {
  if (pageLength === 0 && offset !== 0) return false;
  return offset <= total && offset + pageLength >= total;
}

/**
 * Which archived orgs this caller may reach, or null for "none" — a partner
 * token carrying no partnerId gets null rather than `allPartners`, which is the
 * whole reason `ArchivedOrgScope` is a union instead of a nullable id.
 * Organization scope never reaches here (it returns earlier in the handler).
 *
 * No id-shape guard here, unlike the detail route below: neither input is a raw
 * path segment. `queryPartnerId` is zod `.guid()`-validated before the handler
 * runs, and `auth.partnerId` comes from the signed token — the same trust level
 * every other partner-scoped query in this file already assumes (the org-order
 * settings read, `resolveAuditOrgIdForPartner`, the list predicate itself).
 */
async function resolveArchivedOrgScope(
  auth: Pick<AuthContext, 'scope' | 'partnerId' | 'partnerOrgAccess' | 'user'>,
  queryPartnerId: string | undefined,
): Promise<ArchivedOrgScope | null> {
  if (auth.scope === 'system') {
    return queryPartnerId ? { kind: 'partner', partnerId: queryPartnerId } : { kind: 'allPartners' };
  }
  if (auth.scope !== 'partner' || !auth.partnerId) return null;
  // Archived orgs are absent from accessibleOrgIds by design, so the caller's
  // per-org selection has to come from the raw partner_users.org_ids list —
  // otherwise archiving an org WIDENS who can read it (full row incl. the
  // settings blob) to every member of the partner, including one who was 404'd
  // on that same org the day before. 'none'/unresolved fails closed to null.
  const reach = await resolvePartnerOrgReach(auth);
  if (reach.kind === 'allOfPartner') return { kind: 'partner', partnerId: auth.partnerId };
  if (reach.kind === 'selection') {
    return { kind: 'partnerSelection', partnerId: auth.partnerId, orgIds: reach.orgIds };
  }
  return null;
}

// Requests on GET /organizations that passed WITHOUT organizations:read and
// must be served the name-level projection only (see the gate below).
const nameLevelOrgListRequests = new WeakSet<Context>();

// Org-scope callers may read their OWN org's name-level row without the
// organizations:read permission (UI shell / tickets cold load, #1245 residual)
// — every org user implicitly needs their org's name to render the app shell.
// The handler's organization branch is hard-scoped to auth.orgId and projects
// to safe fields only.
//
// Partner-scope callers get full rows only with organizations:read. Without it
// (#9528: an org-restricted technician on a custom "Remote Control" role) they
// still need the NAMES of the orgs they can already reach — the top-nav org
// switcher and the /devices org filter are fed by this route — so they fall
// back to the same name-level projection, limited to auth.accessibleOrgIds and
// never including the archived block. organizations:read stays the permission
// for managing orgs and for reading full org rows.
//
// The strict gate is PROBED (its `next` only records success) rather than
// re-implemented, so whatever it grants keeps the full-row path and any
// non-403 failure still propagates. Automation principals never get the
// fallback: requirePermission denies them outright, and so does this gate.
// System scope is unchanged — it is not tied to an accessible-org set.
const requireOrgReadUnlessOwnOrg = async (c: Context, next: Next) => {
  const auth = c.get('auth') as AuthContext | undefined;
  if (!auth) throw new HTTPException(401, { message: 'Not authenticated' });
  if (auth.scope === 'organization') return next();
  if (auth.scope !== 'partner' || isAutomationPrincipal(auth)) return requireOrgRead(c, next);

  let granted = false;
  try {
    await requireOrgRead(c, async () => { granted = true; });
  } catch (err) {
    if (!(err instanceof HTTPException) || err.status !== 403) throw err;
  }
  if (!granted) nameLevelOrgListRequests.add(c);
  return next();
};

orgRoutes.get('/organizations', requireScope('organization', 'partner', 'system'), requireOrgReadUnlessOwnOrg, zValidator('query', listOrganizationsSchema), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { partnerId: queryPartnerId, search, includeArchived, ...pagination } = c.req.valid('query');
  const { page, limit, offset } = getPagination(pagination);
  const trimmedSearch = search?.trim();
  const searchCondition = trimmedSearch
    ? ilike(organizations.name, `%${escapeLike(trimmedSearch)}%`)
    : undefined;

  if (auth.scope === 'organization') {
    // Organization-scoped users can only see their own organization, and —
    // because they reach this route without organizations:read (see
    // requireOrgReadUnlessOwnOrg above) — only a name-level projection of it.
    // An unprojected select() here would leak ssoConfig, billingContact,
    // settings, maxDevices, etc. to roles that never held the permission.
    if (!auth.orgId) {
      return c.json({ data: [], pagination: { page, limit, total: 0 } });
    }
    const ownOrgCondition = and(eq(organizations.id, auth.orgId), isNull(organizations.deletedAt));
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(organizations)
      .where(ownOrgCondition);
    const data = await db
      .select({
        id: organizations.id,
        name: organizations.name,
        slug: organizations.slug,
        status: organizations.status
      })
      .from(organizations)
      .where(ownOrgCondition)
      .limit(limit)
      .offset(offset)
      .orderBy(organizations.createdAt, organizations.id);
    return c.json({
      data,
      pagination: { page, limit, total: Number(countResult[0]?.count ?? 0) }
    });
  }

  // `includeArchived` is an explicit opt-in for partner (and system) callers.
  // Archived orgs are NOT in `accessibleOrgIds` — `computeAccessibleOrgIds`
  // allowlists `active|trial` — so they cannot be folded into the query below;
  // they are read through the READ ONLY archived context and appended. A
  // partner-scope caller is hard-pinned to its own verified partner id; a
  // partner token with no partnerId gets nothing rather than every partner's.
  // #9528 — a partner caller admitted without organizations:read (see
  // requireOrgReadUnlessOwnOrg): name-level rows of its accessible orgs only.
  const nameLevelOnly = nameLevelOrgListRequests.has(c);
  const archivedScope = includeArchived === 'true' && !nameLevelOnly
    ? await resolveArchivedOrgScope(auth, queryPartnerId)
    : null;

  // The hidden 'quick_support' org is inside accessibleOrgIds by design (RLS),
  // so it has to be excluded from the paginated list — one shared `conditions`
  // covers both the count and the row query below.
  const notQuickSupport = notHiddenOrgType();
  let conditions;
  // A partner whose only orgs are archived reaches zero accessible ids. That
  // used to short-circuit the whole handler, which would have made
  // `includeArchived` silently return nothing for exactly the tenant it exists
  // to serve — so skip the live queries instead of the response.
  let noLiveOrgs = false;
  if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    noLiveOrgs = orgIds.length === 0;
    // An explicit impossible predicate, not `undefined`: the live queries are
    // skipped below, but a `where(undefined)` left behind by a future edit
    // would select the whole table. Fail closed even in dead code.
    conditions = noLiveOrgs
      ? sql`false`
      // Shared with the partner settings inheritance counts (#9170).
      : and(...partnerVisibleOrgConditions(orgIds), searchCondition);
  } else {
    // #4166 — system scope short-circuits every RLS predicate and this branch
    // carries NO status filter, so archive-lifecycle orgs already come back
    // from the live query. Once the caller opts into the archived block they
    // would be returned TWICE: once unflagged here, once flagged
    // `archived: true` from the READ ONLY door. Exclude them from the live
    // side — from the COUNT as well as the rows, and on every page, because
    // the append happens only on the last page while the duplicate would sit
    // on whichever page the live query put it.
    //
    // Without `includeArchived` nothing changes: a platform admin still sees
    // them (unflagged) in the live list, exactly as before.
    //
    // The partner branch above needs no equivalent — `accessibleOrgIds` never
    // contains an archive-lifecycle org in the first place.
    //
    // `not(...)` is free of the NULL trap that usually makes a negated
    // predicate drop rows: both columns it reads are NOT NULL (`status` is
    // `NOT NULL DEFAULT 'active'`, `offboarding_target` `NOT NULL DEFAULT
    // 'churn'`), so the inner expression is never NULL and `NOT` never yields
    // UNKNOWN.
    const notArchiveLifecycle = archivedScope ? not(archiveLifecycleCondition()) : undefined;
    conditions = queryPartnerId
      ? and(eq(organizations.partnerId, queryPartnerId), notQuickSupport, isNull(organizations.deletedAt), notArchiveLifecycle, searchCondition)
      : and(notQuickSupport, isNull(organizations.deletedAt), notArchiveLifecycle, searchCondition);
  }

  if (noLiveOrgs && archivedScope === null) {
    return c.json({
      data: [],
      pagination: { page, limit, total: 0 }
    });
  }

  const countResult = noLiveOrgs
    ? []
    : await db
        .select({ count: sql<number>`count(*)` })
        .from(organizations)
        .where(conditions);
  const count = countResult[0]?.count ?? 0;

  // Load the partner's preferred organization order BEFORE the page query.
  // It has to be part of the ORDER BY that LIMIT/OFFSET walks — applying it to
  // an already-selected page can only permute that page, so an org the partner
  // dragged to the top could never leave page 2 (#4004).
  // - partner scope: load own partner settings.
  // - system scope: only when a partnerId filter is in the query.
  // (organization scope already returned above — at most one row anyway.)
  let preferredOrder: string[] | undefined;
  let orderPartnerId: string | null = null;
  if (auth.scope === 'partner' && auth.partnerId) orderPartnerId = auth.partnerId;
  else if (auth.scope === 'system' && queryPartnerId) orderPartnerId = queryPartnerId;
  // Nothing to order when the live query never runs (archived-only partner).
  if (orderPartnerId && !noLiveOrgs) {
    try {
      const settingsRow = await withSystemDbAccessContext(async () => {
        const [row] = await db
          .select({ settings: partners.settings })
          .from(partners)
          .where(and(eq(partners.id, orderPartnerId as string), isNull(partners.deletedAt)))
          .limit(1);
        return row;
      });
      preferredOrder = (settingsRow?.settings as { organizationOrder?: string[] } | undefined)
        ?.organizationOrder;
    } catch (err) {
      // Soft-fail: if we can't load partner settings, fall back to createdAt
      // order so the list still renders. Surface the failure to stderr and
      // Sentry so a chronically broken partner_settings read is observable
      // on-call rather than silently degrading every list response.
      console.error('[orgs.list.partnerSettings] Failed to load partner settings for org ordering', {
        partnerId: orderPartnerId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, c);
    }
  }

  // One statement: the preferred order is the leading sort key and
  // `created_at, id` the tiebreaker, so LIMIT/OFFSET slices the intended
  // sequence. `buildOrganizationListQuery` owns that shape and is pinned on the
  // compiled SQL in `orgs.listQuery.test.ts`.
  if (nameLevelOnly) {
    // Same population, order and pagination as the full list — only the
    // projection differs, and no device counts or archived block ride along.
    const data = noLiveOrgs
      ? []
      : await buildOrganizationListQuery({
          conditions,
          limit,
          offset,
          preferredOrder,
          columns: {
            id: organizations.id,
            name: organizations.name,
            slug: organizations.slug,
            status: organizations.status,
          },
        });
    return c.json({ data, pagination: { page, limit, total: Number(count) } });
  }

  const ordered = noLiveOrgs
    ? []
    : await buildOrganizationListQuery({ conditions, limit, offset, preferredOrder });

  // Device count per organization. The list is where an MSP scans "how big is
  // each customer", and the web card renders `{{count}} devices` — with no
  // count in the payload that interpolated to a bare " devices" (#3699).
  //
  // ONE grouped query over the page's ids rather than a count per row. The
  // page can hold 100 orgs and `fetchAllOrganizations.ts` walks this endpoint
  // page by page, so a per-row count would repeat that scan 100x per page. It
  // is index-backed: `org_id` leads both `devices_org_id_status_idx` and
  // `devices_org_id_last_seen_at_idx`, and EXPLAIN on a populated deployment
  // takes the index, not a seq scan.
  //
  // Removed devices are excluded (#5315). `devices` has no soft-delete column,
  // but `status = 'decommissioned'` is the removal marker, and every device
  // surface a tech reads — the fleet list, the org record's Devices tab, its
  // Overview tile — hides those rows, so counting them here made this card the
  // odd one out. An org with no (live) devices is absent from the grouped
  // result, hence the `?? 0` rather than leaving it undefined — "0 devices" is
  // the truth for a new tenant, and undefined is what produced the blank label
  // in the first place.
  const pageOrgIds = ordered.map((org) => org.id);
  const deviceCounts = pageOrgIds.length
    ? await db
        .select({ orgId: devices.orgId, count: sql<number>`count(*)` })
        .from(devices)
        .where(and(
          inArray(devices.orgId, pageOrgIds),
          ne(devices.status, 'decommissioned'),
        ))
        .groupBy(devices.orgId)
    : [];
  const deviceCountByOrgId = new Map(
    deviceCounts.map((row) => [row.orgId, Number(row.count)])
  );

  const liveRows = ordered.map((org) => ({
    ...org,
    deviceCount: deviceCountByOrgId.get(org.id) ?? 0,
  }));

  // Archived orgs ride along on the LAST page only, so a full page walk
  // (fetchAllOrganizations.ts) sees each of them exactly once. They are not
  // counted in `pagination.total`: that number belongs to the paginated query,
  // and inflating it would make the walk ask for a page that doesn't exist.
  const archived = archivedScope
    && isFinalOrganizationsPage(offset, liveRows.length, Number(count))
    ? await listArchivedOrgs({ scope: archivedScope, search: trimmedSearch, limit })
    : null;

  return c.json({
    data: [...liveRows, ...(archived?.orgs ?? [])].map(withMaskedSettings),
    pagination: { page, limit, total: Number(count) },
    // Present only on the page that actually carries the archived block, so it
    // is never a claim about a page that didn't look. Archived orgs are capped
    // at `limit` rather than paginated (they are a separate read), and a silent
    // short list is the one outcome the archive view cannot afford.
    ...(archived ? { archivedTruncated: archived.truncated } : {})
  });
});

// PATCH /organizations/order — partner-level preferred order of org IDs.
// Persists to partners.settings.organizationOrder. Idempotent; the request
// body fully replaces the current order. Unknown IDs and IDs outside the
// partner are silently dropped after server-side validation against the
// partner's full org list.
//
// Path is a literal sub-segment (not /organizations/:id/...) so it must be
// registered above the dynamic :id routes in this file; Hono matches in
// registration order. Using `/order` rather than `/reorder` avoids any
// literal-vs-param ambiguity with a future hypothetical `/:action`.
const reorderOrganizationsSchema = z.object({
  orderedIds: z.array(z.string().guid()).max(10_000),
});

orgRoutes.patch(
  '/organizations/order',
  requireScope('partner'),
  requirePartner,
  requireOrgWrite,
  zValidator('json', reorderOrganizationsSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: 'Full partner access required', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    const { orderedIds } = c.req.valid('json');
    const partnerId = auth.partnerId as string;

    // Sanitize against the full set of non-deleted orgs that belong to this
    // partner — NOT against auth.accessibleOrgIds. A partner-admin token with
    // an RBAC-restricted org subset must still be able to persist an order
    // that covers every partner org; otherwise legitimate orgs would be
    // silently dropped from the saved order whenever the actor's scope is
    // narrower than the partner's full org list.
    //
    // Use withSystemDbAccessContext to bypass RLS for this admin-level read;
    // partner-scope authority has already been enforced by requireScope and
    // requirePartner above.
    const partnerOrgs = await withSystemDbAccessContext(async () =>
      db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.partnerId, partnerId), isNull(organizations.deletedAt)))
    );
    const validOrgIds = partnerOrgs.map((o) => o.id);
    const sanitized = sanitizeOrganizationOrder(orderedIds, validOrgIds);
    await lockMfaPolicySettings({ kind: 'partner', id: partnerId });

    const [current] = await db
      .select({ settings: partners.settings })
      .from(partners)
      .where(and(eq(partners.id, partnerId), isNull(partners.deletedAt)))
      .limit(1);
    if (!current) {
      return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }
    const currentSettings = (current.settings as Record<string, unknown>) || {};
    const newSettings = { ...currentSettings, organizationOrder: sanitized };

    const [partner] = await db
      .update(partners)
      .set({
        settings: encryptColumnValueForWrite('partners', 'settings', newSettings),
        updatedAt: new Date(),
      })
      .where(and(eq(partners.id, partnerId), isNull(partners.deletedAt)))
      .returning();
    if (!partner) {
      return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }

    const auditOrgId = await resolveAuditOrgIdForPartner(partnerId);
    writeRouteAudit(c, {
      orgId: auditOrgId,
      action: 'partner.organizationOrder.update',
      resourceType: 'partner',
      resourceId: partner.id,
      resourceName: partner.name,
      details: { count: sanitized.length },
    });

    return c.json({ organizationOrder: sanitized });
  },
);

/** Thrown inside the create-organization transaction to roll back an insert
 *  that a concurrent create pushed past `partner.maxOrganizations` — mirrors
 *  the identically-named class in `routes/partnerApi/provisioning.ts`. */
class OrgQuotaExceededError extends Error {
  constructor(readonly cap: number) {
    super('partner organization quota exceeded');
    this.name = 'OrgQuotaExceededError';
  }
}

/** Same tally `routes/partnerApi/provisioning.ts` uses for the same cap. */
async function countPartnerOrganizations(partnerId: string): Promise<number> {
  const [tally] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(organizations)
    .where(and(
      eq(organizations.partnerId, partnerId),
      isNull(organizations.deletedAt),
      notHiddenOrgType(),
    ));
  return tally?.value ?? 0;
}

orgRoutes.post('/organizations', requireScope('partner', 'system'), requireOrgWrite, requireMfa(), zValidator('json', createOrganizationSchema), async (c) => {
  const auth = c.get('auth');
  const data = c.req.valid('json');
  // M8: canonicalize the MFA allowed-methods alias on CREATE (see /partners).
  data.settings = foldAllowedMfaMethodsAlias(data.settings);
  const partnerGroupIds = await partnerEnrollmentGroupIds(data.settings);
  if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

  const createSecrets = resolveIncomingSettingsSecrets(data.settings, undefined);
  if (!createSecrets.ok) {
    return c.json({ error: createSecrets.error }, 400);
  }
  // settings.flows is owned by PUT /flows/limits (W05 #5220): a create cannot seed it.
  if (createSecrets.settings && typeof createSecrets.settings === 'object' && !Array.isArray(createSecrets.settings)) {
    keepOwnedSettingsSubtree(createSecrets.settings as Record<string, unknown>, undefined, 'flows');
  }

  let targetPartnerId: string | null = null;

  if (auth.scope === 'partner') {
    if (!auth.partnerId) {
      return c.json({ error: 'Partner context required to create organizations' }, 400);
    }
    if (data.partnerId && data.partnerId !== auth.partnerId) {
      return c.json({ error: 'Access denied to this partner', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    targetPartnerId = auth.partnerId;
  } else {
    targetPartnerId = data.partnerId ?? auth.partnerId;
    if (!targetPartnerId) {
      return c.json({ error: 'partnerId is required for system scope' }, 400);
    }
  }

  const [partnerRow] = await db
    .select({ currencyCode: partners.currencyCode, maxOrganizations: partners.maxOrganizations })
    .from(partners)
    .where(and(eq(partners.id, targetPartnerId), isNull(partners.deletedAt)))
    .limit(1);
  if (!partnerRow) {
    return c.json({ error: 'Partner not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // Same cap `POST /partner-api/organizations` already enforces
  // (partners.maxOrganizations, NULL = unlimited) — this human-facing route
  // had no quota at all, so a partner (or an org member with org-access-all
  // creating orgs) had no ceiling on how many orgs — and therefore how many
  // event-WS Redis subscriptions and how much other per-org fan-out — a
  // single partner could accumulate. Fast-path pre-check only; racy by
  // construction like the slug check just below, and backed the same way —
  // see the post-insert recount inside `insertOrganization()`.
  if (partnerRow.maxOrganizations != null) {
    const orgCount = await countPartnerOrganizations(targetPartnerId);
    if (orgCount >= partnerRow.maxOrganizations) {
      return c.json({ error: 'Organization quota reached for this partner', code: ERROR_CODES.LIMIT_REACHED }, 409);
    }
  }

  // #3967 — refuse a duplicate slug with a 409 before inserting. Backed by the
  // 23505 catch below, which is what actually closes the race.
  const slugConflict = await findOrgSlugConflict(targetPartnerId, data.slug);
  if (slugConflict) {
    return c.json({ error: orgSlugConflictMessage(slugConflict), code: ERROR_CODES.CONFLICT }, 409);
  }

  const insertValues = {
    partnerId: targetPartnerId,
    currencyCode: partnerRow.currencyCode,
    name: data.name,
    slug: data.slug,
    type: data.type,
    status: data.status,
    // The lifecycle engine owns some keys in this blob (prior status, purge
    // warning markers, the purge-retry counter). Never let a client seed them.
    settings: encryptColumnValueForWrite(
      'organizations',
      'settings',
      stripOrgLifecycleInternalSettings(createSecrets.settings)
    ),
    contractStart: data.contractStart ? new Date(data.contractStart) : null,
    contractEnd: data.contractEnd ? new Date(data.contractEnd) : null,
    billingContact: data.billingContact
  };
  // Creating a new organization is a tenant-creation op: the new row's id
  // can't be in the caller's accessible_org_ids yet, so the standard
  // breeze_has_org_access(id) INSERT/SELECT policies on organizations would
  // reject both the insert and its RETURNING read. The caller's
  // partner/system authority has already been checked above; escape the
  // request's auth-scoped tx via runOutsideDbContext and open a fresh
  // system-scoped tx for just this insert. Atomicity with the rest of the
  // handler isn't a concern — the only follow-up here is an audit write.
  const insertOrganization = () => runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const created = await db.insert(organizations).values(insertValues).returning();
      if (created[0]) await ensureDefaultProfile(insertValues.partnerId, partnerRow.currencyCode, db);
      // The `contacts` mirror is written inside this SAME system-scoped context,
      // for the same reason the insert above needs one: the new org's id is not
      // in the caller's accessible_org_ids yet, so breeze_has_org_access(org_id)
      // would reject the contacts INSERT exactly as it rejects the organizations
      // one. The insert wrote the request's blob; the sync files it as the
      // org's billing contact and re-projects the column from that contact,
      // and the response carries what was actually stored.
      if (created[0] && data.billingContact) {
        created[0].billingContact = await syncBillingContactRow(
          db, created[0].id, data.billingContact, 'staff', auth.user?.id ?? null, { auth, permissions: c.get('permissions') as UserPermissions | undefined },
        );
      }
      // Race-free quota enforcement, same trick `POST /partner-api/organizations`
      // uses: the insert's own AFTER trigger takes the partner discovery lock
      // EXCLUSIVE, so a concurrent same-partner org insert serializes on it
      // until COMMIT — by the time a second transaction's insert returns, the
      // first one's row is already visible to this READ COMMITTED recount.
      // Over the cap after the real insert -> throw, which rolls this whole
      // transaction (including the insert we just made) back.
      if (created[0] && partnerRow.maxOrganizations != null) {
        const recount = await countPartnerOrganizations(insertValues.partnerId);
        if (recount > partnerRow.maxOrganizations) {
          throw new OrgQuotaExceededError(partnerRow.maxOrganizations);
        }
      }
      return created;
    })
  );

  // The pre-check above is racy by construction; organizations_partner_slug_uniq
  // is what actually holds, so translate its violation into the same 409 rather
  // than letting a 23505 surface as a 500.
  let organization: Awaited<ReturnType<typeof insertOrganization>>[number] | undefined;
  try {
    [organization] = await insertOrganization();
  } catch (error) {
    if (error instanceof OrgQuotaExceededError) {
      // The transaction (including the over-cap insert) has already rolled back.
      return c.json({ error: 'Organization quota reached for this partner', code: ERROR_CODES.LIMIT_REACHED }, 409);
    }
    if (isPgUniqueViolation(error, ORG_SLUG_UNIQUE_INDEX)) {
      // Only reachable when a concurrent write claimed the slug between the
      // pre-check and this statement. Logged because a spike here means the
      // pre-check has stopped working, and a bare 409 would look identical to
      // ordinary user error in Sentry.
      console.warn(`[orgs] ${ORG_SLUG_UNIQUE_INDEX} race lost — duplicate slug rejected by the index, not the pre-check`);
      return c.json({ error: 'That organization slug is already in use', code: ERROR_CODES.CONFLICT }, 409);
    }
    throw error;
  }

  writeRouteAudit(c, {
    orgId: organization?.id,
    action: 'organization.create',
    resourceType: 'organization',
    resourceId: organization?.id,
    resourceName: organization?.name,
    details: { partnerId: organization?.partnerId, status: organization?.status, type: organization?.type }
  });

  return c.json(withMaskedSettings(organization), 201);
});

// --- Bulk org/site import (#3242) ---
//
// Preview → commit pipeline over services/orgImport. CSV is parsed client-side;
// the API takes JSON only, so the migration-toolkit scripts can call these
// directly. Unlike the single-record routes this composes, the import seam
// enumerates and can mutate ANY organization in the resolved partner while
// running under system DB context. Selected/none partner members therefore
// need an additional full-partner capability gate on both preview and commit.

const requireFullPartnerOrgImportAccess = async (c: Context, next: Next) => {
  const auth = c.get('auth') as AuthContext;
  if (!canManagePartnerWidePolicies(auth)) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE, code: ERROR_CODES.ACCESS_DENIED }, 403);
  }
  return next();
};

// Row shape lives in services/orgImport/schemas.ts so the PSA company-import
// route (#3246) accepts the byte-identical row contract.
const previewOrgImportSchema = z.object({
  // System scope only — partner scope always imports into its own partner.
  partnerId: z.string().guid().optional(),
  rows: z.array(importRowSchema).min(1).max(MAX_IMPORT_ROWS),
});

const commitOrgImportSchema = z.object({
  partnerId: z.string().guid().optional(),
  rows: z.array(commitImportRowSchema).min(1).max(MAX_IMPORT_ROWS),
  mode: z.enum(['skip', 'update']).default('skip'),
});

// The import creates SITES as well as orgs, so it is gated on sites:write in
// addition to orgs:write (#3242). Preview carries the same gate for an early,
// honest failure — a preview a caller could never commit is a trap.
orgRoutes.post('/import/preview', requireScope('partner', 'system'), requireOrgWrite, requireSiteWrite, requireMfa(), requireFullPartnerOrgImportAccess, zValidator('json', previewOrgImportSchema), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { rows, partnerId: bodyPartnerId } = c.req.valid('json');

  const resolved = resolveImportPartnerId(auth, bodyPartnerId, 'organizations');
  if ('error' in resolved) {
    return c.json({ error: resolved.error }, resolved.status);
  }

  const annotated = await previewOrgImport(rows, resolved.partnerId);
  return c.json({ rows: annotated });
});

orgRoutes.post('/import', requireScope('partner', 'system'), requireOrgWrite, requireSiteWrite, requireMfa(), requireFullPartnerOrgImportAccess, zValidator('json', commitOrgImportSchema), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { rows, mode, partnerId: bodyPartnerId } = c.req.valid('json');

  const resolved = resolveImportPartnerId(auth, bodyPartnerId, 'organizations');
  if ('error' in resolved) {
    return c.json({ error: resolved.error }, resolved.status);
  }

  const summary = await commitOrgImport(rows, resolved.partnerId, { userId: auth.user?.id ?? null }, mode);

  // Audit every org, site, and link created (and every reactivation/update).
  // Extracted to a shared helper (#3246) so the PSA company-import route emits
  // the identical trail — commitOrgImport writes no audit events of its own.
  writeOrgImportAudits(c, {
    summary,
    rows,
    partnerId: resolved.partnerId,
    source: 'org_import',
  });

  return c.json(summary);
});

orgRoutes.get('/organizations/:id', requireScope('partner', 'system'), requireOrgRead, async (c) => {
  const auth = c.get('auth') as AuthContext;
  const id = c.req.param('id')!;

  // Shape-check BEFORE anything touches the database. `id` is a raw path
  // segment and every lookup below feeds it to a `uuid` column, where a
  // non-UUID raises Postgres 22P02 — an uncaught 500 (and a Sentry event) that
  // any unauthenticated-shaped URL like `/organizations/undefined` can pump.
  // A malformed id cannot name a real org, so it is a 404, same as a valid id
  // for an org that doesn't exist.
  if (!PG_UUID_REGEX.test(id)) {
    return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // An archive-lifecycle org (`archived`, or mid-archive-drain `offboarding` —
  // #4166) is absent from `accessibleOrgIds` by design, so it fails
  // `canAccessOrg` and would 404 here. Serve it read-only instead — the archive
  // detail view (Restore + purge countdown) is the whole point of keeping the
  // tenant around. `loadArchivedOrg` re-checks the partner itself and collapses
  // "other partner" into the same null as "not archived", so a cross-partner id
  // still 404s and never becomes an existence oracle.
  if (auth.scope === 'partner' && !auth.canAccessOrg(id)) {
    const archivedScope = await resolveArchivedOrgScope(auth, undefined);
    const archived = archivedScope
      ? await loadArchivedOrg({ orgId: id, scope: archivedScope })
      : null;
    if (archived) return c.json(withMaskedSettings(archived));
    return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  const conditions = and(eq(organizations.id, id), isNull(organizations.deletedAt));

  const [organization] = await db
    .select()
    .from(organizations)
    .where(conditions)
    .limit(1);

  if (!organization) {
    return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // System scope never fails `canAccessOrg`, so an archive-lifecycle org
  // reaches it through the normal read (system scope short-circuits every RLS
  // predicate). Flag it the same way the partner branch above does, so clients
  // get one shape regardless of who asked — including the `offboarding` half of
  // an archive drain (#4166), which the list route now serves flagged for both
  // scopes.
  // Additive field for the org billing settings screen's inherited tax-rate
  // control (settings consolidation, W02-WEB / M10). Read in the AMBIENT
  // request context — no escalation: this route already requires `partner` or
  // `system` scope, and `partners` RLS grants a partner-scoped actor its own
  // partner row, so `readWithPartnerAxisVisibility` would buy nothing here.
  // #6229 adds the partner's payment terms the same way, for the org's
  // payment-terms InheritedField (org `invoiceTermsDays` NULL = inherit this).
  // #7510 adds the partner currency — NOT an inherited value (org
  // `currency_code` is NOT NULL, stamped at creation); the org Billing tab
  // names it only to say the partner default applies to new organizations.
  const [partnerRow] = await db
    .select({ defaultTaxRate: partners.defaultTaxRate, invoiceTermsDays: partners.invoiceTermsDays, currencyCode: partners.currencyCode })
    .from(partners)
    .where(eq(partners.id, organization.partnerId))
    .limit(1);
  const partnerDefaultTaxRate = partnerRow?.defaultTaxRate ?? null;
  const partnerDefaultInvoiceTermsDays = partnerRow?.invoiceTermsDays ?? null;
  const partnerDefaultCurrencyCode = partnerRow?.currencyCode ?? null;

  if (isArchiveLifecycleRow(organization)) {
    return c.json({ ...withMaskedSettings(organization), archived: true as const, partnerDefaultTaxRate, partnerDefaultInvoiceTermsDays, partnerDefaultCurrencyCode });
  }

  return c.json({ ...withMaskedSettings(organization), partnerDefaultTaxRate, partnerDefaultInvoiceTermsDays, partnerDefaultCurrencyCode });
});

orgRoutes.get('/organizations/:id/effective-settings',
  requireScope('organization', 'partner', 'system'),
  requireOrgReadOrOwnOrgRead({ orgIdFrom: { param: 'id' } }),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const id = c.req.param('id')!;

    if (auth.scope === 'organization' && id !== auth.orgId) {
      return c.json({ error: 'Access denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    if (auth.scope === 'partner' && !auth.canAccessOrg(id)) {
      return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }

    const result = await getEffectiveOrgSettings(id);
    // #13578 — an organization user admitted without organizations:read gets
    // only what the shell needs from its own org: the effective idle sign-out
    // timeout it is already subject to. Not the rest of the security policy
    // (IP allowlist), notifications, defaults, branding, AI budget, locks or
    // the approval timeout, which stay behind organizations:read.
    if (isOwnOrgOnlyRead(c)) {
      const security = result.effective.security as Record<string, unknown> | undefined;
      return c.json({ effective: { security: { sessionTimeout: security?.sessionTimeout } } });
    }
    // #6475 — the interactive AI approval timeout is inherit-with-override
    // (org wins), so it is resolved by its own resolver rather than through
    // getEffectiveOrgSettings' partner-locks merge, and reported separately:
    // { minutes, source, inheritedMinutes, inheritedSource } for the org UI's
    // "Inherit (…)" label.
    const aiApprovalTimeout = await getAiApprovalTimeout(id);
    return c.json({ ...result, effective: maskSettingsSecrets(result.effective), aiApprovalTimeout });
  }
);

// #2879 — statuses a partner may move a SUSPENDED org to through the narrow
// lifecycle exception in updateOrgHandler. Deliberately excludes:
//   - 'suspended' (no-op),
//   - 'churned'   (jumping a suspended org straight to churned would skip the
//                  offboarding drain and strand agents with no self_uninstall
//                  delivery — the drain reaper flips offboarding→churned),
//   - 'pending'   (not an exit state).
const SUSPENDED_LIFECYCLE_EXIT_STATUSES: readonly string[] = ['active', 'trial', 'offboarding'];

/**
 * #2879 — suspended→offboarding (and suspended→active/trial reactivation) was
 * unreachable: computeAccessibleOrgIds filters partner visibility to
 * active/trial orgs, so a suspended org 404s on PATCH /organizations/:id and
 * the partner can never offboard (or reactivate) a customer it suspended —
 * a one-way door that made #2808's drain-entry fix dead code on the real path.
 *
 * This is a deliberately NARROW override: it only ever authorizes a
 * status-only payload moving a suspended, partner-owned org to a lifecycle
 * exit state. Suspended orgs stay invisible to every other route and to
 * general accessible-org computation — suspension continues to cut off
 * access everywhere else.
 */
async function canApplySuspendedOrgLifecycleTransition(
  auth: AuthContext,
  orgId: string,
  data: Record<string, unknown>
): Promise<boolean> {
  // Status-only: nothing else (name/settings/billing) may ride along on the
  // override — editing a suspended org's data stays blocked.
  const keys = Object.keys(data);
  if (keys.length !== 1 || keys[0] !== 'status') return false;
  if (typeof data.status !== 'string' || !SUSPENDED_LIFECYCLE_EXIT_STATUSES.includes(data.status)) {
    return false;
  }
  if (!auth.partnerId) return false;
  // partner_users.org_access 'none' (or an unresolved membership) fails closed.
  if (auth.partnerOrgAccess !== 'all' && auth.partnerOrgAccess !== 'selected') return false;

  // The suspended org is invisible to this request's RLS context (it is
  // excluded from accessibleOrgIds), so the ownership check must run under a
  // fresh system-scope transaction. Every predicate is equality-keyed by the
  // caller's own partnerId/userId, so this can only surface facts about the
  // caller's own tenant — never another partner's.
  return runOutsideDbContext(() =>
    withSystemDbAccessContext(async () => {
      const [org] = await db
        .select({ partnerId: organizations.partnerId, status: organizations.status })
        .from(organizations)
        .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
        .limit(1);
      if (!org || org.partnerId !== auth.partnerId || org.status !== 'suspended') {
        return false;
      }
      if (auth.partnerOrgAccess === 'selected') {
        // 'selected' users only get the override for orgs in their selection
        // (computeAccessibleOrgIds can't tell us — it already filtered the
        // suspended org out — so re-read the raw selection list).
        const [membership] = await db
          .select({ orgIds: partnerUsers.orgIds })
          .from(partnerUsers)
          .where(and(eq(partnerUsers.userId, auth.user.id), eq(partnerUsers.partnerId, auth.partnerId!)))
          .limit(1);
        if (!(membership?.orgIds ?? []).includes(orgId)) return false;
      }
      return true;
    })
  );
}

/**
 * Statuses whose ONLY exit is the dedicated lifecycle endpoint. Nothing guarded
 * the SOURCE side of a status write before this: the update schema excludes
 * archived/purging/merging as a TARGET, but for system scope `conditions` is
 * just `id = ? AND deleted_at IS NULL`, and an archived org has
 * `deleted_at IS NULL`.
 *
 * So `PATCH /organizations/:id {status:'active'}` succeeded on an archived org
 * and took the reactivation branch — which calls `restoreOrganizationTenantAccess`,
 * and that lifts only `agentTokenSuspendedReason = 'tenant_suspended'`. Wave 4
 * tags the archived fleet `org_archived`, which only `liftArchiveSuspension`
 * clears. Result: the org is active, RLS-visible and billable, with every
 * device permanently 401ing for no operator-visible reason and stale
 * `archived_at`/`purge_at`/`offboarding_target` still stamped on a live row.
 * For `purging` it is worse — un-fencing a tenant whose erasure cascade is
 * already deleting tables, and hiding it from the recovery backstop.
 */
/**
 * The frozen set as a value list, for re-asserting the guard inside the
 * UPDATE's own WHERE. `satisfies` proves at compile time that each entry is a
 * real `org_status` member, so a typo cannot silently produce a predicate that
 * excludes nothing.
 *
 * `notInArray` over `organizations.status` is safe from the NULL trap
 * (`NOT (...)` drops NULL rows): the column is `NOT NULL DEFAULT 'active'`.
 */
type OrgStatusValue = (typeof organizations.$inferSelect)['status'];
const LIFECYCLE_FROZEN_ORG_STATUS_VALUES = ['archived', 'purging', 'merging'] as const satisfies readonly OrgStatusValue[];

const LIFECYCLE_FROZEN_ORG_STATUSES: Record<
  (typeof LIFECYCLE_FROZEN_ORG_STATUS_VALUES)[number],
  string
> = {
  archived:
    'Organization is archived — restore it with POST /orgs/organizations/:id/restore; its status cannot be changed directly.',
  purging:
    'Organization is purging and can no longer be restored; its status cannot be changed.',
  merging:
    'Organization is being merged — use the organization merge endpoints; its status cannot be changed directly.',
};

/** The refusal message for a status, or undefined when it is not frozen. */
function lifecycleFrozenMessage(status: string | null | undefined): string | undefined {
  if (!status) return undefined;
  return (LIFECYCLE_FROZEN_ORG_STATUSES as Record<string, string | undefined>)[status];
}

/**
 * The org's CURRENT status, read under a system context because a frozen org is
 * outside every request's accessible set. Only called when a status write was
 * actually requested, so ordinary org edits pay nothing.
 */
async function readOrgLifecycleStatus(orgId: string): Promise<string | null> {
  const [org] = await runOutsideDbContext(() =>
    withSystemDbAccessContext(() =>
      db
        .select({ status: organizations.status })
        .from(organizations)
        .where(and(eq(organizations.id, orgId), isNull(organizations.deletedAt)))
        .limit(1)
    )
  );
  return org?.status ?? null;
}

// #2879 — a membership-less platform admin resolves no role row in
// getUserPermissions (permissions derive only from partner/org memberships),
// so requirePermission 403s ("No permissions found") and system scope cannot
// drive org lifecycle transitions either. scope='system' is only minted for —
// and live-bound to — users with isPlatformAdmin=true (authMiddleware SR2-02),
// and platformAdminMiddleware (/admin/*) already treats that flag as the
// grant, so this mirrors the established authority model. Applied ONLY to the
// org update route, not globally.
const requireOrgWriteOrPlatformAdmin = markPermissionGate(async (c: Context, next: Next) => {
  const auth = c.get('auth') as AuthContext | undefined;
  if (auth?.scope === 'system' && auth.user?.isPlatformAdmin === true) {
    // requirePermission is skipped here, and with it the `permissions` it
    // stores; checks further in (the billing contact's report-recipient rule)
    // read them, so resolve them the way requirePermission does.
    if (!c.get('permissions')) {
      const userPerms = await getUserPermissions(auth.user.id, {
        partnerId: auth.partnerId || undefined,
        orgId: auth.orgId || undefined,
        scope: auth.scope
      });
      if (userPerms) c.set('permissions', userPerms);
    }
    return next();
  }
  return requireOrgWrite(c, next);
}, 'orgs:write|platform-admin');

const updateOrgHandler = [requireScope('partner', 'system'), requireOrgWriteOrPlatformAdmin, requireMfa(), zValidator('json', updateOrganizationSchema), async (c: any) => {
  const auth = c.get('auth') as AuthContext;
  const id = c.req.param('id')!;
  const data = c.req.valid('json');

  const partnerGroupIds = await partnerEnrollmentGroupIds(data.settings);
  if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);

  // #2879 — suspended orgs are outside canAccessOrg/accessibleOrgIds, so a
  // partner-scope status-only lifecycle transition (suspended→offboarding /
  // reactivation) gets one narrow escape hatch; anything else stays a 404.
  let suspendedLifecycleOverride = false;
  if (auth.scope === 'partner' && !auth.canAccessOrg(id)) {
    suspendedLifecycleOverride = await canApplySuspendedOrgLifecycleTransition(auth, id, data);
    if (!suspendedLifecycleOverride) {
      return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }
  }

  // The holding org and the partner's Quick Support org are managed by
  // Breeze; the shared guard refuses both on every generic surface.
  const managedRefusal = await managedOrgRefusal(id);
  if (managedRefusal) {
    return c.json(managedRefusal, 409);
  }

  if (data.settings !== undefined) {
    await lockMfaPolicySettings({ kind: 'organization', id });
  }

  // Wave 4 introduces the frozen statuses, so it owns the guard on the way OUT.
  // Deliberately AFTER the partner-scope 404 above: a partner caller can only
  // reach here for an org it may already see, so refusing with a 409 that names
  // the status can never become a cross-tenant existence oracle. In practice
  // this bites system/platform-admin scope, which is exactly the caller that
  // would "unarchive" a customer by flipping status in an admin surface.
  if (data.status !== undefined) {
    const currentStatus = await readOrgLifecycleStatus(id);
    const frozen = lifecycleFrozenMessage(currentStatus);
    if (frozen) {
      return c.json({ error: frozen, code: 'ORG_LIFECYCLE_FROZEN', currentStatus }, 409);
    }
  }

  if (data.settings) {
    const settingsObj = data.settings as Record<string, unknown>;
    foldAllowedMfaMethodsAlias(data.settings);

    // Reject a malformed agent-update maintenance window before any DB work
    // (issue #1963). This is the path getOrgAgentUpdatePolicy reads, so without
    // this check a typo'd window would silently fail the heartbeat gate open.
    // The org `settings` blob is `z.any()`, so the window is the one field
    // validated explicitly here rather than in updateOrganizationSchema.
    const defaults = settingsObj.defaults;
    if (defaults && typeof defaults === 'object') {
      const mw = (defaults as Record<string, unknown>).maintenanceWindow;
      // null/undefined clears the window (treated as the always state); any
      // present value must be a valid window string.
      if (mw !== undefined && mw !== null && (typeof mw !== 'string' || !isValidMaintenanceWindow(mw))) {
        return c.json({ error: MAINTENANCE_WINDOW_ERROR_MESSAGE }, 400);
      }

      // Agent/watchdog version pins (issue #2124) — reject unknown versions at
      // save time. Same rationale as the window check: the org `settings` blob
      // is `z.any()`, so pins are validated explicitly here rather than in the
      // schema, and this is the path getOrgAgentUpdateConfig reads at heartbeat.
      const pinError = await validateAgentVersionPins(defaults);
      if (pinError) {
        return c.json({ error: pinError }, 400);
      }

      // Enrollment link defaults/cap (issue #2776) — same reason as the window
      // and pin checks above: the org `settings` blob is z.any(), so nothing
      // validates these three fields structurally until here. A `null` value is
      // rejected (not treated as "clear my override") rather than stored: the
      // schema's fields are optional-only, not nullable, so `null` fails parse
      // and this 400s before reaching the DB — keeping the resolver's `'field'
      // in obj` presence check safe from a stored null that would otherwise
      // fall through to the product default instead of the partner's value.
      const enrollmentParsed = enrollmentDefaultsSchema.safeParse(
        (defaults as Record<string, unknown>) ?? {},
      );
      if (!enrollmentParsed.success) {
        return c.json({ error: 'Invalid enrollment defaults', details: enrollmentParsed.error.issues }, 400);
      }
    }

    // #6475 — the org override for the interactive AI approval timeout. The
    // org `settings` blob is z.any(), so validate the block explicitly (same
    // reason as the defaults checks above). Deliberately NOT in the partner-
    // lock loop below: this is inherit-with-override and the org wins.
    // Omitting the key (or `{}`) inherits the partner default.
    if (settingsObj.aiApprovals !== undefined) {
      const parsed = aiApprovalSettingsSchema.safeParse(settingsObj.aiApprovals);
      if (!parsed.success) {
        return c.json({ error: 'Invalid AI approval settings', details: parsed.error.issues }, 400);
      }
    }

    // #6111 — security.sessionTimeout ceiling (the org settings blob is z.any()).
    const sessionTimeoutError = sessionTimeoutSettingsError(settingsObj);
    if (sessionTimeoutError) {
      return c.json({ error: sessionTimeoutError }, 400);
    }

    // Enforce partner locks on settings categories (after auth check).
    for (const category of ['security', 'notifications', 'eventLogs', 'defaults', 'branding']) {
      if (settingsObj[category] && typeof settingsObj[category] === 'object') {
        // Pass the submitted VALUES, not just the field names: assertNotLocked
        // only rejects a locked field whose value actually diverges from the
        // partner's, so re-submitting the enforced value is a permitted no-op
        // (issue #2752 — this handler receives the org's whole settings blob on
        // every save, so a name-only check 403'd untouched categories).
        let fields = settingsObj[category] as Record<string, unknown>;
        // Issue #2124: `agentVersionPins` is INHERIT-WITH-OVERRIDE, not partner-
        // locked — an org may override the partner's pinned version (that's what
        // lets a partner pilot a new version on one org). So it is deliberately
        // exempt from the lock model here; a partner pin is only a default, and
        // getOrgAgentUpdateConfig resolves org-over-partner. Do NOT "fix" this
        // back to a lock without a per-field enforcement flag.
        //
        // Issue #2776: the two enrollment default VALUES are likewise
        // inherit-with-override — a partner sets a house default, an org may
        // deviate for a customer with different staging needs. The CAP
        // (maxEnrollmentLinkTtlMinutes) is deliberately NOT exempt: a ceiling
        // an org can raise is not a ceiling.
        if (category === 'defaults') {
          fields = { ...fields };
          delete fields.agentVersionPins;
          delete fields.defaultEnrollmentTtlMinutes;
          delete fields.defaultEnrollmentDeviceCount;
        }
        await assertNotLocked(id, category, fields);
      }
    }
  }

  if (Object.keys(data).length === 0) {
    return c.json({ error: 'No updates provided', code: ERROR_CODES.NO_UPDATES_PROVIDED }, 400);
  }

  // #3967 — same per-partner slug guard as create. The org's own partner is
  // resolved under a system context rather than taken from `auth.partnerId`,
  // which is null for a system-scope caller and would silently scope the clash
  // query to the wrong tenant.
  if (data.slug !== undefined) {
    const [target] = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() =>
        db
          .select({ partnerId: organizations.partnerId })
          .from(organizations)
          .where(and(eq(organizations.id, id), isNull(organizations.deletedAt)))
          .limit(1)
      )
    );
    if (!target) {
      return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
    }
    const slugConflict = await findOrgSlugConflict(target.partnerId, data.slug, id);
    if (slugConflict) {
      return c.json({ error: orgSlugConflictMessage(slugConflict), code: ERROR_CODES.CONFLICT }, 409);
    }
  }

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (data.name !== undefined) updates.name = data.name;
  if (data.slug !== undefined) updates.slug = data.slug;
  if (data.type !== undefined) updates.type = data.type;
  if (data.status !== undefined) updates.status = data.status;
  // Execution plane W05 (spec §8). The handler's writeRouteAudit already
  // records `changedFields: Object.keys(data)`, so flipping this is attributable
  // with no further change — which is the point for a consent flag.
  if (data.aiExternalProcessing !== undefined) {
    updates.aiExternalProcessing = data.aiExternalProcessing;
  }
  if (data.settings !== undefined) {
    const count = await countMfaPolicyLockouts({ kind: 'organization', id }, data.settings);
    if (count) return c.json(mfaPolicyLockoutResponse(count), 409);

    // This write replaces `settings` WHOLESALE, and the settings editor
    // re-posts the whole blob as it was read — secrets included, as the
    // masked marker. Resolve those against the stored settings so the write
    // keeps them, and refuse a log-forwarding destination moved to a new
    // origin while a stored credential would follow it instead of being
    // re-entered (same contract as credentialOriginBinding.ts).
    const [currentOrg] = await db
      .select({ settings: organizations.settings })
      .from(organizations)
      .where(eq(organizations.id, id))
      .limit(1);
    const resolvedSecrets = resolveIncomingSettingsSecrets(data.settings, currentOrg?.settings);
    if (!resolvedSecrets.ok) {
      return c.json({ error: resolvedSecrets.error }, 400);
    }

    // A client payload naming a lifecycle-internal key would become that
    // key's stored value. Strip them first: a preseeded
    // `purgingRecoveryAttempts` would neuter the purge-retry ceiling, and a
    // preseeded `archivePriorStatus`/`mergePriorStatus` would choose what a
    // later restore/unfence reactivates the tenant AS.
    // Encrypt secret-bearing fields (e.g. logForwarding.elasticsearchApiKey)
    // before writing organizations.settings. See encryptedColumnRegistry.
    const orgSettingsNext = stripOrgLifecycleInternalSettings(resolvedSecrets.settings);
    // settings.flows is owned by PUT /flows/limits (W05 #5220; orgs:write is
    // not automations:write): the wholesale write keeps the stored block.
    if (orgSettingsNext && typeof orgSettingsNext === 'object' && !Array.isArray(orgSettingsNext)) {
      keepOwnedSettingsSubtree(orgSettingsNext as Record<string, unknown>, currentOrg?.settings, 'flows');
    }
    updates.settings = encryptColumnValueForWrite('organizations', 'settings', orgSettingsNext);
  }
  // `billingContact` is deliberately NOT in this UPDATE. It is written by
  // syncBillingContactRow in runUpdate below, only after this guarded UPDATE
  // (the #2879 override path re-asserts partner-ownership and suspended-status
  // in its own WHERE) has matched and so holds the org row lock. The sync edits
  // the BILLING contact — the org-level contact holding the `billing` role,
  // never the primary — and re-projects the column from it. Writing the
  // request's value here first would also break that contact's selection:
  // with several billing contacts, the "current recipient" tiebreak reads this
  // column, and would compare against the new address instead of the old one.
  // `updates` always carries `updatedAt`, so a billingContact-only PATCH still
  // runs (and locks) the guarded UPDATE.
  if (data.contractStart !== undefined) {
    updates.contractStart = data.contractStart ? new Date(data.contractStart) : null;
  }
  if (data.contractEnd !== undefined) {
    updates.contractEnd = data.contractEnd ? new Date(data.contractEnd) : null;
  }

  // #2879 — the override path re-asserts, in the UPDATE itself, exactly the
  // facts canApplySuspendedOrgLifecycleTransition checked (partner-owned AND
  // still suspended), so a concurrent change between check and write can only
  // produce a 0-row update → 404, never a write to an org that stopped
  // qualifying. It must also run under a system context: the request's
  // partner RLS context can't see the suspended org, so the same UPDATE
  // would silently match 0 rows there.
  // The pre-read guard above is a SEPARATE statement, so on its own it is only
  // advisory: an org can transition into archived/purging/merging between that
  // read and this UPDATE (an archive request, the purge sweeper's CAS, or a
  // merge fence all race it), and the base WHERE checks nothing but id +
  // deleted_at. Re-assert the frozen set IN the mutation so the race loses with
  // 0 rows instead of writing a status onto a frozen tenant. Only applied to a
  // status write — a frozen org is not otherwise this guard's business.
  // (The override branch already pins status = 'suspended', which excludes the
  // frozen set by construction.)
  const notLifecycleFrozen = data.status === undefined
    ? undefined
    : notInArray(organizations.status, [...LIFECYCLE_FROZEN_ORG_STATUS_VALUES]);
  // The caller's tenant scope, carried in the UPDATE itself: the drain abort
  // runs this UPDATE in a fresh system context when the org is outside the
  // request's accessible set (inCallerOrSystemDbContext), outside the
  // request's RLS context, so the WHERE must refuse an org the caller could
  // not write under that context (0 rows, and writeThenCut cuts nothing).
  // System scope needs none. The override branch pins its partner below.
  const callerOrgScope = auth.scope === 'system'
    ? undefined
    : and(
        auth.partnerId ? eq(organizations.partnerId, auth.partnerId) : sql`false`,
        auth.accessibleOrgIds && auth.accessibleOrgIds.length > 0
          ? inArray(organizations.id, auth.accessibleOrgIds)
          : sql`false`
      );
  const conditions = suspendedLifecycleOverride
    ? and(
        eq(organizations.id, id),
        eq(organizations.partnerId, auth.partnerId!),
        eq(organizations.status, 'suspended'),
        isNull(organizations.deletedAt)
      )
    : and(eq(organizations.id, id), isNull(organizations.deletedAt), notLifecycleFrozen, callerOrgScope);

  const runUpdate = async () => {
    const rows = await db
      .update(organizations)
      .set(updates)
      .where(conditions)
      .returning();
    // Mirrored inside the SAME context as the update above. On the override
    // path that context is system-scoped because the request's partner context
    // cannot see a suspended org — and `contacts` is policed by
    // breeze_has_org_access(org_id), so it could not see the row either.
    if (rows[0] && data.billingContact !== undefined) {
      // Answer with the re-projected column, not the pre-sync RETURNING row.
      rows[0].billingContact = await syncBillingContactRow(
        db, rows[0].id, data.billingContact, 'staff', auth.user?.id ?? null, { auth, permissions: c.get('permissions') as UserPermissions | undefined },
      );
    }
    return rows;
  };

  // See the create path: the slug pre-check above cannot close the race, so the
  // index's 23505 gets the same 409 treatment here too.
  //
  // #3982 — like the create path, the write runs in a transaction of its own
  // (a savepoint of the request transaction via `withDbTransaction`, or the
  // override's fresh system transaction), with the catch below OUTSIDE it, so
  // a 23505 rolls back only that transaction and the request transaction is
  // not left aborted (25P02) for whatever runs after the 409. Keep any new
  // write that belongs with this one inside `writeThenCut`, not after it.
  // #3996 — a status write that ENDS a drain must not become visible before
  // the drain's queued `self_uninstall` rows are locked and cancelled: the
  // instant the tenant stops reading as `offboarding`, every agent under it
  // authenticates on the ordinary path where that row is an ordinary
  // claimable command. `abortOrganizationOffboardingAroundStatusChange` locks
  // the rows, runs this UPDATE, and cancels — all in one transaction, which on
  // the #2879 override branch replaces the two-transaction split that made the
  // intermediate state committed and observable. It supplies that branch's
  // system context itself (the suspended org is outside the request's
  // accessible set, so `inCallerOrSystemDbContext` falls through to a fresh
  // system context — exactly the context `runUpdate` needs), and reuses the
  // request transaction on every other path.
  //
  // The branch condition must stay in lockstep with the abort branches below:
  // every defined status other than `offboarding` ends a drain.
  const statusEndsDrain = data.status !== undefined && data.status !== 'offboarding';
  // A billing contact blob that would move the address of a contact who
  // receives a scheduled report is refused here, before this handler's first
  // write, so a refusal does not leave the rest of the form saved.
  // The org row is locked first: the preflight locks report rows, and a
  // contact create locks the org before those same report rows, so taking the
  // report rows first here would wait on each other in the opposite order.
  // The override branch writes from its own system transaction, so the lock
  // is not taken in the request transaction there (it would block that write).
  if (data.billingContact !== undefined) {
    if (!suspendedLifecycleOverride) await lockOrganizationForProjection(db, id);
    await refuseBillingContactAddressChange(db, id, data.billingContact, { auth, permissions: c.get('permissions') as UserPermissions | undefined });
  }
  // A suspension or churn cuts the org's credentials, and offboarding entry
  // runs its drain revocation, only once the status write (and the billing
  // contact mirror with it) has matched the org, and inside the transaction
  // of that write: the cut commits in its own retried transaction beside it,
  // so a cut that fails rolls the status write back, and a status write that
  // misses, loses the slug race or is refused by the mirror cuts nothing (a
  // cut is one-way: API keys and OAuth grants are not restored). The org row
  // is held FOR NO KEY UPDATE while the cut runs, as on reactivation's
  // restore; no column this route writes is a key column.
  const statusRevokesAccess = data.status !== undefined
    && data.status !== 'offboarding' && data.status !== 'active' && data.status !== 'trial';
  // The drain is stamped and queued below only once the status write matched
  // a row: uninstalls queued on an org whose status write missed would be
  // ordinary claimable commands.
  let offboardingRevocation = null as Awaited<ReturnType<typeof revokeOrganizationAccessForOffboarding>> | null;
  const writeThenCut = async () => {
    const rows = await runUpdate();
    if (rows[0] && statusRevokesAccess) await revokeOrganizationTenantAccess(id);
    if (rows[0] && data.status === 'offboarding') {
      offboardingRevocation = await revokeOrganizationAccessForOffboarding(id);
    }
    return rows;
  };
  let organization: Awaited<ReturnType<typeof runUpdate>>[number] | undefined;
  try {
    if (statusEndsDrain) {
      // The abort reuses the request transaction when the org is visible to
      // it; the savepoint makes a throw inside it roll the status write back.
      const composed = await withDbTransaction(() => abortOrganizationOffboardingAroundStatusChange(
        id,
        async () => (await writeThenCut())[0]
      ));
      organization = composed.statusChange;
    } else {
      [organization] = suspendedLifecycleOverride
        ? await runOutsideDbContext(() => withSystemDbAccessContext(writeThenCut))
        : await withDbTransaction(writeThenCut);
    }
  } catch (error) {
    if (isPgUniqueViolation(error, ORG_SLUG_UNIQUE_INDEX)) {
      // Only reachable when a concurrent write claimed the slug between the
      // pre-check and this statement. Logged because a spike here means the
      // pre-check has stopped working, and a bare 409 would look identical to
      // ordinary user error in Sentry.
      console.warn(`[orgs] ${ORG_SLUG_UNIQUE_INDEX} race lost — duplicate slug rejected by the index, not the pre-check`);
      return c.json({ error: 'That organization slug is already in use', code: ERROR_CODES.CONFLICT }, 409);
    }
    throw error;
  }

  if (!organization) {
    // A status write that matched 0 rows may have LOST THE RACE against a
    // concurrent transition into the frozen set rather than named a missing
    // org (see `notLifecycleFrozen`). Re-read once and answer with the same
    // 409 the pre-read guard would have given, so a caller can tell "it just
    // got archived" from "no such org" instead of being told the tenant is
    // gone. Only on the status path — every other 0-row case is still a 404.
    if (data.status !== undefined) {
      const raced = await readOrgLifecycleStatus(id);
      const frozen = lifecycleFrozenMessage(raced);
      if (frozen) {
        return c.json({ error: frozen, code: 'ORG_LIFECYCLE_FROZEN', currentStatus: raced }, 409);
      }
    }
    return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // The org's agent update policy and topology flags are served to its agents
  // from a per-org heartbeat cache (#8053).
  invalidateAgentOrgSettingsCaches(organization.id);
  // Trust Center (Ruling 26): a slug/status change can publish or hide this org's trust page.
  if ((data.slug !== undefined || data.status !== undefined) && organization.partnerId) {
    scheduleServingRefreshForPartner(organization.partnerId, 'organization.update');
  }

  let drainSkipped = false;
  if (offboardingRevocation) {
    // #2774 — terminal-intent drain: users/API keys/OAuth out now, agents kept
    // authenticated (narrowed to self_uninstall delivery) until the fleet
    // drains or the window closes; the offboarding drain reaper then severs
    // and flips to churned with a never-drained report. The queue step
    // re-reads the org under its row lock and does nothing if it is not
    // offboarding: on the suspended-org override the status write committed
    // in its own transaction, so a reactivation can land in between.
    drainSkipped = !(await queueOrganizationOffboardingDrain(organization.id, auth.user?.id ?? null, offboardingRevocation));
  } else if (data.status === 'active' || data.status === 'trial') {
    // Reactivation: the in-flight drain uninstalls were cancelled with the
    // status write (#3996); restore agent tokens this org's revoke suspended.
    // The org row has no key column this route can change (its slug index is
    // an expression index), so the status write never takes the row FOR
    // UPDATE. A restore that fails answers 500 with the active status written
    // and the agents still locked out; asking again re-runs the restore.
    await restoreOrganizationTenantAccess(organization.id);
  }

  writeRouteAudit(c, {
    orgId: organization.id,
    action: 'organization.update',
    resourceType: 'organization',
    resourceId: organization.id,
    resourceName: organization.name,
    details: {
      changedFields: Object.keys(data),
      // #2879 — flag transitions that used the suspended-org escape hatch so
      // forensic review of override usage is a single audit-log filter.
      ...(suspendedLifecycleOverride ? { suspendedLifecycleOverride: true } : {}),
      ...(drainSkipped ? { offboardingDrainSkipped: true } : {})
    }
  });

  if (drainSkipped) {
    return c.json({
      error: 'The organization changed status before its offboarding could start; nothing was queued',
      code: ERROR_CODES.CONFLICT,
    }, 409);
  }
  return c.json(withMaskedSettings(organization));
}] as const;

orgRoutes.patch('/organizations/:id', ...updateOrgHandler);
orgRoutes.put('/organizations/:id', ...updateOrgHandler);

// Customer-portal settings (portal_branding) — see routes/orgPortalSettings.ts
registerOrgPortalSettingsRoutes(orgRoutes);
// Customer-portal sign-in & registration policy (portal_access_policies) — see routes/orgPortalAccessPolicy.ts
registerPortalAccessPolicyRoutes(orgRoutes);
// Customer-portal Entra tenant proof + proof-run links (client_ai_tenant_mappings) — see routes/orgPortalEntraTenant.ts
registerPortalEntraTenantRoutes(orgRoutes);
// Customer-portal directory deprovisioning: status, apply/dismiss held runs, restore/remove a disabled sign-in — see routes/orgPortalDirectory.ts
registerOrgPortalDirectoryRoutes(orgRoutes);
// Customer-portal Entra SCIM provisioning tokens (portal_scim_tokens) — see routes/orgPortalScim.ts
registerOrgPortalScimRoutes(orgRoutes);
// Customer sender domains + ownership verification (customer_email_domains) — see routes/orgCustomerDomains.ts
registerOrgCustomerDomainRoutes(orgRoutes);
// Staff read-only "Customer view" of the portal read models (#9350)
registerOrgPortalPreviewRoutes(orgRoutes);
// Customer-portal users (portal_users invite/manage) — see routes/orgPortalUsers.ts
registerOrgPortalUsersRoutes(orgRoutes);
// Customer-portal access-request queue (portal_access_requests) — see routes/orgPortalAccessRequests.ts
registerOrgPortalAccessRequestRoutes(orgRoutes);
// Org ticketing overrides (org_ticket_settings) — see routes/orgTicketSettings.ts
registerOrgTicketSettingsRoutes(orgRoutes);
registerOrgBillingProfileRoutes(orgRoutes);
// Audit-log retention policy (audit_retention_policies) — see routes/orgAuditRetentionSettings.ts
registerOrgAuditRetentionSettingsRoutes(orgRoutes);
// First-class contacts (contacts + the dedicated importer) — see routes/orgContacts.ts
registerOrgContactsRoutes(orgRoutes);
// Read-only who-to-contact resolution (Site / Device) — see routes/orgContactResponsibilities.ts
registerOrgContactResponsibilitiesRoutes(orgRoutes);

orgRoutes.delete('/organizations/:id', requireScope('partner', 'system'), requireOrgWrite, requireMfa(), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const id = c.req.param('id')!;

  if (auth.scope === 'partner' && !auth.canAccessOrg(id)) {
    return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  // The holding org and the partner's Quick Support org are managed by
  // Breeze; the shared guard refuses both on every generic surface.
  const managedRefusal = await managedOrgRefusal(id);
  if (managedRefusal) {
    return c.json(managedRefusal, 409);
  }

  const conditions = and(eq(organizations.id, id), isNull(organizations.deletedAt));

  // Hard delete keeps the immediate-sever semantics; if a drain was in
  // progress, cancel its uninstalls so nothing lingers (no-op otherwise).
  // #3996 — `churned` is not a draining status either, so the cancel has to be
  // locked and committed with the status write, not after it.
  // Credentials are cut once the delete has matched the org, inside its
  // transaction, so a cut that fails leaves the org undeleted and a delete
  // that misses cuts nothing (see the update route).
  const { statusChange: organization } = await withDbTransaction(() => abortOrganizationOffboardingAroundStatusChange(
    id,
    async () => {
      const [row] = await db
        .update(organizations)
        .set({ status: 'churned', deletedAt: new Date(), updatedAt: new Date() })
        .where(conditions)
        .returning();
      if (row) await revokeOrganizationTenantAccess(id);
      return row;
    }
  ));

  if (!organization) {
    return c.json({ error: 'Organization not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  if (organization.partnerId) scheduleServingRefreshForPartner(organization.partnerId, 'organization.delete');

  writeRouteAudit(c, {
    orgId: organization.id,
    action: 'organization.delete',
    resourceType: 'organization',
    resourceId: organization.id,
    resourceName: organization.name
  });

  return c.json({ success: true });
});

// --- Sites (organization-scoped) ---

/**
 * Per-site device counts for a set of sites, shared by the Sites list and
 * `GET /sites/:id` so the number a tile/list shows and the number the site page
 * shows cannot drift (#9791).
 *
 * `deviceCount` excludes ephemeral (Quick Support), parked and decommissioned
 * rows, so it equals what the agent-class, site-filtered Devices list shows.
 * `removedDeviceCount` (#7471) counts decommissioned rows, which keep their
 * site FK and block site deletion.
 *
 * Takes no org: the list route spans orgs for a partner-wide read, and
 * `devices` is org-scoped under RLS, so the grouped query stays
 * tenant-isolated either way. An empty id list never issues `site_id IN ()`.
 */
async function getDeviceCountsBySite(siteIds: string[]): Promise<{
  deviceCountBySite: Map<string, number>;
  removedCountBySite: Map<string, number>;
}> {
  const deviceCountBySite = new Map<string, number>();
  const removedCountBySite = new Map<string, number>();
  if (siteIds.length === 0) return { deviceCountBySite, removedCountBySite };

  const counts = await db
    .select({ siteId: devices.siteId, count: sql<number>`count(*)` })
    .from(devices)
    // Removed (decommissioned) devices are excluded alongside the ephemeral
    // Quick Support ones (#5315): the org record's Devices tab lists
    // `GET /devices`, which drops decommissioned rows by default, so counting
    // them here made the Sites table disagree with the tab beside it.
    .where(and(
      inArray(devices.siteId, siteIds),
      eq(devices.isEphemeral, false), notParkedDeviceCondition(),
      ne(devices.status, 'decommissioned'),
    ))
    .groupBy(devices.siteId);
  for (const row of counts) {
    deviceCountBySite.set(row.siteId, Number(row.count));
  }
  // The DELETE guard (409 SITE_HAS_DEVICES) counts decommissioned rows the same
  // way. (The guard also counts ephemeral/parked rows that `deviceCount` hides.)
  const removedCounts = await db
    .select({ siteId: devices.siteId, count: sql<number>`count(*)` })
    .from(devices)
    .where(and(inArray(devices.siteId, siteIds), eq(devices.status, 'decommissioned')))
    .groupBy(devices.siteId);
  for (const row of removedCounts) {
    removedCountBySite.set(row.siteId, Number(row.count));
  }
  return { deviceCountBySite, removedCountBySite };
}

orgRoutes.get('/sites',requireScope('organization', 'partner', 'system'), requireSiteRead, zValidator('query', listSitesSchema), async (c) => {
  const auth = c.get('auth') as AuthContext;
  const { orgId, organizationId, includeEnrollmentDefaults, search, ...pagination } = c.req.valid('query');

  // Precedence: the explicit `organizationId` (the resource the page is
  // managing) MUST win over `orgId`. `orgId` may be an *ambient* value the web
  // client's fetchWithAuth auto-injects rather than a user-chosen scope;
  // letting it shadow an explicit `organizationId` surfaced the wrong org's
  // sites (issue #723). Access is still gated by ensureOrgAccess below — this
  // is a precedence fix, not a tenant-isolation relaxation. See the orgId
  // auto-injection in fetchWithAuth (apps/web/src/stores/auth.ts) for the
  // mechanism that makes the ambient orgId show up here.
  const effectiveOrgId = organizationId || orgId;

  const { page, limit, offset } = getPagination(pagination);
  let conditions;

  if (effectiveOrgId) {
    // Specific org requested - check access
    const allowed = await ensureOrgAccess(effectiveOrgId, auth);
    if (!allowed) {
      return c.json({ error: 'Access to this organization denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
    }
    conditions = eq(sites.orgId, effectiveOrgId);
  } else {
    // No org specified - return sites from all accessible orgs
    if (auth.scope === 'organization') {
      if (!auth.orgId) {
        return c.json({ data: [], pagination: { page, limit, total: 0 } });
      }
      conditions = eq(sites.orgId, auth.orgId);
    } else if (auth.scope === 'partner') {
      const orgIds = auth.accessibleOrgIds ?? [];
      if (orgIds.length === 0) {
        return c.json({ data: [], pagination: { page, limit, total: 0 } });
      }
      conditions = inArray(sites.orgId, orgIds);
    } else {
      // System scope - no filter (dangerous but allowed for admins)
      conditions = undefined;
    }
  }

  // Per-user site confinement. ensureOrgAccess (above) is org-axis only and
  // RLS on `sites` is also org-axis only, so a site-confined user would
  // otherwise enumerate every sibling site in the org. Intersect the org
  // filter with allowedSiteIds. Mirrors the allowedSiteIds intersection in the
  // GET /scripts/:id/executions list handler.
  const permissions = c.get('permissions') as UserPermissions | undefined;
  const allowedSiteIds = permissions?.allowedSiteIds;
  if (allowedSiteIds?.length === 0) {
    return c.json({ data: [], pagination: { page, limit, total: 0 } });
  }

  const baseCondition = conditions ?? sql`true`;
  // `sites` has no org type column, so exclude the hidden per-partner
  // 'quick_support' org's default site with a correlated NOT EXISTS. That org
  // sits inside accessibleOrgIds by design (RLS must let a tech reach their own
  // support session), so it would otherwise surface as a real site in the
  // picker. Written as raw SQL rather than `notInArray(sites.orgId, db.select(…))`
  // deliberately: the builder form issues a second `db.select()` chain, which
  // the route tests' queue-based db mock would consume as if it were a real query.
  const notQuickSupportSite = notInHiddenOrgCondition(sites.orgId);
  // Server-side name search (#12465): the applies-to target picker searches
  // sites without paging the whole list client-side. LIKE metacharacters are
  // escaped, as listConfigPolicies does.
  const nameSearch = search
    ? sql`${sites.name} ILIKE ${'%' + search.replace(/[%_\\]/g, '\\$&') + '%'}`
    : undefined;
  const whereCondition = allowedSiteIds
    ? and(baseCondition, notQuickSupportSite, inArray(sites.id, allowedSiteIds), nameSearch)
    : and(baseCondition, notQuickSupportSite, nameSearch);

  const countResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(sites)
    .where(whereCondition);
  const count = countResult[0]?.count ?? 0;

  const data = await db
    .select()
    .from(sites)
    .where(whereCondition)
    .limit(limit)
    .offset(offset)
    .orderBy(sites.createdAt, sites.id);

  // Enrich each site with its device count. The `sites` row carries no count
  // column, so without this the API omits `deviceCount` entirely and the web
  // SiteList (which renders `site.deviceCount` with no fallback) shows a blank
  // count for every site even when the org has devices (issue #1790). Compute
  // it with a single grouped query over the returned page's site ids —
  // `devices` is org-scoped under RLS so this stays tenant-isolated. Guard on a
  // non-empty page so an empty list never issues a `site_id IN ()` query.
  const { deviceCountBySite, removedCountBySite } = await getDeviceCountsBySite(data.map((s) => s.id));

  // A listing with no org filter spans orgs (the fleet-wide Sites page,
  // #9794), so each row names its org for the Organization column. One
  // request-context (RLS-scoped) lookup over the page's distinct org ids, never
  // a query per row. An org-filtered listing skips it: the caller already
  // knows the org, and this route is on the org-switch hot path.
  let orgNameById: Map<string, string> | undefined;
  if (!effectiveOrgId) {
    orgNameById = new Map();
    const pageOrgIds = [...new Set(data.map((s) => s.orgId).filter((id): id is string => Boolean(id)))];
    if (pageOrgIds.length > 0) {
      const orgRows = await db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(inArray(organizations.id, pageOrgIds));
      for (const row of orgRows) orgNameById.set(row.id, row.name);
    }
  }

  const dataWithCounts = data.map((site) => ({
    ...withMaskedSettings(site),
    deviceCount: deviceCountBySite.get(site.id) ?? 0,
    removedDeviceCount: removedCountBySite.get(site.id) ?? 0,
    ...(orgNameById && { orgName: orgNameById.get(site.orgId) ?? null }),
  }));

  // Ride the org's resolved enrollment defaults along on this response (#2776).
  //
  // The Add Device modal needs the partner/org default TTL + device count and
  // the partner TTL cap to seed its pickers, and it is on the device-add hot
  // path — a dedicated GET would be a second round trip on every open. This
  // sites list IS the org read that modal already performs (orgStore.fetchSites
  // fires from the modal's open effect, always with `organizationId=<current>`),
  // so the values arrive with data the client is already waiting on.
  //
  // Deliberately NOT hung off GET /organizations, the other candidate: that
  // route returns a LIST, so resolving per row would be one org⋈partner join
  // per organization on a partner-wide fetch, and its organization-scope branch
  // returns a name-only projection that carries no settings at all.
  //
  // OPT-IN, and that is load-bearing — not a nicety. getEnrollmentDefaultsForOrg
  // runs its join in a system context reached via runOutsideDbContext, which
  // opens a SECOND transaction on a SECOND pooled connection while this
  // request's own withDbAccessContext transaction still holds the first. The
  // hazard is cross-request, not self-deadlock: at N concurrent requests >=
  // DB_POOL_MAX (default 30; the US region sits nearer 25) every connection is
  // held by a request queued for a connection only a peer can release, and
  // postgres-js has NO acquire timeout — `connect_timeout` governs the TCP
  // connect, not the queue wait — so the API stalls indefinitely rather than
  // degrading. This is the same failure mode as the HIGH finding fixed in
  // #2776 round 4. GET /orgs/sites is not low-frequency admin traffic: it fires
  // on every org switch, on the Discovery page, and on every Add Device modal
  // open. So only the caller that actually needs the values asks for them
  // (orgStore.fetchSites); every other caller pays exactly nothing.
  //
  // Also requires a single org in scope — an unfiltered cross-org sites list has
  // no one org whose defaults would be correct. Soft-fails to an omitted field
  // (the client falls back to the product defaults) rather than 500ing a sites
  // list over a settings read, matching the org-ordering read above.
  let enrollmentDefaults: ResolvedEnrollmentDefaults | undefined;
  if (includeEnrollmentDefaults && effectiveOrgId) {
    try {
      enrollmentDefaults = await getEnrollmentDefaultsForOrg(effectiveOrgId);
    } catch (err) {
      console.error('[orgs.sites.enrollmentDefaults] Failed to resolve enrollment defaults', {
        orgId: effectiveOrgId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, c);
    }
  }

  return c.json({
    data: dataWithCounts,
    pagination: { page, limit, total: Number(count) },
    ...(enrollmentDefaults && { enrollmentDefaults })
  });
});

orgRoutes.post('/sites', requireScope('organization', 'partner', 'system'), requireSiteWrite, requireMfa(), zValidator('json', createSiteSchema), async (c) => {
  const auth = c.get('auth');
  const data = c.req.valid('json');

  const allowed = await ensureOrgAccess(data.orgId, auth);
  if (!allowed) {
    return c.json({ error: 'Access to this organization denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  // The holding org and the partner's Quick Support org are managed by
  // Breeze; the shared guard refuses both on every generic surface.
  const managedRefusal = await managedOrgRefusal(data.orgId);
  if (managedRefusal) {
    return c.json(managedRefusal, 409);
  }

  const createSecrets = resolveIncomingSettingsSecrets(data.settings, undefined);
  if (!createSecrets.ok) {
    return c.json({ error: createSecrets.error }, 400);
  }

  const [site] = await db
    .insert(sites)
    .values({
      orgId: data.orgId,
      name: data.name,
      address: data.address,
      timezone: data.timezone,
      contact: data.contact,
      settings: encryptColumnValueForWrite('sites', 'settings', createSecrets.settings)
    })
    .returning();

  // The insert above already persisted the blob, so this only mirrors it into
  // `contacts`. Same request transaction, so the two representations commit
  // together or not at all.
  if (site && data.contact) {
    await syncSiteContactRow(db, site.orgId, site.id, data.contact, 'staff', auth.user?.id ?? null);
  }

  writeRouteAudit(c, {
    orgId: site?.orgId,
    action: 'site.create',
    resourceType: 'site',
    resourceId: site?.id,
    resourceName: site?.name
  });

  return c.json(withMaskedSettings(site), 201);
});

orgRoutes.get('/sites/:id', requireScope('organization', 'partner', 'system'), requireSiteRead, async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id')!;

  // Shape-check BEFORE anything touches the database, mirroring the
  // /organizations/:id detail route: `id` is a raw path segment and every
  // lookup below feeds it to a `uuid` column, where a non-UUID raises
  // Postgres 22P02 — an uncaught 500 (and a Sentry event) that URLs like
  // `/sites/undefined` can pump. A malformed id cannot name a real site,
  // so it is a 404, same as a valid id for a site that doesn't exist.
  if (!PG_UUID_REGEX.test(id)) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }
  const [site] = await db
    .select()
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);

  if (!site) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  const allowed = await ensureOrgAccess(site.orgId, auth);
  if (!allowed) {
    return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  const permissions = c.get('permissions') as UserPermissions | undefined;
  if (permissions?.allowedSiteIds && !canAccessSite(permissions, site.id)) {
    return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  // Same helper as the list route, so the site page's count and its
  // "View all devices" link agree with the Sites list (#9791).
  const { deviceCountBySite, removedCountBySite } = await getDeviceCountsBySite([site.id]);

  return c.json({
    ...withMaskedSettings(site),
    deviceCount: deviceCountBySite.get(site.id) ?? 0,
    removedDeviceCount: removedCountBySite.get(site.id) ?? 0,
  });
});

orgRoutes.patch('/sites/:id', requireScope('organization', 'partner', 'system'), requireSiteWrite, requireMfa(), zValidator('json', updateSiteSchema), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id')!;
  const data = c.req.valid('json');

  // Shape-check BEFORE anything touches the database, mirroring the
  // /organizations/:id detail route: `id` is a raw path segment and every
  // lookup below feeds it to a `uuid` column, where a non-UUID raises
  // Postgres 22P02 — an uncaught 500 (and a Sentry event) that URLs like
  // `/sites/undefined` can pump. A malformed id cannot name a real site,
  // so it is a 404, same as a valid id for a site that doesn't exist.
  if (!PG_UUID_REGEX.test(id)) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }
  if (Object.keys(data).length === 0) {
    return c.json({ error: 'No updates provided', code: ERROR_CODES.NO_UPDATES_PROVIDED }, 400);
  }

  const [site] = await db
    .select()
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);

  if (!site) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  const allowed = await ensureOrgAccess(site.orgId, auth);
  if (!allowed) {
    return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  // The holding org and the partner's Quick Support org are managed by
  // Breeze; the shared guard refuses both on every generic surface.
  const managedRefusal = await managedOrgRefusal(site.orgId);
  if (managedRefusal) {
    return c.json(managedRefusal, 409);
  }

  const permissions = c.get('permissions') as UserPermissions | undefined;
  if (permissions?.allowedSiteIds && !canAccessSite(permissions, site.id)) {
    return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  // Encrypt secret-bearing fields inside sites.settings before writing —
  // matches the registry walker so UI edits don't regress to plaintext.
  const writeData: Record<string, unknown> = { ...data, updatedAt: new Date() };
  if (data.latitude !== undefined) {
    // Coordinates changed through the generic edit path: stamp provenance as
    // 'manual' (technician pins go through POST /sites/:id/location). Clearing
    // the pair clears the provenance with it.
    const pinned = data.latitude !== null;
    writeData.locationSource = pinned ? 'manual' : null;
    writeData.locationSetBy = pinned ? auth.user.id : null;
    writeData.locationSetAt = pinned ? new Date() : null;
  }
  if (writeData.settings !== undefined) {
    const resolvedSecrets = resolveIncomingSettingsSecrets(writeData.settings, site.settings);
    if (!resolvedSecrets.ok) {
      return c.json({ error: resolvedSecrets.error }, 400);
    }
    writeData.settings = encryptColumnValueForWrite('sites', 'settings', resolvedSecrets.settings);
  }

  // A contact blob that would move the address of a contact who receives a
  // scheduled report is refused before the site row is written, so a
  // refusal does not leave the rest of the form (or the blob) saved.
  if (data.contact !== undefined) {
    await refuseSiteContactAddressChange(db, site.orgId, site.id, data.contact);
  }

  // The site row and its contact mirror are one transaction: the mirror's
  // locked guard can still refuse (a report recipient added on that contact
  // since the check above), and its error then rolls the site row back with
  // it instead of leaving the form and the legacy blob saved.
  const updated = await withDbTransaction(async () => {
    // Keyed by the site id AND the org access was checked for: a site that
    // moved org after the read above (an org merge) is not written.
    const [row] = await updateSiteInOrg(db, site.orgId, id, writeData).returning();

    // `contact` reaches the UPDATE above through the `{ ...data }` spread, with
    // no literal `contact:` token at the write site — which is why this mirror
    // has to be wired deliberately rather than found by grep. Runs only after
    // a matched write, so a rejected write never mirrors.
    if (row && data.contact !== undefined) {
      await syncSiteContactRow(db, site.orgId, site.id, data.contact, 'staff', auth.user?.id ?? null);
    }
    return row;
  });

  // A 0-row write here means the RLS UPDATE policy rejected it even though the
  // prior SELECT + ensureOrgAccess passed (RLS/app mismatch), or the site left
  // that org in between. Surface it instead of returning 200 + null, which
  // reads to the client as a success.
  if (!updated) {
    return c.json({ error: 'Failed to update site' }, 500);
  }

  writeRouteAudit(c, {
    orgId: site.orgId,
    action: 'site.update',
    resourceType: 'site',
    resourceId: updated?.id,
    resourceName: updated?.name,
    details: { changedFields: Object.keys(data) }
  });

  return c.json(withMaskedSettings(updated));
});

orgRoutes.delete('/sites/:id', requireScope('organization', 'partner', 'system'), requireSiteWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  const id = c.req.param('id')!;

  // Shape-check BEFORE anything touches the database, mirroring the
  // /organizations/:id detail route: `id` is a raw path segment and every
  // lookup below feeds it to a `uuid` column, where a non-UUID raises
  // Postgres 22P02 — an uncaught 500 (and a Sentry event) that URLs like
  // `/sites/undefined` can pump. A malformed id cannot name a real site,
  // so it is a 404, same as a valid id for a site that doesn't exist.
  if (!PG_UUID_REGEX.test(id)) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }
  const [site] = await db
    .select()
    .from(sites)
    .where(eq(sites.id, id))
    .limit(1);

  if (!site) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }

  const allowed = await ensureOrgAccess(site.orgId, auth);
  if (!allowed) {
    return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  // The holding org and the partner's Quick Support org are managed by
  // Breeze; the shared guard refuses both on every generic surface.
  const managedRefusal = await managedOrgRefusal(site.orgId);
  if (managedRefusal) {
    return c.json(managedRefusal, 409);
  }

  const permissions = c.get('permissions') as UserPermissions | undefined;
  if (permissions?.allowedSiteIds && !canAccessSite(permissions, site.id)) {
    return c.json({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED }, 403);
  }

  // The site's topology domain cascades with it, but two kinds of row point at
  // it through NO ACTION FKs and must go first, under the site row lock, in ONE
  // transaction — otherwise the delete aborts with 23503:
  //  - the topology policy alerts it OWNS (M3-D6, PR #7117 T3) and their
  //    NO ACTION children;
  //  - its topology investigation sessions (M4-D2, #6000), pinned to it by
  //    ai_sessions.topology_site_id, children first.
  // Both counts land on the audit row.
  const removed = await db.transaction(async (tx) => {
    if (!(await lockSiteForDelete(tx, site.id))) return null;
    // #7471 — devices.site_id is NO ACTION, so ANY device row still pointing at
    // the site (including soft-deleted 'decommissioned' ones, which the Sites
    // list does not count) aborts the delete with 23503 → opaque 500. Count them
    // here, under the site row lock, and refuse with a 409 that says what to do.
    // Removed rows are deliberately NOT detached: they keep their site for
    // history/reporting until an operator permanently deletes them.
    const [siteDevices] = await tx
      .select({
        removed: sql<number>`count(*) filter (where ${devices.status} = 'decommissioned')`,
        other: sql<number>`count(*) filter (where ${devices.status} <> 'decommissioned')`,
      })
      .from(devices)
      .where(eq(devices.siteId, site.id));
    const removedDevices = Number(siteDevices?.removed ?? 0);
    const otherDevices = Number(siteDevices?.other ?? 0);
    if (removedDevices > 0 || otherDevices > 0) {
      return { blocked: { removedDevices, otherDevices } } as const;
    }
    const removedTopologyAlerts = await deleteSiteOwnedTopologyAlerts(tx, site.orgId, site.id);
    const topologyAiSessions = await deleteSiteTopologyAiSessions(tx, { orgId: site.orgId, siteId: site.id });
    await tx.delete(sites).where(eq(sites.id, id));
    return { removedTopologyAlerts, topologyAiSessions };
  });
  if (removed === null) {
    return c.json({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND }, 404);
  }
  if (removed.blocked) {
    const { removedDevices, otherDevices } = removed.blocked;
    const parts: string[] = [];
    if (otherDevices > 0) {
      parts.push(`${otherDevices} device${otherDevices === 1 ? '' : 's'} still assigned to it (move or remove them first; this includes Quick Support sessions the list hides)`);
    }
    if (removedDevices > 0) {
      parts.push(`${removedDevices} removed device${removedDevices === 1 ? '' : 's'} that must be permanently deleted first (Devices → show removed → Delete permanently)`);
    }
    return c.json({
      error: `This site cannot be deleted: it still has ${parts.join(' and ')}.`,
      code: 'SITE_HAS_DEVICES',
      removedDeviceCount: removedDevices,
      deviceCount: otherDevices,
    }, 409);
  }
  const { removedTopologyAlerts, topologyAiSessions: { screenshotStorageKeys, ...topologyAiSessions } } = removed;
  // #8117 — remove the deleted investigations' screenshot files. Not here: the
  // db.transaction above is a savepoint inside the request's transaction, which
  // commits only after this handler returns. Deferred until that transaction
  // settles, the helper re-checks the rows and unlinks only keys no row still
  // references, so a rollback removes nothing. Any leftover is reclaimed by the
  // screenshot orphan sweep.
  if (screenshotStorageKeys.length > 0) {
    const context = `site delete site=${site.id}`;
    runAfterDbContextExit('siteDelete.screenshotFiles', () =>
      removeUnreferencedScreenshotFiles(screenshotStorageKeys, context));
  }
  const siteDeleteDetails = {
    ...(removedTopologyAlerts > 0 ? { removedTopologyAlerts } : {}),
    ...(topologyAiSessions.investigations > 0 ? { topologyInvestigationsDeleted: topologyAiSessions } : {}),
  };

  writeRouteAudit(c, {
    orgId: site.orgId,
    action: 'site.delete',
    resourceType: 'site',
    resourceId: site.id,
    resourceName: site.name,
    ...(Object.keys(siteDeleteDetails).length > 0 ? { details: siteDeleteDetails } : {}),
  });

  return c.json({ success: true });
});
