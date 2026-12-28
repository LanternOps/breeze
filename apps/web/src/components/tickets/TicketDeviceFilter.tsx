// The value of the queue filter's device condition: the shared device list, one choice.
import { useState } from 'react';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';

export default function TicketDeviceFilter({ value, onChange }: { value: string; onChange(id: string, name: string): void }) {
  const [search, setSearch] = useState('');
  const result = useDeviceOptions({ search, includeIds: value ? [value] : [] });
  return (
    <div data-testid="tickets-filter-device">
      <DeviceOptionPicker
        result={result}
        selectedIds={value ? [value] : []}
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
