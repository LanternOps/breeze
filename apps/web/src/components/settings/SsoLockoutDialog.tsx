import '@/lib/i18n';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';

// #4068: lockout preflight for enabling Enforce SSO. Mirrors the API's
// POST /sso/providers/enforcement-preflight response.
export type EnforcementPreflight = {
  totalActiveUsers: number;
  unlinkedCount: number;
  selfLockedOut: boolean;
  truncated: boolean;
  loginProvider: { id: string; name: string; type: 'oidc' | 'saml' } | null;
  unlinked: Array<{ id: string; email: string; name: string; isSelf: boolean; hasPasskey: boolean }>;
};

/**
 * Who loses sign-in when enforcement goes live. Mount it only while it asks:
 * the tick belongs to one question. It opens over the form, which keeps its input.
 */
export default function SsoLockoutDialog({ preflight, isLoading = false, onClose, onConfirm }: {
  preflight: EnforcementPreflight;
  /** The answer was sent: nothing closes the question until the server has spoken. */
  isLoading?: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation('settings');
  const [acknowledged, setAcknowledged] = useState(false);

  return (
    <ConfirmDialog
      open
      isLoading={isLoading}
      onClose={onClose}
      onConfirm={onConfirm}
      title={t('ssoProvidersPage.enforceLockoutTitle')}
      message={t('ssoProvidersPage.enforceLockoutSummary', {
        unlinked: preflight.unlinkedCount,
        total: preflight.totalActiveUsers,
      })}
      confirmLabel={t('ssoProvidersPage.enforceLockoutConfirm')}
      confirmDisabled={!acknowledged}
      confirmTestId="enforce-lockout-confirm"
      dialogTestId="enforce-lockout-modal"
    >
      <ul className="max-h-56 space-y-1 overflow-y-auto rounded-md border bg-muted/40 p-3 text-sm">
        {preflight.unlinked.map((user) => (
          <li key={user.id} data-testid="enforce-lockout-user" className="flex flex-wrap items-center gap-2">
            <span className="break-all font-medium">{user.email}</span>
            {user.isSelf && (
              <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-xs font-medium text-destructive">
                {t('ssoProvidersPage.enforceLockoutSelfBadge')}</span>
            )}
            {user.hasPasskey && (
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                {t('ssoProvidersPage.enforceLockoutHasPasskey')}</span>
            )}
          </li>
        ))}
        {preflight.truncated && (
          <li className="text-xs text-muted-foreground">{t('ssoProvidersPage.enforceLockoutTruncated')}</li>
        )}
      </ul>
      {preflight.selfLockedOut && (
        <p className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm font-medium text-destructive">
          {t('ssoProvidersPage.enforceLockoutSelfWarning')}</p>
      )}
      <label className="mt-4 flex items-start gap-3">
        <input
          type="checkbox"
          data-testid="enforce-lockout-ack"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          className="mt-1 h-4 w-4 rounded border-border text-primary focus:ring-primary"
        />
        <span className="text-sm">{t('ssoProvidersPage.enforceLockoutAcknowledge')}</span>
      </label>
    </ConfirmDialog>
  );
}
