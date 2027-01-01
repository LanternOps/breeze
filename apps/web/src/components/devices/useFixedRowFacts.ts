import { useState } from 'react';
import { useDeviceOptions, type UseDeviceOptionsResult } from '@/hooks/useDeviceOptions';

export interface FixedRowFacts extends Pick<UseDeviceOptionsResult, 'options' | 'retry'> {
  /** The first read of these devices is on its way: nothing is known yet. */
  loading: boolean;
  /**
   * The server answered for exactly these devices, so one without an answer is
   * none that it knows as a device in use. Stays true while they are read
   * again, and when that fails: `options` then has what the earlier read said.
   */
  settled: boolean;
  /** The last read failed. */
  failed: boolean;
}

/**
 * The status, maintenance and site of devices that a page lists from an answer
 * of its own. By id and in every organization: the page says which devices
 * these are, not the header.
 */
export function useFixedRowFacts(ids: string[], enabled: boolean): FixedRowFacts {
  const facts = useDeviceOptions({ includeIds: ids, limit: 1, allOrgs: true, enabled });
  const asked = enabled ? [...new Set(ids)].sort().join(',') : null;
  // `before`: what was known when these devices were asked for. That is no answer for them, unless it has them all.
  const [read, setRead] = useState<{ asked: string | null; before: unknown; answered: boolean }>({ asked: null, before: null, answered: false });
  if (read.asked !== asked) {
    setRead({ asked, before: facts.options, answered: false });
  } else if (asked !== null && !read.answered && ['ready', 'truncated', 'empty'].includes(facts.state)) {
    const known = new Set(facts.options.map(({ id }) => id));
    if (facts.options !== read.before || ids.every((id) => known.has(id))) setRead({ ...read, answered: true });
  }
  const settled = asked !== null && read.asked === asked && read.answered;
  return {
    options: facts.options,
    retry: facts.retry,
    loading: enabled && facts.state === 'loading' && !settled,
    settled,
    failed: enabled && facts.state === 'error',
  };
}
