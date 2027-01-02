import { useTranslation } from 'react-i18next';
import { TargetCountText } from '../../filters/TargetCount';
import type { TargetDeviceCount } from './useTargetDeviceCount';

/** The review step's line under a group, filter or all-devices target. */
export function TargetDeviceCountLine({ state, onRetry }: { state: TargetDeviceCount; onRetry: () => void }) {
  const { t } = useTranslation('policies');
  if (state.status === 'idle') return null;
  if (state.status === 'refused') {
    return (
      <p role="alert" className="mt-1 text-xs text-destructive">
        <TargetCountText count={state.count} />
      </p>
    );
  }
  if (state.status === 'error') {
    return (
      <p role="alert" className="mt-1 text-xs text-destructive">
        {t('software.deploymentWizard.deviceCountFailed')}{' '}
        <button type="button" onClick={onRetry} data-testid="deployment-device-count-retry" className="font-medium underline underline-offset-4">
          {t('software.deploymentWizard.tryAgain')}
        </button>
      </p>
    );
  }
  return (
    <p role="status" className="mt-1 text-xs font-medium">
      {state.status !== 'ready'
        ? t('software.deploymentWizard.countingDevices')
        : state.bound === 'upTo'
          ? t('software.deploymentWizard.upToDevices', { count: state.count })
          : state.bound === 'atLeast'
            ? t('software.deploymentWizard.atLeastDevices', { count: state.count })
            : t('software.deploymentWizard.aboutDevices', { count: state.count })}
    </p>
  );
}
