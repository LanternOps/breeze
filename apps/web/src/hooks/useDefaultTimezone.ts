import { useEffect, useState } from 'react';
import { browserTimezone, getPartnerTimezone } from '../lib/defaultTimezone';

/**
 * The zone a NEW schedule starts with (#15049): the partner's, else the
 * browser's, else UTC. It is the browser's until the partner's is read, so keep
 * the person's own choice apart from it (`chosen ?? defaultTimezone`) instead of
 * copying it into state.
 *
 * Never for a stored schedule: one without a zone runs in UTC and must show UTC.
 */
export function useDefaultTimezone(enabled = true): string {
  const [timezone, setTimezone] = useState(browserTimezone);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void getPartnerTimezone().then((partner) => {
      if (!cancelled && partner) setTimezone(partner);
    });
    return () => { cancelled = true; };
  }, [enabled]);
  return timezone;
}
