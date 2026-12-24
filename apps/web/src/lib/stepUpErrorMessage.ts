import type { TFunction } from 'i18next';

/**
 * Why a step-up was refused, for the person who typed an authenticator code.
 * The server answers a wrong code with the general words of a failed sign-in,
 * so the refusal is told by its code (`MFA_PROOF_INVALID` in routes/auth/helpers.ts).
 */
export function stepUpErrorMessage(t: TFunction, err: unknown, typedCode: boolean, fallback: string): string {
  if (typedCode && (err as { responseCode?: unknown } | null)?.responseCode === 'mfa_proof_invalid') {
    return t('common:stepUp.codeWrong');
  }
  return err instanceof Error && err.message ? err.message : fallback;
}
