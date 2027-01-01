import type { IdentityFailureReason } from '@breeze/shared/m365';
import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type CryptoKey,
  type JWTPayload,
  type KeyObject,
} from 'jose';
import type { OpaqueIdentityToken } from './tokenClient';

export const GLOBAL_ADMIN_ROLE_ID = '62e90394-69f5-4237-9190-012177145e10';
export const PRIVILEGED_ROLE_ADMIN_ROLE_ID = 'e8611ab8-c189-46e8-94e1-60213ab1f814';

const MICROSOFT_LOGIN_ORIGIN = 'https://login.microsoftonline.com';
const MICROSOFT_JWKS_URL = `${MICROSOFT_LOGIN_ORIGIN}/common/discovery/v2.0/keys`;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCEPTED_ADMIN_ROLES = new Set([
  GLOBAL_ADMIN_ROLE_ID,
  PRIVILEGED_ROLE_ADMIN_ROLE_ID,
]);

export type MicrosoftIdentityFailureCode =
  | 'identity_token_invalid'
  | 'tenant_mismatch'
  | 'admin_role_required';

export class MicrosoftIdentityFailure extends Error {
  override readonly name = 'MicrosoftIdentityFailure';

  /** `reason` only with `identity_token_invalid`. */
  constructor(readonly code: MicrosoftIdentityFailureCode, readonly reason?: IdentityFailureReason) {
    super(code);
  }
}

export interface VerifiedMicrosoftAdminIdentity {
  tenantId: string;
  administratorObjectId: string;
  /** Display-only `preferred_username`; never an authorization input. */
  administratorUsername: string | null;
}

const MAX_USERNAME_LENGTH = 256;
// C0 controls and DEL: a display string must not carry line breaks or escapes.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

interface VerificationDependencies {
  verificationKey?: CryptoKey | KeyObject;
  currentDate?: Date;
}

const microsoftJwks = createRemoteJWKSet(new URL(MICROSOFT_JWKS_URL), {
  cacheMaxAge: 10 * 60 * 1_000,
  cooldownDuration: 30 * 1_000,
});

function failure(code: Exclude<MicrosoftIdentityFailureCode, 'identity_token_invalid'>): MicrosoftIdentityFailure {
  return new MicrosoftIdentityFailure(code);
}

function invalid(reason: IdentityFailureReason): MicrosoftIdentityFailure {
  return new MicrosoftIdentityFailure('identity_token_invalid', reason);
}

/** Only the kind of the error and the name of the claim are read, never a value. */
function verificationFailureReason(error: unknown): IdentityFailureReason {
  if (error instanceof joseErrors.JWTExpired) return 'token_expired';
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    if (error.reason === 'missing') return error.claim === 'wids' ? 'roles_claim_missing' : 'claim_missing';
    if (error.claim === 'aud') return 'audience_mismatch';
    return error.claim === 'nbf' ? 'token_expired' : 'token_malformed';
  }
  if (
    error instanceof joseErrors.JWSSignatureVerificationFailed
    || error instanceof joseErrors.JWKSNoMatchingKey
    || error instanceof joseErrors.JOSEAlgNotAllowed
  ) {
    return 'signature_invalid';
  }
  if (error instanceof joseErrors.JWSInvalid || error instanceof joseErrors.JWTInvalid) return 'token_malformed';
  // What is left is the read of Microsoft's signing keys.
  return 'signing_keys_unavailable';
}

function canonicalExpectedGuid(value: string): boolean {
  return CANONICAL_UUID.test(value);
}

function canonicalClaimGuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
}

function displayUsername(value: unknown): string | null {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_USERNAME_LENGTH
    && !CONTROL_CHARACTER.test(value)
    ? value
    : null;
}

/**
 * Verifies a Microsoft v2 id_token for an administrator eligible to grant
 * tenant-wide consent. `expectedTenantId: null` (organizations sign-in)
 * accepts whichever tenant the signed `tid` names; every other check, including
 * the tid-derived issuer, still applies. A GUID additionally requires
 * `tid === expectedTenantId`.
 */
export async function verifyMicrosoftAdminIdentity(
  idToken: OpaqueIdentityToken,
  expected: { expectedTenantId: string | null; clientId: string; nonce: string },
  dependencies: VerificationDependencies = {},
): Promise<VerifiedMicrosoftAdminIdentity> {
  if (
    (expected.expectedTenantId !== null && !canonicalExpectedGuid(expected.expectedTenantId))
    || !canonicalExpectedGuid(expected.clientId)
    || typeof expected.nonce !== 'string'
    || expected.nonce.length === 0
    || typeof idToken !== 'string'
    || idToken.length === 0
  ) {
    throw invalid('request_invalid');
  }

  let payload: JWTPayload;
  try {
    const options = {
      algorithms: ['RS256'],
      audience: expected.clientId,
      currentDate: dependencies.currentDate,
      requiredClaims: ['iss', 'aud', 'sub', 'tid', 'oid', 'nonce', 'wids', 'exp', 'nbf'],
    };
    if (dependencies.verificationKey) {
      ({ payload } = await jwtVerify(idToken, dependencies.verificationKey, options));
    } else {
      ({ payload } = await jwtVerify(idToken, microsoftJwks, options));
    }
  } catch (error) {
    throw invalid(verificationFailureReason(error));
  }

  const tenantId = canonicalClaimGuid(payload.tid);
  const administratorObjectId = canonicalClaimGuid(payload.oid);
  const expectedIssuer = tenantId
    ? `${MICROSOFT_LOGIN_ORIGIN}/${tenantId}/v2.0`
    : undefined;
  const roles = Array.isArray(payload.wids)
    && payload.wids.every((role: unknown) => typeof role === 'string')
    ? payload.wids as string[]
    : undefined;

  if (
    !tenantId
    || !administratorObjectId
    || typeof payload.sub !== 'string'
    || payload.sub.length === 0
    || !Number.isSafeInteger(payload.exp)
    || !Number.isSafeInteger(payload.nbf)
    || !roles
  ) {
    throw invalid('token_malformed');
  }
  if (payload.iss !== expectedIssuer) throw invalid('issuer_mismatch');
  if (payload.aud !== expected.clientId) throw invalid('audience_mismatch');
  if (payload.nonce !== expected.nonce) throw invalid('nonce_mismatch');

  if (expected.expectedTenantId !== null && tenantId !== expected.expectedTenantId) {
    throw failure('tenant_mismatch');
  }
  if (!roles.some((role) => ACCEPTED_ADMIN_ROLES.has(role.toLowerCase()))) {
    throw failure('admin_role_required');
  }

  return {
    tenantId,
    administratorObjectId,
    administratorUsername: displayUsername(payload.preferred_username),
  };
}
