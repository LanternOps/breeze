// The threats of one device, on its record: the combined list, fixed to the
// device and its organization.
import { useId, type JSX, type Ref } from 'react';
import { ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '@/hooks/useDeviceOptions';
import { deviceDisplayLabel } from '@/lib/deviceDisplayLabel';
import '@/lib/i18n';
import { FindingList } from './FindingList';

export interface DeviceThreatsProps {
  deviceId: string;
  /** The organization of the device, whatever the header stands on. */
  orgId: string;
  /** As on `FindingList`. */
  refreshToken?: number;
  onChanged?(): void;
  /** The card, which takes the focus for a control that leads to the list. */
  ref?: Ref<HTMLDivElement>;
}

export function DeviceThreats({ deviceId, orgId, refreshToken, onChanged, ref }: DeviceThreatsProps): JSX.Element {
  const { t } = useTranslation('deviceThreats');
  const org = orgId || undefined;
  const headingId = useId();

  // For the chip only: the list does not wait for the name.
  const { options } = useDeviceOptions({ orgId: org, includeIds: [deviceId], limit: 1 });
  const device = options.find(({ id }) => id === deviceId);

  return (
    <div
      ref={ref}
      role="region"
      aria-labelledby={headingId}
      tabIndex={-1}
      className="min-w-0 scroll-mt-20 rounded-lg border bg-card p-4 shadow-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:p-6"
      data-testid="device-threats"
    >
      <div className="mb-4 flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-red-500" aria-hidden="true" />
        <h3 id={headingId} className="text-sm font-semibold">{t('title')}</h3>
      </div>
      <FindingList
        deviceId={deviceId}
        orgId={org}
        presetChip={{ label: deviceDisplayLabel(device?.displayName, device?.hostname, t('thisDevice')) }}
        listId="device-threats"
        testId="device-findings"
        refreshToken={refreshToken}
        onChanged={onChanged}
      />
    </div>
  );
}
