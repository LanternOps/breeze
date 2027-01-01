import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { TypedCountConfirm, typedCountMatches } from '../shared/TypedCountConfirm';
import type { AllowlistRisk, DeviceImpact } from './allowlistReach';

type Props = {
  risk: AllowlistRisk;
  /** null = the number of devices could not be read: Confirm stays disabled. */
  impact: DeviceImpact | null;
  confirmLabel: string;
  retrying: boolean;
  onRetry: () => void;
  onConfirm: () => void;
  onClose: () => void;
};

/** The question of #3381. Mounted only while it is being asked. */
export default function AllowlistReachConfirm({ risk, impact, confirmLabel, retrying, onRetry, onConfirm, onClose }: Props) {
  const { t } = useTranslation('policies');
  const [typed, setTyped] = useState('');
  const policy = risk.name ?? t('configurationPolicies.allowlistReach.thisSoftwarePolicy');
  const needsCount = risk.uninstalls && !!impact;

  const effect = () => {
    if (!impact) {
      return risk.uninstalls
        ? t('configurationPolicies.allowlistReach.uninstallUnknownCount', { policy })
        : t('configurationPolicies.allowlistReach.reportUnknownCount', { policy });
    }
    if (risk.uninstalls) {
      return impact.atLeast
        ? t('configurationPolicies.allowlistReach.uninstallAtLeast', { policy, count: impact.count })
        : t('configurationPolicies.allowlistReach.uninstallUpTo', { policy, count: impact.count });
    }
    return impact.atLeast
      ? t('configurationPolicies.allowlistReach.reportAtLeast', { policy, count: impact.count })
      : t('configurationPolicies.allowlistReach.reportUpTo', { policy, count: impact.count });
  };

  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      variant={risk.uninstalls ? 'destructive' : 'warning'}
      title={
        risk.uninstalls
          ? t('configurationPolicies.allowlistReach.uninstallTitle')
          : t('configurationPolicies.allowlistReach.reportTitle')
      }
      message={<span data-testid="allowlist-confirm-effect">{effect()}</span>}
      confirmLabel={confirmLabel}
      confirmDisabled={!impact || (needsCount && !typedCountMatches(impact.count, typed))}
      confirmTestId="allowlist-confirm"
      startOnCancel
    >
      <div className="space-y-3 text-sm">
        {risk.titles !== null && (
          <p className="text-muted-foreground">
            {t('configurationPolicies.allowlistReach.allows', { count: risk.titles })}
          </p>
        )}
        {risk.unread && (
          <p className="text-muted-foreground" data-testid="allowlist-confirm-unread">
            {t('configurationPolicies.allowlistReach.unread')}
          </p>
        )}
        {!impact && (
          <div className="space-y-2" role="alert">
            <p className="text-destructive">{t('configurationPolicies.allowlistReach.countUnreadable')}</p>
            <button
              type="button"
              data-testid="allowlist-confirm-retry"
              disabled={retrying}
              onClick={onRetry}
              className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
            >
              {t('configurationPolicies.allowlistReach.retry')}
            </button>
          </div>
        )}
        {needsCount && (
          <TypedCountConfirm
            count={impact.count}
            value={typed}
            onChange={setTyped}
            label={t('configurationPolicies.allowlistReach.typeCount', { count: impact.count })}
            testId="allowlist-confirm-count"
          />
        )}
      </div>
    </ConfirmDialog>
  );
}
