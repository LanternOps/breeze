import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import { DesktopConnect, DeviceSessionDialog } from './DeviceSessionDialog';
import { RemoteDeviceLine } from './RemoteDeviceLine';
import '@/lib/i18n';

export interface ConnectTarget {
  id: string;
  hostname?: string | null;
  displayName?: string | null;
}

/**
 * Connect for a page that shows many devices: one dialog for all of them, with
 * the launcher of the device record in it. Nothing is asked about a device
 * before `open`. The dialog reads the device and starts the connect the record's
 * main button would start; with `choose` it waits for a choice of tool instead.
 * It closes when the viewer has connected or the tool was launched, and stays
 * for whatever the launcher has to say otherwise.
 */
export function useDeviceConnect(): { open: (target: ConnectTarget, how?: 'start' | 'choose') => void; dialog: ReactNode } {
  const { t } = useTranslation('remote');
  const [request, setRequest] = useState<{ target: ConnectTarget; how: 'start' | 'choose' } | null>(null);
  // One at a time: the rest of a double click must not start another.
  const open = useCallback((target: ConnectTarget, how: 'start' | 'choose' = 'start') => {
    setRequest((current) => current ?? { target, how });
  }, []);
  const [tabOpened, setTabOpened] = useState(false);
  const close = useCallback(() => {
    setRequest(null);
    setTabOpened(false);
  }, []);

  const dialog = request && (
    // A React event in the dialog would bubble to the row or card that holds the host.
    <div className="contents" onClick={(event) => event.stopPropagation()}>
      <DeviceSessionDialog
        key={request.target.id}
        deviceId={request.target.id}
        name={deviceDisplayLabel(request.target.displayName, request.target.hostname, request.target.id)}
        title={request.how === 'choose' ? t('connectDevice.chooseTitle') : t('connectDevice.title')}
        testId="connect-device"
        onClose={close}
      >
        {(device, onPreparingChange) => (
          <div className="space-y-3">
            <RemoteDeviceLine
              deviceId={device.id}
              displayName={device.displayName}
              hostname={device.hostname}
              orgId={device.orgId}
              orgName={device.orgName}
            />
            <DesktopConnect
              device={device}
              autoStart={request.how === 'start'}
              showReason
              onPreparingChange={onPreparingChange}
              onConnected={(how) => {
                // The press was some requests ago, so the browser may have kept the
                // tab from opening: the dialog stays for another press.
                if (how === 'tab' && request.how === 'start' && !tabOpened) setTabOpened(true);
                // One that was given up on comes through: another device's dialog may be open by now.
                else setRequest((current) => (current === request ? null : current));
              }}
            />
            {tabOpened && (
              <p role="status" className="text-sm text-muted-foreground" data-testid="connect-device-tab-hint">
                {t('connectDevice.tabHint')}
              </p>
            )}
          </div>
        )}
      </DeviceSessionDialog>
    </div>
  );
  return { open, dialog };
}
