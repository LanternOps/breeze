/**
 * The payload of an access token, WITHOUT verification: a hint for the browser,
 * never an authorization decision. Null when the token is absent or cannot be
 * read. Free of store imports, so the auth store can use it too; components
 * read scope and tenant through `lib/authScope`.
 */
export function decodeAccessToken(token: string | null | undefined): Record<string, unknown> | null {
  if (!token) return null;
  try {
    const payload: unknown = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The user a token was issued to; null when that cannot be read. */
export function accessTokenUserId(token: string | null | undefined): string | null {
  const sub = decodeAccessToken(token)?.sub;
  return typeof sub === 'string' && sub ? sub : null;
}
