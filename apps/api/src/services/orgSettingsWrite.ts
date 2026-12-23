import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  aiApprovalSettingsSchema,
  enrollmentDefaultsSchema,
  isValidMaintenanceWindow,
  MAINTENANCE_WINDOW_ERROR_MESSAGE,
  normalizeVersionPin,
  PINNABLE_COMPONENTS,
} from '@breeze/shared';
import { db } from '../db';
import { agentVersions, organizations } from '../db/schema';
import type { AuthContext } from '../middleware/auth';
import { settingsSecretWouldFollowNewOrigin } from './credentialOriginBinding';
import { findPartnerOwnedGroupIds } from './deviceGroupOwnership';
import { assertNotLocked } from './effectiveSettings';
import { isMaskedIntegrationSecret } from './notificationChannelSecrets';
import { sessionTimeoutSettingsError } from './sessionTimeoutLimits';
import {
  LOG_FORWARDING_ORIGIN_CHANGE_MESSAGE,
  LOG_FORWARDING_SECRET_DESTINATIONS,
  REMOTE_ACCESS_LAUNCHER_ORIGIN_CHANGE_MESSAGE,
  REMOTE_ACCESS_LAUNCHER_SECRET_DESTINATIONS,
  SettingsSecretInputError,
  restoreMaskedSettingsSecrets,
} from './settingsSecretMasking';

// What every write of a `settings` blob goes through, shared by the
// organization, partner and site routes (routes/orgs.ts) and the write of one
// organization section (routes/orgSettingsSections.ts).

/**
 * Fold the legacy `security.allowedMfaMethods` input alias into the canonical
 * `security.allowedMethods` and drop the alias key so it is never persisted.
 * Canonical wins on conflict. Mutates and returns the same settings object.
 */
export function foldAllowedMfaMethodsAlias(settings: unknown): unknown {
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

/** UUID enrollment defaults name groups; legacy sentinels remain valid. */
export async function partnerEnrollmentGroupIds(settings: unknown): Promise<string[]> {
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
export async function validateAgentVersionPins(defaults: unknown): Promise<string | null> {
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

/**
 * Resolve an incoming `settings` value (organization, partner or site) against
 * the stored one before it is sealed and written: masked markers and omitted
 * secret keys keep the stored secret, and a log-forwarding destination or a
 * remote-access launcher may not move to a new origin while a stored
 * credential is kept rather than re-entered. `stored` is undefined on create, where there is nothing to keep.
 */
export function resolveIncomingSettingsSecrets(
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

/**
 * The checks of an organization `settings` write: what makes it a 400, or null.
 * Partner locks throw their own 403. `settings` holds whole sections or only
 * the submitted fields of one; the legacy MFA alias in it is folded in place.
 */
export async function orgSettingsWriteRefusal(
  orgId: string,
  settings: unknown,
): Promise<{ error: string; details?: unknown } | null> {
  const settingsObj = settings as Record<string, unknown>;
  foldAllowedMfaMethodsAlias(settingsObj);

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
      return { error: MAINTENANCE_WINDOW_ERROR_MESSAGE };
    }

    // Agent/watchdog version pins (issue #2124) — reject unknown versions at
    // save time. Same rationale as the window check: the org `settings` blob
    // is `z.any()`, so pins are validated explicitly here rather than in the
    // schema, and this is the path getOrgAgentUpdateConfig reads at heartbeat.
    const pinError = await validateAgentVersionPins(defaults);
    if (pinError) {
      return { error: pinError };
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
      return { error: 'Invalid enrollment defaults', details: enrollmentParsed.error.issues };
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
      return { error: 'Invalid AI approval settings', details: parsed.error.issues };
    }
  }

  // #6111 — security.sessionTimeout ceiling (the org settings blob is z.any()).
  const sessionTimeoutError = sessionTimeoutSettingsError(settingsObj);
  if (sessionTimeoutError) {
    return { error: sessionTimeoutError };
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
      await assertNotLocked(orgId, category, fields);
    }
  }
  return null;
}

/**
 * The caller's tenant scope as a condition on `organizations`, for a write that
 * carries it in its own WHERE. System scope needs none.
 */
export function callerOrgWriteScope(auth: Pick<AuthContext, 'scope' | 'partnerId' | 'accessibleOrgIds'>): SQL | undefined {
  if (auth.scope === 'system') return undefined;
  return and(
    auth.partnerId ? eq(organizations.partnerId, auth.partnerId) : sql`false`,
    auth.accessibleOrgIds && auth.accessibleOrgIds.length > 0
      ? inArray(organizations.id, auth.accessibleOrgIds)
      : sql`false`,
  );
}
