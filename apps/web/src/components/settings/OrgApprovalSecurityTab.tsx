import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { DEFAULT_ASSURANCE_FLOOR } from '@breeze/shared';
import { getAuthenticatorPolicyState, type AuthenticatorPolicyState } from '../../stores/authenticatorPolicy';
import { formatPolicyDate } from '../approvals/ApproverAssuranceNotice';
import AccessDenied from '../shared/AccessDenied';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { useMayChange } from './PermissionFieldset';
import { useJwtClaims } from '@/lib/authScope';
import { LEVEL_LABEL_KEYS, TIERS, TIER_LABEL_KEYS } from './approvalSecurityLabels';

/**
 * Approval security as it holds for an organization: the partner's rule, to read
 * only. Its one editor is on the Security tab of Partner settings
 * (`PartnerApprovalSecurityCard`); this tab stays for `#approval-security`.
 */
export function OrgApprovalSecurityTab({ canOpenPartnerSettings = false }: { canOpenPartnerSettings?: boolean }) {
  const { t, i18n } = useTranslation('settings');
  const mayRead = useMayChange('users', 'read');
  const session = useJwtClaims();
  // The route answers for the partner of the person who asks. A platform administrator
  // without one gets the platform default, which says nothing about this organization.
  const noPartner = session.status === 'resolved' && session.claims.scope === 'system' && session.claims.partnerId === null;
  const [state, setState] = useState<AuthenticatorPolicyState | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!mayRead || noPartner) return;
    let active = true;
    setFailed(false);
    getAuthenticatorPolicyState()
      .then((answer) => {
        if (!answer?.policy || !answer.effective) throw new Error('no approval-security policy in the answer');
        if (active) setState(answer);
      })
      .catch((err) => {
        console.error('[approval-security] the policy was not read', err);
        if (active) setFailed(true);
      });
    return () => { active = false; };
  }, [mayRead, noPartner, attempt]);

  const deviceRule = ({ effective }: AuthenticatorPolicyState): string => {
    const date = effective.enforceFrom ? formatPolicyDate(effective.enforceFrom, i18n.language) : null;
    if (!effective.requireEnrollment) {
      return `${t('orgApprovalSecurityTab.enforcement.notRequired')}. ${t('orgApprovalSecurityTab.enforcement.notRequiredHint')}`;
    }
    if (effective.source === 'platform_default' && date) return t('orgApprovalSecurityTab.enforcement.inheritedValue', { date });
    return date ? t('orgApprovalSecurityTab.inForce.requiredFrom', { date }) : t('orgApprovalSecurityTab.inForce.required');
  };

  return (
    <section className="space-y-6 rounded-lg border bg-card p-6 shadow-xs" data-testid="approval-security-tab">
      <div className="flex items-start gap-3">
        <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h2 className="text-lg font-semibold">{t('orgApprovalSecurityTab.title')}</h2>
          {!noPartner && (
            <p className="text-sm text-muted-foreground" data-testid="approval-security-scope-note">
              {t('orgApprovalSecurityTab.scopeNote')}
            </p>
          )}
          {canOpenPartnerSettings && !noPartner && (
            <a
              href="/settings/partner#approval-security"
              data-testid="approval-security-partner-link"
              className="mt-2 inline-block text-sm font-medium text-primary hover:underline"
            >
              {t('orgApprovalSecurityTab.partnerSettingsLink')}
            </a>
          )}
        </div>
      </div>

      {!mayRead ? (
        <AccessDenied testId="approval-security-denied" />
      ) : noPartner ? (
        <p className="text-sm text-muted-foreground" data-testid="approval-security-no-partner">{t('orgApprovalSecurityTab.noPartner')}</p>
      ) : (
        <StateRegion label={t('orgApprovalSecurityTab.title')}>
          {failed ? (
            <ErrorState
              title={t('orgApprovalSecurityTab.errors.load')}
              onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }}
              testId="approval-security-error"
            />
          ) : !state ? (
            <LoadingState layout="block" testId="approval-security-loading" />
          ) : (
            <dl className="space-y-4 text-sm">
              <div>
                <dt className="font-medium">{t('orgApprovalSecurityTab.inForce.device')}</dt>
                <dd className="text-muted-foreground" data-testid="approval-security-device">{deviceRule(state)}</dd>
              </div>
              <div>
                <dt className="font-medium">{t('orgApprovalSecurityTab.inForce.levels')}</dt>
                <dd>
                  <ul className="mt-1 divide-y rounded-md border">
                    {TIERS.map((tier) => (
                      <li key={tier} className="flex flex-wrap justify-between gap-x-4 px-3 py-2" data-testid={`approval-security-level-${tier}`}>
                        <span>{t(/* i18n-dynamic */ TIER_LABEL_KEYS[tier])}</span>
                        <span className="text-muted-foreground">
                          {t(/* i18n-dynamic */ LEVEL_LABEL_KEYS[state.policy.floorOverrides[tier] ?? DEFAULT_ASSURANCE_FLOOR[tier]])}
                        </span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
            </dl>
          )}
        </StateRegion>
      )}
    </section>
  );
}
