// The threats of one device, on its record: the combined list, fixed to the
// device and its organization.
import { useEffect, useRef, type JSX } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '@/hooks/useDeviceOptions';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import '@/lib/i18n';
import { useThreatRequests } from '../threatRequests';
import { FindingList } from './FindingList';

export interface DeviceThreatsProps {
  deviceId: string;
  /** The organization of the device, whatever the header stands on. */
  orgId: string;
  /** Counts how often the person asked for the newest threats. */
  refreshes?: number;
  /** The requests of an action of the list are answered. */
  onActionSent?(): void;
}

export function DeviceThreats({ deviceId, orgId, refreshes = 0, onActionSent }: DeviceThreatsProps): JSX.Element {
  const { t } = useTranslation('deviceThreats');
  const org = orgId || undefined;

  // For the chip only: the list does not wait for the name.
  const { options } = useDeviceOptions({ orgId: org, includeIds: [deviceId], limit: 1 });
  const device = options.find(({ id }) => id === deviceId);

  // No other part of the record sends threat actions.
  const sending = useThreatRequests().size > 0;
  const wasSending = useRef(sending);
  const sent = useRef(onActionSent);
  sent.current = onActionSent;
  useEffect(() => {
    if (wasSending.current && !sending) sent.current?.();
    wasSending.current = sending;
  }, [sending]);

  return (
    <div className="min-w-0 rounded-lg border bg-card p-4 shadow-xs sm:p-6" data-testid="device-threats">
      <div className="mb-4 flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-red-500" aria-hidden="true" />
        <h3 className="text-sm font-semibold">{t('title')}</h3>
      </div>
      <FindingList
        // Opened again: its filter, order and page are in the address.
        key={refreshes}
        deviceId={deviceId}
        orgId={org}
        presetChip={{ label: deviceDisplayLabel(device?.displayName, device?.hostname, t('thisDevice')) }}
        listId="device-threats"
        testId="device-findings"
      />
    </div>
  );
}
