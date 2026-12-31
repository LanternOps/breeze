import { useCallback, useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { deviceLiveSessionReason } from '../devices/list/deviceActions';
import { Dialog } from '../shared/Dialog';
import { ReadRegion } from '../shared/states';
import ConnectDesktopButton from './ConnectDesktopButton';
import { hasNoDefaultTool } from './connectMenuModel';
import { useRemoteDevice, type RemoteDevice } from './useRemoteDevice';
import '@/lib/i18n';

interface DeviceSessionDialogProps {
  deviceId: string;
  /** What the person calls the device. */
  name: string;
  title: string;
  testId: string;
  onClose: () => void;
  children: (device: RemoteDevice, onPreparingChange: (preparing: boolean) => void) => ReactNode;
}

/**
 * A dialog that starts a session on a device a list or a history shows. Those
 * do not know the device's present state, so it is read when this opens. A
 * desktop connect cannot be taken back once it is being prepared, so the
 * dialog stays open until that is over.
 */
export function DeviceSessionDialog({ deviceId, name, title, testId, onClose, children }: DeviceSessionDialogProps): JSX.Element {
  const { t } = useTranslation(['remote', 'devices']);
  const headingId = useId();
  const holdId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);
  const [connect, setConnect] = useState<'none' | 'preparing' | 'done'>('none');
  const preparing = connect === 'preparing';
  const onPreparingChange = useCallback((now: boolean) => setConnect(now ? 'preparing' : 'done'), []);
  const close = () => {
    if (!preparing) onClose();
  };
  // The connect button is disabled meanwhile and would drop the focus out of the dialog.
  useEffect(() => {
    if (preparing) closeRef.current?.focus();
  }, [preparing]);
  const read = useRemoteDevice(deviceId);

  return (
    <Dialog open onClose={close} title={title} labelledBy={headingId} maxWidth="md" className="space-y-4 p-6">
      <h2 id={headingId} className="text-lg font-semibold">{title}</h2>
      <ReadRegion
        read={read}
        label={name}
        errorTitle={t('sessionHistory.connectAgain.readFailed', { device: name })}
        layout="rows"
        testId={testId}
        size="sm"
      >
        {(device) => children(device, onPreparingChange)}
      </ReadRegion>
      <div className="flex items-center justify-end gap-3">
        {preparing && (
          <p id={holdId} role="status" className="text-sm text-muted-foreground" data-testid={`${testId}-preparing`}>
            {t('sessionHistory.connectAgain.preparing')}
          </p>
        )}
        <button
          ref={closeRef}
          type="button"
          onClick={close}
          aria-disabled={preparing || undefined}
          aria-describedby={preparing ? holdId : undefined}
          className="shrink-0 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid={`${testId}-close`}
        >
          {connect === 'done' ? t('common:actions.close') : t('common:actions.cancel')}
        </button>
      </div>
    </Dialog>
  );
}

interface DesktopConnectProps {
  device: RemoteDevice;
  onPreparingChange: (preparing: boolean) => void;
  /** The press that opened the dialog was already the press on Connect. */
  autoStart?: boolean;
  /** `tab`: a tool was opened in a new tab, and nothing says whether the browser let it. */
  onConnected?: (how?: 'tab') => void;
  /** Shows why no desktop session is possible as text beside the button. */
  showReason?: boolean;
}

/** The record's Connect Desktop for a device that a dialog has just read. */
export function DesktopConnect({ device, ...connect }: DesktopConnectProps): JSX.Element {
  const { t } = useTranslation('devices');
  const reason = deviceLiveSessionReason(device.status ?? '', t);
  return (
    <ConnectDesktopButton
      deviceId={device.id}
      disabled={reason !== undefined}
      disabledTitle={reason}
      isHeadless={device.isHeadless}
      desktopAccess={device.desktopAccess}
      remoteAccessPolicy={device.remoteAccessPolicy}
      helperLifecycleMode={device.helperLifecycleMode}
      remoteAccessProviders={device.remoteAccessProviders}
      remoteAccessDefaultProviderId={device.remoteAccessDefaultProviderId}
      noDefaultTool={hasNoDefaultTool(device)}
      {...connect}
      // Its messages open below the button; in here they would lie on the button that closes the dialog.
      className="[&>.absolute]:static [&>.absolute]:w-full"
    />
  );
}
