import { useEffect, useState } from 'react';
import { useDeviceOptions, type UseDeviceOptionsInput, type UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';

/** What an API that takes one system answers to several: its validator names the field first. */
const LIST_REFUSED = /^osType\b/;

/**
 * The devices of every system a script is for, in one read. An API from before
 * several systems refuses the list; then this reads every system until the page
 * goes away, and the caller leaves out the rows that do not fit.
 *
 * `osType` is what the read is narrowed to. Without one, `page.total` counts
 * devices that cannot run the script.
 */
export function useScriptDeviceOptions({ osTypes, ...input }: Omit<UseDeviceOptionsInput, 'osType'> & {
  osTypes: readonly string[];
}): UseDeviceOptionsResult & { osType: string | undefined } {
  const systems = [...new Set(osTypes)].sort().join(',');
  const several = systems.includes(',');
  const [oneOnly, setOneOnly] = useState(false);
  const osType = (several && oneOnly) || !systems ? undefined : systems;
  const list = useDeviceOptions({ ...input, osType });

  // Also in the render after the refusal, when the next read has not begun yet.
  const refused = several && list.state === 'error' && LIST_REFUSED.test(list.error?.message ?? '');
  useEffect(() => { if (refused) setOneOnly(true); }, [refused]);

  return { ...list, osType, ...(refused ? { state: list.options.length > 0 ? 'stale' as const : 'loading' as const, error: null } : {}) };
}
