import type { TFunction } from 'i18next';
import { expect, it } from 'vitest';
import { stepUpErrorMessage } from './stepUpErrorMessage';

const t = ((key: string) => key) as unknown as TFunction;
const refusal = (message: string, responseCode?: string) => Object.assign(new Error(message), { responseCode });
const text = (err: unknown, typedCode = true) => stepUpErrorMessage(t, err, typedCode, 'fallback');

it('says that the typed code is wrong', () => {
  expect(text(refusal('Invalid credentials', 'mfa_proof_invalid'))).toBe('common:stepUp.codeWrong');
});

it('keeps the words of every other refusal', () => {
  expect(text(refusal('Too many attempts. Try again in 5 minutes.', 'rate_limited'))).toBe('Too many attempts. Try again in 5 minutes.');
  expect(text(refusal('Your account is locked'))).toBe('Your account is locked');
  expect(text('no error at all')).toBe('fallback');
});

it('does not speak of a code to a person who used a passkey', () => {
  expect(text(refusal('Invalid credentials', 'mfa_proof_invalid'), false)).toBe('Invalid credentials');
});
