import type { ReactNode } from 'react';

/** What the sign-in and the blocked screen share: the way to another account
 *  and the answer of the last try. */
export function SignInFailure({ failure }: { failure?: string | null }) {
  if (!failure) return null;
  return (
    <p className="text-xs text-red-600" role="alert" data-testid="signin-error">
      {failure}
    </p>
  );
}

export function UseAnotherAccount({ busy, onClick }: { busy?: boolean; onClick?: () => void }) {
  if (!onClick) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-disabled={busy || undefined}
      className="text-xs text-gray-600 underline aria-disabled:opacity-50"
      data-testid="use-another-account"
    >
      Use another account
    </button>
  );
}

export function SignInScreen({
  documentNoun,
  expired = false,
  busy = false,
  failure,
  onSignIn,
  onUseAnotherAccount,
  extra,
}: {
  /** What is open: "workbook", "document", "presentation", "email". */
  documentNoun: string;
  /** The session ended in an open pane; the screen lies over it. */
  expired?: boolean;
  /** A try is under way. The buttons keep the focus, so they are not `disabled`. */
  busy?: boolean;
  failure?: string | null;
  onSignIn: () => void;
  onUseAnotherAccount?: () => void;
  /** Outlook-only technician sign-in affordance (App's `signInExtra`). Omitted for Word/Excel/PowerPoint. */
  extra?: ReactNode;
}) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-6 text-center">
      <div className="text-base font-semibold text-gray-800">
        {expired ? 'Sign in again' : 'Breeze AI'}
      </div>
      <p className="text-sm text-gray-500">
        {expired
          ? 'Your session has ended. Sign in to go on where you were. Nothing in this pane is lost.'
          : `Sign in with your work account to use the AI assistant for this ${documentNoun}.`}
      </p>
      <SignInFailure failure={failure} />
      <button
        type="button"
        onClick={onSignIn}
        aria-disabled={busy || undefined}
        className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white aria-disabled:opacity-50"
        data-testid="signin-button"
      >
        {busy ? 'Signing in…' : 'Sign in with Microsoft'}
      </button>
      <UseAnotherAccount busy={busy} onClick={onUseAnotherAccount} />
      {extra}
    </div>
  );
}
