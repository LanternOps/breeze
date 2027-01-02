/**
 * Who started a sign-out. Sent as `trigger` in the body of POST /auth/logout and
 * POST /auth/cf-access-logout/prepare.
 *
 * Both kinds end the sign-in everywhere. Only `user_request` also ends the
 * person's direct remote desktops: a technician may be working in one while the
 * console, idle, signs itself out.
 */
export const SIGN_OUT_TRIGGERS = [
  /** The person pressed "Sign out". */
  'user_request',
  /** The console signed them out after a time without activity. */
  'inactivity',
] as const;

export type SignOutTrigger = (typeof SIGN_OUT_TRIGGERS)[number];
