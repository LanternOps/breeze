/**
 * Holding-area deploy keys (#8318 wave D-2): the shapes of
 * `GET /pre-assignment/deploy-keys`, and the resources the mint and rotate
 * step-up grants are bound to, built from ONE object per request so the minted
 * binding and the body the server re-hashes cannot drift
 * (apps/api/src/services/mfaStepUpGrant.ts deployKeyMintResourceDigest /
 * deployKeyRotateResourceDigest).
 *
 * Dependency-free on purpose, like lib/parkedAssignResource.ts.
 */

/** Why mint and rotate are refused (`DEPLOY_KEY_NOT_ELIGIBLE` reason). */
export type DeployKeyIneligibleReason =
  | 'platform_disabled'
  | 'partner_not_trusted'
  | 'enrollment_switch_off'
  | 'payment_method_missing'
  | 'billing_status_contradicts_payment';

/** One key of the list. Dates are ISO strings; the key itself is never listed. */
export interface DeployKeyRow {
  id: string;
  name: string;
  imageLabel: string;
  status: 'active' | 'revoked';
  createdAt: string;
  expiresAt: string;
  expired: boolean;
  maxUsage: number;
  usageCount: number;
  maxParked: number;
  parkedCount: number;
  revokedAt: string | null;
  rotatedFromId: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  sourceCidrs: string[] | null;
}

export interface DeployKeyLimits {
  maxTtlDays: number;
  maxUsage: number;
  maxParked: number;
  maxActivePerImage: number;
  maxActivePerPartner: number;
}

export interface DeployKeyListing {
  partnerId: string;
  deployKeys: DeployKeyRow[];
  /** There are older keys that the answer leaves out. An older server does not say. */
  hasMore?: boolean;
  holdingArea: { parkedCount: number; parkedCap: number };
  enrollment: { switchEnabled: boolean; eligible: boolean; reason: DeployKeyIneligibleReason | null };
  limits: DeployKeyLimits;
}

/** What one key can still do: only an active, unexpired key enrolls. */
export type DeployKeyState = 'active' | 'expired' | 'revoked';

export function deployKeyState(key: Pick<DeployKeyRow, 'status' | 'expired'>): DeployKeyState {
  if (key.status === 'revoked') return 'revoked';
  return key.expired ? 'expired' : 'active';
}

/** The limits a new key carries (mint) or its successor carries (rotate). */
export interface DeployKeyTerms {
  expiresInDays: number;
  maxUsage: number;
  maxParked: number;
  /** Null or empty: any source network. */
  sourceCidrs: string[] | null;
}

function canonicalCidrs(cidrs: string[] | null): string[] | null {
  const list = (cidrs ?? []).map((c) => c.trim()).filter((c) => c.length > 0);
  return list.length > 0 ? list : null;
}

/** `deploy_key_mint` resource (routes/auth/schemas.ts deployKeyMintStepUpResource). */
export interface DeployKeyMintResource extends DeployKeyTerms {
  partnerId: string;
  imageLabel: string;
}

export function canonicalDeployKeyMintResource(input: {
  partnerId: string;
  imageLabel: string;
  terms: DeployKeyTerms;
}): DeployKeyMintResource {
  // Enumerated, never spread: the server digests exactly these keys. The label
  // is trimmed here because the route trims it before digesting.
  return {
    partnerId: input.partnerId,
    imageLabel: input.imageLabel.trim(),
    expiresInDays: input.terms.expiresInDays,
    maxUsage: input.terms.maxUsage,
    maxParked: input.terms.maxParked,
    sourceCidrs: canonicalCidrs(input.terms.sourceCidrs),
  };
}

/** Body for `POST /pre-assignment/deploy-keys`. */
export function deployKeyMintRequestBody(resource: DeployKeyMintResource, name: string, stepUpGrant?: string) {
  return {
    name: name.trim(),
    imageLabel: resource.imageLabel,
    expiresInDays: resource.expiresInDays,
    maxUsage: resource.maxUsage,
    maxParked: resource.maxParked,
    sourceCidrs: resource.sourceCidrs,
    ...(stepUpGrant ? { stepUpGrant } : {}),
  };
}

/**
 * `deploy_key_rotate` resource (deployKeyRotateStepUpResource). The page always
 * sends every limit (prefilled from the old key), so nothing is bound as
 * "inherited" and what the admin saw is exactly what is bound.
 */
export interface DeployKeyRotateResource extends DeployKeyTerms {
  partnerId: string;
  deployKeyId: string;
}

export function canonicalDeployKeyRotateResource(input: {
  partnerId: string;
  deployKeyId: string;
  terms: DeployKeyTerms;
}): DeployKeyRotateResource {
  return {
    partnerId: input.partnerId,
    deployKeyId: input.deployKeyId,
    expiresInDays: input.terms.expiresInDays,
    maxUsage: input.terms.maxUsage,
    maxParked: input.terms.maxParked,
    sourceCidrs: canonicalCidrs(input.terms.sourceCidrs),
  };
}

/** Body for `POST /pre-assignment/deploy-keys/:id/rotate`. */
export function deployKeyRotateRequestBody(resource: DeployKeyRotateResource, name: string, stepUpGrant?: string) {
  return {
    name: name.trim(),
    expiresInDays: resource.expiresInDays,
    maxUsage: resource.maxUsage,
    maxParked: resource.maxParked,
    sourceCidrs: resource.sourceCidrs,
    ...(stepUpGrant ? { stepUpGrant } : {}),
  };
}

/** One entry per line or comma; blanks dropped. The server validates each. */
export function parseSourceCidrs(text: string): string[] {
  return text.split(/[\s,]+/).map((s) => s.trim()).filter((s) => s.length > 0);
}
