import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import type { LostAnswer } from './useLostAnswer';

type LostAnswerNoticeProps = {
  id: string;
  lost: LostAnswer;
  /** What is not known: whether the settings were saved, or whether the policy was created. */
  about?: 'save' | 'policy';
  className?: string;
};

/**
 * Says that the result of a save is not known yet, and why its button waits.
 * Keep it mounted: its region is announced only when it stood there before its text.
 */
export default function LostAnswerNotice({ id, lost, about = 'save', className = '' }: LostAnswerNoticeProps) {
  useTranslation(['policies', 'common']);
  // Once it stands there, Retry stays during the next check, so that it keeps the keyboard's focus.
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (lost.state !== 'checking') setFailed(lost.state === 'failed');
  }, [lost.state]);
  const checking = lost.state === 'checking';
  const text =
    about === 'policy'
      ? [
          i18n.t('policies:configurationPolicies.lostAnswer.policyUnknown'),
          checking
            ? i18n.t('policies:configurationPolicies.lostAnswer.policyChecking')
            : i18n.t('policies:configurationPolicies.lostAnswer.policyCheckFailed'),
          i18n.t('policies:configurationPolicies.lostAnswer.buttonsWait'),
        ]
      : [
          i18n.t('policies:configurationPolicies.lostAnswer.notKnown'),
          checking
            ? i18n.t('policies:configurationPolicies.lostAnswer.checking')
            : i18n.t('policies:configurationPolicies.lostAnswer.checkFailed'),
        ];
  return (
    <div
      className={
        lost.state
          ? `flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink ${className}`
          : 'sr-only'
      }
      data-testid={lost.state ? 'config-policy-not-known' : undefined}
    >
      <p id={id} role="status" className="min-w-0 flex-1">
        {lost.state && text.join(' ')}
      </p>
      {lost.state && (failed || !checking) && (
        <button
          type="button"
          onClick={checking ? undefined : lost.retry}
          aria-disabled={checking || undefined}
          data-testid="config-policy-not-known-retry"
          className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium text-foreground transition hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {i18n.t('common:actions.retry')}
        </button>
      )}
    </div>
  );
}
