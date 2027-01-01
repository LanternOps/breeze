import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { signInNoticeText } from './signInNotice';

it('says why the sign-in page is there', () => {
  expect(signInNoticeText('session_ended')).toBe('Your session has ended. Sign in again.');
  expect(signInNoticeText('password_changed')).toBe('Your password was changed. Sign in again with the new password.');
  expect(signInNoticeText('mfa_expired')).toBe('This sign-in timed out. Start again.');
  expect(signInNoticeText(null)).toBeNull();
});

// No React Native test runtime here (vitest.config.ts), so the shipped source is read.
const read = (path: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), path), 'utf8');

it('the fields of the sign-in page have spoken names and its error is announced', () => {
  const source = read('./LoginScreen.tsx');
  expect(source).toMatch(/accessibilityLabel="Email"/);
  expect(source).toMatch(/accessibilityLabel="Password"/);
  expect(source).toMatch(/if \(error\) AccessibilityInfo\.announceForAccessibility\(error\)/);
});

it('RootNavigator listens to both signals, and the code page sends through the sender', () => {
  const root = read('../../navigation/RootNavigator.tsx');
  expect(root).toMatch(/return wireSessionSignals\(\{\s*subscribeEnded: onSessionEnded,\s*subscribeBlocked: onDeviceBlocked,/);
  expect(root).toMatch(/if \(deviceBlock\) \{/);
  expect(root).toMatch(/fetchUser: keepSessionOnRefusedAddress\(getCurrentUser\)/);
  const mfa = read('./MfaChallengeScreen.tsx');
  expect(mfa).toMatch(/smsSender\.sendFirst\(mfaChallenge\.tempToken\)/);
  // The one call to the API is the sender's.
  expect(mfa.match(/sendMfaSms\b/g)).toHaveLength(2);
  // A code that is being checked decides itself whether the sign-in is over.
  expect(mfa).toMatch(/if \(!store\.getState\(\)\.auth\.isLoading\) dispatch\(mfaSessionExpired/);
});

it('the status bar is light whatever the phone is set to', () => {
  expect(read('../../../App.tsx')).toMatch(/<StatusBar style="light" \/>/);
});
