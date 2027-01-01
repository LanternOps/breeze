import type { ReactNode } from 'react';
import type { AuthBlockKind } from '../auth/session';
import { SignInFailure, UseAnotherAccount } from './SignInScreen';

const COPY: Record<AuthBlockKind, { title: string; body: string }> = {
  not_provisioned: {
    title: 'Not set up yet',
    body: 'Breeze AI has not been provisioned for your organization. Contact your IT provider to enable it.',
  },
  disabled: {
    title: 'Disabled',
    body: 'Breeze AI is currently disabled for your organization. Contact your IT provider.',
  },
  user_not_permitted: {
    title: 'No access',
    body: 'Your account does not have access to Breeze AI. Contact your IT provider.',
  },
  account_inactive: {
    title: 'Account inactive',
    body: 'Your account is inactive. Contact your IT provider.',
  },
  retryable: {
    title: 'Temporarily unavailable',
    body: 'Something went wrong talking to Breeze. Try again in a moment.',
  },
  unsupported_persona: {
    title: 'Not available',
    body: 'This account cannot be used in this add-in. Use another account.',
  },
  relink_required: {
    title: 'Re-link required',
    body: 'Your technician account needs to be re-linked (e.g. after a password reset). Sign in again to reconnect.',
  },
  access_revoked: {
    title: 'Access revoked',
    body: 'Your access has been revoked. Contact your administrator.',
  },
};

export function BlockedScreen({
  kind,
  busy = false,
  still = false,
  failure,
  onRetry,
  onUseAnotherAccount,
  extra,
}: {
  kind: AuthBlockKind;
  /** A try is under way. The buttons keep the focus, so they are not `disabled`. */
  busy?: boolean;
  /** "Check again" came back with the same answer. */
  still?: boolean;
  failure?: string | null;
  onRetry?: () => void;
  onUseAnotherAccount?: () => void;
  /** Outlook-only technician bind/re-link affordance (App's `signInExtra`). */
  extra?: ReactNode;
}) {
  const copy = COPY[kind];
  return (
    <div
      className="flex min-h-screen flex-col items-center justify-center gap-2 p-6 text-center"
      data-testid={`blocked-${kind}`}
    >
      <div className="text-base font-semibold text-gray-800">{copy.title}</div>
      <p className="text-sm text-gray-500">{copy.body}</p>
      <p className="text-xs text-gray-600" role="status" data-testid="blocked-still">
        {still && !busy ? 'Checked just now. It is still the same.' : ''}
      </p>
      <SignInFailure failure={failure} />
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          aria-disabled={busy || undefined}
          className="rounded-md border border-gray-300 px-4 py-1.5 text-sm text-gray-700 aria-disabled:opacity-50"
          data-testid="blocked-retry"
        >
          {busy ? 'Checking…' : 'Check again'}
        </button>
      )}
      <UseAnotherAccount busy={busy} onClick={onUseAnotherAccount} />
      {extra}
    </div>
  );
}
