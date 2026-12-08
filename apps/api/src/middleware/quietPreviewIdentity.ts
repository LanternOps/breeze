import type { Context } from 'hono';
import { verifyToken } from '../services/jwt';
import { isUserTokenRevoked } from '../services/tokenRevocation';

/**
 * The partner of a signed-in caller, read quietly, for a preview check that runs before
 * authentication on a router that exists only for one feature (preview features per partner,
 * spec docs/superpowers/specs/api-platform/2026-12-08-partner-preview-features-design.md §4.4).
 *
 * It does only this: read `Authorization: Bearer …`, verify the token (signature, issuer,
 * audience, expiry), require an access token of partner or organization scope that carries a
 * partner id, and run the read-only revocation check (Redis; counts as revoked when Redis is
 * unavailable). Then it returns the token's partner id. Anything else, including any thrown
 * error, returns null.
 *
 * It never calls `authMiddleware`, charges no rate budget, writes no audit row, reads no
 * database and sets no response header. That keeps a caller without credentials, a caller with
 * a bad token and a caller whose partner has no grant indistinguishable: `requireFeature`
 * answers all three with the not-found response. Only a granted partner's caller continues to
 * `authMiddleware`, which then decides as usual (user status, epochs, MFA, IP allowlist).
 */
export async function quietPreviewPartnerId(c: Context): Promise<string | null> {
  try {
    const header = c.req.header('Authorization');
    if (!header || !header.startsWith('Bearer ')) return null;
    const token = header.slice(7);
    if (token === '') return null;

    const payload = await verifyToken(token);
    if (!payload || payload.type !== 'access') return null;
    if (payload.scope !== 'partner' && payload.scope !== 'organization') return null;
    if (typeof payload.sub !== 'string' || payload.sub === '') return null;
    if (typeof payload.partnerId !== 'string' || payload.partnerId === '') return null;

    if (await isUserTokenRevoked(payload.sub, payload.iat)) return null;
    return payload.partnerId;
  } catch {
    // Fail closed and quiet: an unexpected error is a caller we could not identify.
    return null;
  }
}
