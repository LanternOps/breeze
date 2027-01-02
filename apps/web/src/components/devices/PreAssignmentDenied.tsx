import { ShieldAlert } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import { useAuthStore } from '../../stores/auth';
import AccessDenied from '../shared/AccessDenied';
import { hasPermission } from '../../lib/permissions';
import '../../lib/i18n';

/**
 * Why a holding-area route refused with 403. Every `/pre-assignment/*` route
 * runs `requireMfa()` (routes/preAssignmentShared.ts), which answers
 * `{ code: 'MFA_REQUIRED' }` for a session that is not MFA-assured; that is
 * fixed by signing in with a second factor, not by asking for a role.
 */
export type PreAssignmentDenial = 'mfa' | 'permission';

export async function readPreAssignmentDenial(response: Response): Promise<PreAssignmentDenial> {
  const body = await response.json().catch(() => null) as { code?: unknown } | null;
  return body?.code === 'MFA_REQUIRED' ? 'mfa' : 'permission';
}

/**
 * The 403 state of the holding area. A permission refusal is AccessDenied; an
 * MFA refusal says how to get an MFA-assured session, with the same three
 * roads AddDeviceModal names for its MFA-gated actions: set MFA up in the
 * profile and sign in again; sign in again with the factor already enrolled
 * (a session from before the enrollment); or, for an account with no password
 * (SSO only), ask for MFA trust on the identity provider.
 */
export default function PreAssignmentDenied({ denial, testId }: { denial: PreAssignmentDenial; testId: string }) {
  const { t } = useTranslation('devices');
  // `=== false` on purpose: absent means unknown, which keeps the default copy.
  const isSsoOnlyAccount = useAuthStore((s) => s.user?.hasPassword) === false;
  const mfaEnabled = useAuthStore((s) => s.user?.mfaEnabled) === true;

  // A partner user who is not a full partner admin and has no devices:write
  // (the built-in Partner Technician role) is told what the holding area
  // needs, instead of a bare refusal (#14488 review). `=== false`: unknown
  // keeps the generic copy.
  const notPartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) === false;
  const permissions = useAuthStore((s) => s.user?.permissions);
  const roleNeeded = notPartnerWide && permissions !== undefined && !hasPermission(permissions, 'devices', 'write');

  if (denial === 'permission') {
    return <AccessDenied testId={testId} message={roleNeeded ? t('unassignedDevices.technicianRoleNeeded') : undefined} />;
  }

  return (
    <div
      className="rounded-lg border border-warning/40 bg-warning/10 p-8 text-center"
      data-testid={`${testId}-mfa`}
      role="alert"
    >
      <ShieldAlert className="mx-auto h-10 w-10 text-warning-ink" aria-hidden="true" />
      <h2 className="mt-4 text-base font-semibold">{t('unassignedDevices.mfaRequired.title')}</h2>
      <p className="mx-auto mt-1 max-w-md text-sm text-foreground/70 dark:text-muted-foreground">
        {isSsoOnlyAccount ? t('unassignedDevices.mfaRequired.sso')
          : mfaEnabled ? t('unassignedDevices.mfaRequired.signInAgain')
            : (
              <Trans
                t={t}
                i18nKey="unassignedDevices.mfaRequired.setUp"
                components={{
                  link: <a href="/settings/profile" className="font-medium underline hover:no-underline" data-testid={`${testId}-mfa-setup`} />,
                }}
              />
            )}
      </p>
    </div>
  );
}
