import type { SignInNotice } from '../../store/authSlice';

/** Why the sign-in page is there although the person did not ask for it. */
export function signInNoticeText(notice: SignInNotice | null): string | null {
  switch (notice) {
    case 'session_ended':
      return 'Your session has ended. Sign in again.';
    case 'password_changed':
      return 'Your password was changed. Sign in again with the new password.';
    case 'mfa_expired':
      return 'This sign-in timed out. Start again.';
    case null:
      return null;
  }
}
