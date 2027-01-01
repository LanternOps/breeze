import { createContext, useContext } from 'react';
import type { ExchangeBranding, ExchangeUser } from '../auth/session';

/** Who is signed in, supplied by App to whatever pane it shows. */
export type PaneAccount = {
  user: ExchangeUser;
  onSignOut: () => void;
  /** The session is being renewed, and there is no connection for it at the moment. */
  reconnecting: boolean;
};

export const PaneAccountContext = createContext<PaneAccount | null>(null);

/** "Signed in as … · Sign out", and the line about a lost connection. Renders nothing outside App. */
export function AccountRow() {
  const account = useContext(PaneAccountContext);
  if (!account) return null;
  const who = account.user.email || account.user.name || '';
  return (
    <div className="px-3 py-1 text-[11px] text-gray-500">
      {/* Always there, so that a screen reader hears it change. */}
      <p role="status" data-testid="reconnecting">
        {account.reconnecting ? 'Restoring the connection to Breeze… You can go on typing.' : ''}
      </p>
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 truncate" title={who} data-testid="signed-in-as">
          Signed in as {who}
        </span>
        <button
          type="button"
          onClick={account.onSignOut}
          className="shrink-0 underline hover:text-gray-800"
          data-testid="sign-out"
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

/** spec §11 white-label hook. branding is absent until the server adds it (D2) — graceful fallback. */
export function BrandingFooter({ branding }: { branding: ExchangeBranding | null }) {
  const name = branding?.displayName?.trim() || 'your IT provider';
  return (
    <div className="border-t border-gray-100">
      <AccountRow />
      <div
        className="flex items-center justify-center gap-1.5 py-1.5 text-[11px] text-gray-400"
        data-testid="branding-footer"
      >
        {branding?.logoUrl ? (
          <img src={branding.logoUrl} alt="" className="h-3.5 w-3.5 rounded-xs object-contain" />
        ) : null}
        <span>Powered by {name}</span>
      </div>
    </div>
  );
}
