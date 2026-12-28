/**
 * Which identity provider an account without a password re-authenticates at
 * (`POST /sso/reauth/start`).
 *
 * INVARIANT: the only input is the caller's own user id. The provider comes
 * from the caller's OWN `user_sso_identities`, never from the request; see the
 * route's comment for what a provider input would additionally need.
 */
import { eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { ssoProviders, userSsoIdentities } from '../db/schema';

type SsoProvider = typeof ssoProviders.$inferSelect;

export type ReauthProviderChoice =
  | { ok: true; provider: SsoProvider }
  | { ok: false; status: 400 | 404; error: string };

/**
 * The provider the caller used last among those that can re-authenticate:
 * OpenID Connect and not inactive. Without one, the answer describes the
 * identity that was used last.
 */
export async function chooseReauthProvider(userId: string): Promise<ReauthProviderChoice> {
  const linked = await db
    .select({ provider: ssoProviders })
    .from(userSsoIdentities)
    .leftJoin(ssoProviders, eq(ssoProviders.id, userSsoIdentities.providerId))
    .where(eq(userSsoIdentities.userId, userId))
    .orderBy(
      sql`${userSsoIdentities.lastLoginAt} DESC NULLS LAST`,
      userSsoIdentities.createdAt,
      userSsoIdentities.id,
    );

  const [first] = linked;
  if (!first) return { ok: false, status: 404, error: 'No linked SSO identity' };

  for (const { provider } of linked) {
    if (provider && provider.status !== 'inactive' && provider.type === 'oidc') return { ok: true, provider };
  }
  return !first.provider || first.provider.status === 'inactive'
    ? { ok: false, status: 404, error: 'Provider not found' }
    : { ok: false, status: 400, error: 'Only OIDC re-authentication is currently supported' };
}
