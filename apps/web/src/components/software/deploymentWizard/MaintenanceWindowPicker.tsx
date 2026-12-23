import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { DeploymentWindow, DeploymentWindowsState } from './useDeploymentWindows';

/** Why the maintenance-window option cannot be chosen now; nothing once windows are loaded. */
export function MaintenanceWindowStatus({ state, onRetry }: { state: DeploymentWindowsState; onRetry: () => void }) {
  const { t } = useTranslation('policies');
  if (state.status === 'ready') return null;
  return (
    <div
      role={state.status === 'error' ? 'alert' : 'status'}
      data-testid="deployment-window-status"
      className={state.status === 'error' ? 'mt-1 text-xs text-destructive' : 'mt-1 text-xs text-muted-foreground'}
    >
      {state.status === 'noOrganization' && t('software.deploymentWizard.windowNeedsOneOrganization')}
      {state.status === 'loading' && t('software.deploymentWizard.loadingWindows')}
      {state.status === 'empty' && t('software.deploymentWizard.noWindows')}
      {state.status === 'error' && (
        <>
          {t('software.deploymentWizard.windowsFailed')}{' '}
          <button type="button" onClick={onRetry} data-testid="deployment-window-retry" className="font-medium underline underline-offset-4">
            {t('software.deploymentWizard.tryAgain')}
          </button>
        </>
      )}
    </div>
  );
}

export function MaintenanceWindowSelect({ windows, value, onChange }: {
  windows: DeploymentWindow[];
  value: string;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation('policies');
  return (
    <div className="mt-4">
      <label htmlFor="deployment-window" className="text-xs font-semibold uppercase text-muted-foreground">
        {t('software.deploymentWizard.maintenanceWindow')}
      </label>
      <select
        id="deployment-window"
        data-testid="deployment-window-select"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      >
        <option value="">{t('software.deploymentWizard.chooseWindow')}</option>
        {windows.map((window) => (
          <option key={window.id} value={window.id}>
            {t('software.deploymentWizard.windowOption', {
              name: window.name,
              start: formatDateTime(window.startTime),
              end: formatDateTime(window.endTime),
            })}
          </option>
        ))}
      </select>
      <p className="mt-2 text-xs text-muted-foreground">{t('software.deploymentWizard.windowStartNote')}</p>
    </div>
  );
}
