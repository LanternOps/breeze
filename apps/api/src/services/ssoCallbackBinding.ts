/**
 * Checks on an SSO authorization response that run in the callback before the
 * authorization code is sent to any token endpoint.
 *
 * RFC 9207: when the provider's authorization response carries an `iss`
 * parameter, it must equal the issuer of the provider the sign-in was started
 * with. Providers that send no `iss` are not checked here; the id_token issuer
 * is still checked after the exchange (services/sso.ts verifyIdTokenSignature).
 */

/**
 * RFC 9207 check on the authorization response. A response with no `iss`
 * parameter passes (many providers do not send one; the id_token issuer is
 * still checked after the exchange). A present `iss` must equal the provider's
 * issuer by simple string comparison, with no normalisation; an empty one, or
 * one against a provider with no recorded issuer, is refused.
 */
export function authorizationResponseIssuerMatches(
  expectedIssuer: string | null | undefined,
  responseIssuer: string | undefined,
): boolean {
  if (responseIssuer === undefined) return true;
  if (!expectedIssuer || !responseIssuer) return false;
  return responseIssuer === expectedIssuer;
}
