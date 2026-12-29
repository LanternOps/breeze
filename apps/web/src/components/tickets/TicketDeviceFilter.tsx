// The value of the queue filter's device condition: the shared device list, one choice.
import { useState } from 'react';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { isUuid } from './ticketsPageHash';

export default function TicketDeviceFilter({ value, onChange, orgId }: {
  value: string;
  onChange(id: string, name: string): void;
  /** The organization whose devices are offered; without one, the header's choice. */
  orgId?: string;
}) {
  const [search, setSearch] = useState('');
  // A link can carry anything: the device list refuses what is no id.
  const held = isUuid(value) ? [value] : [];
  const result = useDeviceOptions({ search, orgId, includeIds: held });
  return (
    <div data-testid="tickets-filter-device">
      <DeviceOptionPicker
        result={result}
        selectedIds={held}
        onSelectedIdsChange={([id]) => {
          const device = result.options.find((d) => d.id === id);
          if (device) onChange(device.id, deviceDisplayLabel(device.displayName, device.hostname, device.id));
        }}
        search={search}
        onSearchChange={setSearch}
        selectionMode="single"
      />
    </div>
  );
}
