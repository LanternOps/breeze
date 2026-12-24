import { useId, type JSX } from 'react';
import { FolderOpen, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { deviceLiveSessionReason } from '../devices/list/deviceActions';
import { DesktopConnect, DeviceSessionDialog } from './DeviceSessionDialog';
import { RemoteDeviceLine } from './RemoteDeviceLine';
import type { RemoteDevice } from './useRemoteDevice';
import type { RemoteSession, SessionType } from './SessionHistory';
import '@/lib/i18n';

/** The permission each kind of session needs: the one its button on the device record asks for. */
export function connectAgainPermission(type: SessionType): string {
  return type === 'file_transfer' ? 'devices:execute' : 'remote:access';
}

/**
 * Connect again to the device of an ended session. The history does not know
 * the device's present state, so it is read when this opens. Nothing starts
 * before the button in here is pressed.
 */
export function ConnectAgainDialog({ session, onClose }: { session: RemoteSession; onClose: () => void }): JSX.Element {
  const { t } = useTranslation(['remote', 'devices']);
  return (
    <DeviceSessionDialog
      deviceId={session.deviceId}
      name={deviceDisplayLabel(session.deviceDisplayName, session.deviceHostname, session.deviceId)}
      title={t('sessionHistory.connectAgain.title')}
      testId="connect-again"
      onClose={onClose}
    >
      {(device, onPreparingChange) => <ConnectTo device={device} type={session.type} onPreparingChange={onPreparingChange} />}
    </DeviceSessionDialog>
  );
}

function ConnectTo({ device, type, onPreparingChange }: {
  device: RemoteDevice;
  type: SessionType;
  onPreparingChange: (preparing: boolean) => void;
}) {
  const { t } = useTranslation(['remote', 'devices']);
  const reasonId = useId();
  const notOnline = deviceLiveSessionReason(device.status ?? '', t);
  const policy = device.remoteAccessPolicy;
  // The desktop button says itself what else keeps it from connecting.
  const toolsForbidden = type !== 'desktop' && policy?.remoteTools === false
    ? policy.policyName
      ? t('remoteToolsPage.policyDisabledNamed', { name: policy.policyName })
      : t('remoteToolsPage.policyDisabled')
    : undefined;
  const reason = notOnline ?? toolsForbidden;
  const Icon = type === 'terminal' ? Terminal : FolderOpen;
  const tool = type === 'terminal' ? 'terminal' : 'files';

  return (
    <div className="space-y-3">
      <RemoteDeviceLine
        deviceId={device.id}
        displayName={device.displayName}
        hostname={device.hostname}
        orgId={device.orgId}
        orgName={device.orgName}
      />
      {reason && (
        <p id={reasonId} className="text-sm text-warning-ink" data-testid="connect-again-reason">{reason}</p>
      )}
      {type === 'desktop' ? (
        <DesktopConnect device={device} onPreparingChange={onPreparingChange} />
      ) : (
        <button
          type="button"
          aria-disabled={reason !== undefined || undefined}
          aria-describedby={reason ? reasonId : undefined}
          onClick={() => {
            if (reason === undefined) void navigateTo(`/remote/${tool}/${encodeURIComponent(device.id)}`);
          }}
          className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="connect-again-open"
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
          {type === 'terminal' ? t('sessionHistory.connectAgain.openTerminal') : t('sessionHistory.connectAgain.openFiles')}
        </button>
      )}
    </div>
  );
}
