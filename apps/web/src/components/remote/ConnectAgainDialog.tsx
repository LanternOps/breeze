import { useId, type JSX } from 'react';
import { FolderOpen, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { deviceLiveSessionReason } from '../devices/list/deviceActions';
import { Dialog } from '../shared/Dialog';
import { ReadRegion } from '../shared/states';
import ConnectDesktopButton from './ConnectDesktopButton';
import { RemoteDeviceLine } from './RemoteDeviceLine';
import { useRemoteDevice, type RemoteDevice } from './useRemoteDevice';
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
  const headingId = useId();
  const read = useRemoteDevice(session.deviceId);
  const name = deviceDisplayLabel(session.deviceDisplayName, session.deviceHostname, session.deviceId);

  return (
    <Dialog open onClose={onClose} title={t('sessionHistory.connectAgain.title')} labelledBy={headingId} maxWidth="md" className="space-y-4 p-6">
      <h2 id={headingId} className="text-lg font-semibold">{t('sessionHistory.connectAgain.title')}</h2>
      <ReadRegion
        read={read}
        label={name}
        errorTitle={t('sessionHistory.connectAgain.readFailed', { device: name })}
        layout="rows"
        testId="connect-again"
        size="sm"
      >
        {(device) => <ConnectTo device={device} type={session.type} />}
      </ReadRegion>
      <div className="flex justify-end">
        <button type="button" onClick={onClose} className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted">
          {t('common:actions.cancel')}
        </button>
      </div>
    </Dialog>
  );
}

function ConnectTo({ device, type }: { device: RemoteDevice; type: SessionType }) {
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
        <ConnectDesktopButton
          deviceId={device.id}
          disabled={reason !== undefined}
          disabledTitle={reason}
          isHeadless={device.isHeadless}
          desktopAccess={device.desktopAccess}
          remoteAccessPolicy={policy}
          helperLifecycleMode={device.helperLifecycleMode}
          remoteAccessProviders={device.remoteAccessProviders}
          remoteAccessDefaultProviderId={device.remoteAccessDefaultProviderId}
        />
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
