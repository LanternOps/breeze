import type { TFunction } from 'i18next';
import { loginPathWithNext } from '../../lib/authNext';
import { navigateTo } from '../../lib/navigation';
import { useAuthStore } from '../../stores/auth';

/** The codes of a 403 that asks for a second factor: the account is allowed, its session is not enough. */
const CODES: ReadonlySet<unknown> = new Set(['MFA_REQUIRED', 'MFA_STEP_UP_REQUIRED']);

export const needsSecondFactor = (status: number, code: unknown): boolean => status === 403 && CODES.has(code);

/** Signed out, or no platform administrator: the page has nothing more to show. */
export const endsAdminPage = (status: number, code: unknown): boolean =>
  status === 401 || (status === 403 && !needsSecondFactor(status, code));

/** For `friendly` of `runAction`: what is missing, in the language of the person. */
export const secondFactorText = (t: TFunction<'admin'>, code: unknown): string | undefined =>
  CODES.has(code) ? t('admin:admin.secondFactorNeeded') : undefined;

/**
 * To the sign-in page, which asks for the second factor after the password and then opens this page again.
 * Null for an account without a password: its provider would sign it in as before, and the factor is missing again.
 * Not for a page whose address holds a secret: the address becomes a part of the sign-in page's own.
 */
export function signInAgain(): (() => void) | null {
  if (useAuthStore.getState().user?.hasPassword === false) return null;
  const path = loginPathWithNext();
  return () => { void navigateTo(path); };
}

/** The code of an answer that was refused. */
export const codeOf = (body: unknown): unknown =>
  typeof body === 'object' && body !== null ? (body as { code?: unknown }).code : undefined;
