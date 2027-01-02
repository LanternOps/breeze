import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type { DeploymentWindow, DeploymentWindowsState } from './useDeploymentWindows';

/** Why the maintenance-window option cannot be chosen now; nothing once windows are loaded. */
export function MaintenanceWindowStatus({ id, state, onRetry }: {
  id: string;
  state: DeploymentWindowsState;
  onRetry: () => void;
}) {
  const { t } = useTranslation('policies');
  if (state.status === 'ready') return null;
  return (
    <div
      id={id}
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

type Translate = ReturnType<typeof useTranslation<'policies'>>['t'];

/** What the window was made for, so that one for a single site can be told from one for everything. */
function windowCovers(t: Translate, window: DeploymentWindow): string | null {
  switch (window.targetType) {
    case 'all':
      return t('software.deploymentWizard.windowFor.all');
    case 'site':
      return window.siteIds?.length
        ? t('software.deploymentWizard.windowFor.sites', { count: window.siteIds.length })
        : t('software.deploymentWizard.windowFor.someSites');
    case 'group':
      return window.groupIds?.length
        ? t('software.deploymentWizard.windowFor.groups', { count: window.groupIds.length })
        : t('software.deploymentWizard.windowFor.someGroups');
    case 'device':
      return window.deviceIds?.length
        ? t('software.deploymentWizard.windowFor.devices', { count: window.deviceIds.length })
        : t('software.deploymentWizard.windowFor.someDevices');
    default:
      return null;
  }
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
        aria-describedby="deployment-window-target-note deployment-window-time-zone deployment-window-start-note"
        onChange={(event) => onChange(event.target.value)}
        className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
      >
        <option value="">{t('software.deploymentWizard.chooseWindow')}</option>
        {windows.map((window) => (
          <option key={window.id} value={window.id}>
            {[
              t('software.deploymentWizard.windowOption', {
                name: window.name,
                start: formatDateTime(window.startTime),
                end: formatDateTime(window.endTime),
              }),
              windowCovers(t, window),
            ].filter(Boolean).join(' · ')}
          </option>
        ))}
      </select>
      <p id="deployment-window-target-note" className="mt-2 text-xs text-muted-foreground">
        {t('software.deploymentWizard.windowTargetNote')}
      </p>
      <p id="deployment-window-time-zone" className="mt-2 text-xs text-muted-foreground">
        {t('software.deploymentWizard.windowTimeZone', { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })}
      </p>
      <p id="deployment-window-start-note" className="mt-2 text-xs text-muted-foreground">
        {t('software.deploymentWizard.windowStartNote')} {t('software.deploymentWizard.offlineDevicesNote')}
      </p>
    </div>
  );
}
