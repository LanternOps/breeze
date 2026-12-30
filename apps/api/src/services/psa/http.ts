import { isHosted } from '../../config/env';
import { checkSsrfSafe, type SsrfMode } from '../ssrfGuard';
import { safeFetch, SsrfBlockedError, type SafeFetchInit } from '../urlSafety';
import { callerSafeOutboundError } from '../outboundFailureMessage';

const DEFAULT_PSA_TIMEOUT_MS = 20_000;

/**
 * Ceiling on a single PSA response body.
 *
 * `safeFetch` treats an unset `maxBytes` as unbounded, which was survivable when
 * every PSA call was a one-shot request. Company import walks up to
 * MAX_PSA_PAGES responses per preview against a TENANT-CONTROLLED `baseUrl`, so
 * an operator pointing a connection at their own server could otherwise make the
 * API buffer that many arbitrarily-large bodies in memory. 8 MiB is far above any
 * real page of companies or tickets (100 companies is a few KB) while keeping a
 * hostile endpoint bounded.
 */
const MAX_PSA_RESPONSE_BYTES = 8 * 1024 * 1024;

// On-prem PSAs (ConnectWise / Autotask / ServiceNow / Jira Data Center, etc.)
// legitimately live on the customer LAN, so on SELF-HOSTED deployments their
// base URL may be plain http:// and/or an RFC1918/ULA address. Hosted SaaS stays
// strict (HTTPS-only, no private networking) because a private IP is genuinely
// unreachable from us and is a real SSRF target. Loopback, link-local, cloud
// metadata, and CGNAT remain blocked in BOTH modes (see ssrfGuard +
// urlSafety.isAlwaysBlockedIp).
//
// Fail closed: only open http/RFC1918 when self-host is AFFIRMATIVELY declared
// (IS_HOSTED explicitly set to a recognized non-truthy value: 'false'/'0'/'no'/
// 'off'). Unset/empty/garbage IS_HOSTED => strict, mirroring the #570 hardening
// lesson and the dnsProviders precedent (an unmapped IS_HOSTED must never
// silently weaken security). `!isHosted()` is implied by falsey-set membership
// but kept explicit so the truthy/falsey vocabularies can never drift apart.
function psaAllowsPrivateNetwork(): boolean {
  const isHostedRaw = (process.env.IS_HOSTED ?? '').trim().toLowerCase();
  const recognizedSelfHostSignal = new Set(['0', 'false', 'no', 'off']).has(isHostedRaw);
  return recognizedSelfHostSignal && !isHosted();
}

export function validatePsaBaseUrl(rawUrl: string): string | null {
  // Self-hosted operators own both ends, so permit http + RFC1918/ULA via the
  // on-prem mode. Hosted SaaS keeps the strict HTTPS-only, no-private-IP mode.
  const mode: SsrfMode = psaAllowsPrivateNetwork() ? 'on-prem-http' : 'strict-https';
  const result = checkSsrfSafe(rawUrl, { mode });
  return result.ok ? null : result.reason ?? 'URL is not safe';
}

/**
 * Why a base URL cannot be saved or tested, or null. It consists of scheme,
 * host and an optional path (some products are served below one): adapters
 * append their own path and query, and credentials belong in the credential
 * fields. Checked when a connection is written or tested.
 */
export function psaBaseUrlPartsError(rawUrl: string): string | null {
  // The raw text, because `URL` reports an empty query or fragment as absent.
  if (rawUrl.includes('?')) return 'URL must not contain a query';
  if (rawUrl.includes('#')) return 'URL must not contain a fragment';
  try {
    const url = new URL(rawUrl);
    return url.username || url.password ? 'URL must not contain a user name or password' : null;
  } catch {
    return 'URL is not valid';
  }
}

function urlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return '(unparsable URL)';
  }
}

export async function psaFetch(input: string | URL, init: SafeFetchInit = {}): Promise<Response> {
  const rawUrl = String(input);
  const staticError = validatePsaBaseUrl(rawUrl);
  if (staticError) {
    throw new SsrfBlockedError(`PSA URL rejected: ${staticError}`);
  }

  try {
    return await safeFetch(rawUrl, {
      timeoutMs: DEFAULT_PSA_TIMEOUT_MS,
      maxBytes: MAX_PSA_RESPONSE_BYTES,
      // Self-hosters may legitimately reach RFC1918/ULA PSAs; metadata/loopback/
      // link-local/CGNAT stay blocked even when this is true. Hosted SaaS: strict.
      allowPrivateNetwork: psaAllowsPrivateNetwork(),
      ...init,
    });
  } catch (error) {
    if (error instanceof SsrfBlockedError) throw error;
    // Adapters put a thrown error's message into results shown to the tenant,
    // so the error leaving here carries caller-safe text. The original stays
    // as `cause` for logging, and its errno `code` stays readable for callers
    // that classify retries by it.
    console.warn('[psa] outbound request failed', { host: urlHost(rawUrl), error });
    const safe = callerSafeOutboundError(error);
    if (safe !== error) {
      const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
      const code = typeof e?.code === 'string' ? e.code : e?.cause?.code;
      if (typeof code === 'string') Object.assign(safe, { code });
    }
    throw safe;
  }
}
