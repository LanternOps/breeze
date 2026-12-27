import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { useListFilterHash, type ListFilterHashState } from '../shared/filter/useListFilterHash';
import type { FilterSupports } from '../shared/filter/types';
import type { ListHashOptions } from '../shared/list/useListHashState';
import { chosenDevice, threatFilterSupports, threatListPath } from './threatFilterQuery';

interface NamedDevice {
  deviceId: string;
  deviceName: string;
  deviceDisplayName?: string | null;
}

export interface ThreatFilter {
  /** What the bar shows and changes. */
  state: ListFilterHashState;
  supports: FilterSupports;
  /**
   * The request for the rows, without its page. Null while there is none to
   * make: the address is not read yet, the filter is held, or the names of the
   * chosen device decide whether the search is sent and are not known yet.
   */
  path: string | null;
  /** The name of the chosen device, once it is known. */
  deviceName: string | undefined;
  /** The threats that were read: they name their devices when the devices themselves cannot be read. */
  rememberDevices(rows: readonly NamedDevice[]): void;
}

/** The filter of a threat list, kept in the address, and the request it makes. */
export function useThreatFilter(link: ListHashOptions, limit: number): ThreatFilter {
  const { t } = useTranslation('security');
  const supports = useMemo(() => threatFilterSupports(t), [t]);
  const state = useListFilterHash({ ...link, supports });
  const { filter, search, held, ready } = state;

  const deviceId = held ? undefined : chosenDevice(filter);
  const lookup = useDeviceOptions({ includeIds: deviceId ? [deviceId] : undefined, limit: 1, enabled: deviceId !== undefined });
  const found = lookup.options.find((option) => option.id === deviceId);
  const [seen, setSeen] = useState<ReadonlyMap<string, NamedDevice>>(new Map());
  const threat = deviceId ? seen.get(deviceId) : undefined;
  const hostname = found?.hostname ?? threat?.deviceName;
  const displayName = found ? found.displayName : threat?.deviceDisplayName;
  // "Truncated": the answer is there, and the device is not in it.
  const looked = found !== undefined || lookup.state === 'error' || lookup.state === 'truncated';

  const waits = deviceId !== undefined && search.trim() !== '' && !looked;
  const path = ready && !held && !waits
    ? threatListPath({ filter, search, limit, deviceNames: [displayName, hostname].filter((name): name is string => !!name) })
    : null;

  return {
    state,
    supports,
    path,
    deviceName: hostname === undefined ? undefined : deviceDisplayLabel(displayName, hostname),
    rememberDevices: useCallback((rows: readonly NamedDevice[]) => {
      if (rows.length > 0) setSeen((known) => new Map([...known, ...rows.map((row) => [row.deviceId, row] as const)]));
    }, []),
  };
}
