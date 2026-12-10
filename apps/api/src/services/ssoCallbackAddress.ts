/**
 * Which callback address an SSO sign-in may return to.
 *
 * Every OIDC provider has its own callback address,
 * `/api/v1/sso/callback/<providerId>`. A sign-in that returns there is
 * completed only when its stored session was started with that same provider.
 *
 * The shared address `/api/v1/sso/callback` predates per-provider addresses.
 * `sso_providers.redirect_uri_mode` records which address a provider uses:
 *
 * - `per_provider`: every provider created after per-provider addresses
 *   shipped, every provider whose administrator has switched, and every
 *   provider whose type, issuer or discovered endpoints were changed since
 *   (see providerUpdateNeedsOwnAddress). The shared address refuses these
 *   providers.
 * - `shared`: providers that existed before. They keep working on the shared
 *   address until their administrator switches them, or until the deployment's
 *   `SSO_SHARED_CALLBACK_CUTOFF` passes, after which the shared address refuses
 *   every provider and sign-ins start on the provider's own address.
 *
 * Both checks run before the authorization code is sent to any token endpoint
 * and before any account is linked.
 */

export const SSO_REDIRECT_URI_MODES = ['shared', 'per_provider'] as const;
export type SsoRedirectUriMode = (typeof SSO_REDIRECT_URI_MODES)[number];

export const SSO_SHARED_CALLBACK_PATH = '/api/v1/sso/callback';

export function ssoProviderCallbackPath(providerId: string): string {
  return `${SSO_SHARED_CALLBACK_PATH}/${providerId}`;
}

export const SSO_SHARED_CALLBACK_CUTOFF_ENV = 'SSO_SHARED_CALLBACK_CUTOFF';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_TIME_WITH_ZONE =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parse a cutoff value: an ISO 8601 date-time with an explicit time zone, or
 * a bare `YYYY-MM-DD` date read as 00:00 UTC that day. Anything else, including
 * a date-time without a zone or an impossible calendar date, is null.
 */
export function parseSharedCallbackCutoff(raw: string): Date | null {
  const value = raw.trim();
  const dateOnly = ISO_DATE.exec(value);
  const dateTime = dateOnly ? null : ISO_DATE_TIME_WITH_ZONE.exec(value);
  const parts = dateOnly ?? dateTime;
  if (!parts) return null;

  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year
    || calendar.getUTCMonth() !== month - 1
    || calendar.getUTCDate() !== day
  ) {
    return null;
  }

  const parsed = dateOnly ? calendar : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * The configured cutoff, or null when the setting is unset or blank. An
 * invalid value is rejected at boot by config/validate.ts; if one reaches here
 * anyway it is treated as unset, so the shared address keeps its current
 * behaviour rather than refusing every sign-in on a typo.
 */
export function readSharedCallbackCutoff(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Date | null {
  const raw = env[SSO_SHARED_CALLBACK_CUTOFF_ENV];
  if (!raw || !raw.trim()) return null;
  return parseSharedCallbackCutoff(raw);
}

function sharedAddressRetired(now: Date, cutoff: Date | null): boolean {
  return cutoff !== null && now.getTime() >= cutoff.getTime();
}

/** The address a new sign-in for this provider should ask the IdP to return to. */
export function effectiveRedirectUriMode(
  mode: SsoRedirectUriMode,
  now: Date,
  cutoff: Date | null,
): SsoRedirectUriMode {
  if (mode === 'per_provider') return 'per_provider';
  return sharedAddressRetired(now, cutoff) ? 'per_provider' : 'shared';
}

/**
 * The provider fields that decide which identity provider a sign-in talks to.
 * Discovery is the only writer of the four endpoint columns.
 */
export type SsoProviderIdentityFields = {
  type: string;
  issuer: string | null;
  authorizationUrl: string | null;
  tokenUrl: string | null;
  userInfoUrl: string | null;
  jwksUrl: string | null;
};

const PROVIDER_IDENTITY_FIELDS = [
  'type',
  'issuer',
  'authorizationUrl',
  'tokenUrl',
  'userInfoUrl',
  'jwksUrl',
] as const satisfies readonly (keyof SsoProviderIdentityFields)[];

/**
 * Whether an update points the provider at a different identity provider: it
 * changes the type, the issuer or a discovered endpoint. Such a provider is set
 * up like a new one, so it moves to its own callback address in the same write.
 * Fields absent from the update (undefined) and values written unchanged do not
 * count.
 */
export function providerUpdateNeedsOwnAddress(
  existing: Readonly<SsoProviderIdentityFields>,
  update: Readonly<Partial<SsoProviderIdentityFields>>,
): boolean {
  return PROVIDER_IDENTITY_FIELDS.some((field) => {
    const next = update[field];
    return next !== undefined && next !== existing[field];
  });
}

export type SsoCallbackAddressRefusal =
  | 'other_provider'
  | 'provider_address_required'
  | 'shared_address_retired';

export function checkSsoCallbackAddress(input: Readonly<{
  /** Provider id from the callback path; null on the shared address. */
  routeProviderId: string | null;
  /** Provider the stored sign-in session was started with. */
  sessionProviderId: string;
  /** That provider's recorded redirect_uri_mode. */
  providerMode: SsoRedirectUriMode;
  /** A test sign-in started from the provider settings page. */
  isTest: boolean;
  now: Date;
  cutoff: Date | null;
}>): { ok: true } | { ok: false; reason: SsoCallbackAddressRefusal } {
  if (input.routeProviderId !== null) {
    return input.routeProviderId.toLowerCase() === input.sessionProviderId.toLowerCase()
      ? { ok: true }
      : { ok: false, reason: 'other_provider' };
  }
  if (input.isTest || input.providerMode === 'per_provider') {
    return { ok: false, reason: 'provider_address_required' };
  }
  if (sharedAddressRetired(input.now, input.cutoff)) {
    return { ok: false, reason: 'shared_address_retired' };
  }
  return { ok: true };
}
