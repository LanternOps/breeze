import type { TFunction } from 'i18next';

/** True when the server refused the typed code itself, not something else about the step-up. */
export function isWrongStepUpCode(err: unknown): boolean {
  return (err as { responseCode?: unknown } | null)?.responseCode === 'mfa_proof_invalid';
}

/**
 * Why a step-up was refused, for the person who typed an authenticator code.
 * The server answers a wrong code with the general words of a failed sign-in,
 * so the refusal is told by its code (`MFA_PROOF_INVALID` in routes/auth/helpers.ts).
 */
export function stepUpErrorMessage(t: TFunction, err: unknown, typedCode: boolean, fallback: string): string {
  if (typedCode && isWrongStepUpCode(err)) {
    return t('common:stepUp.codeWrong');
  }
  return err instanceof Error && err.message ? err.message : fallback;
}
