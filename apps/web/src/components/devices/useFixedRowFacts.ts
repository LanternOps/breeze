import { useState } from 'react';
import { useDeviceOptions, type UseDeviceOptionsResult } from '@/hooks/useDeviceOptions';

export interface FixedRowFacts extends Pick<UseDeviceOptionsResult, 'options' | 'retry'> {
  /** The first read is on its way: nothing is known yet. */
  loading: boolean;
  /**
   * The server answered for exactly these devices, so one without an answer is
   * none that it knows as a device in use. Stays true while they are read again.
   */
  settled: boolean;
  /** The last read failed; `options` still has what an earlier one said. */
  failed: boolean;
}

/**
 * The status, maintenance and site of devices that a page lists from an answer
 * of its own. By id and in every organization: the page says which devices
 * these are, not the header.
 */
export function useFixedRowFacts(ids: string[], enabled: boolean): FixedRowFacts {
  const facts = useDeviceOptions({ includeIds: ids, limit: 1, allOrgs: true, enabled });
  const asked = [...new Set(ids)].sort().join(',');
  const [answered, setAnswered] = useState<string | null>(null);
  const isAnswer = enabled && ['ready', 'truncated', 'empty'].includes(facts.state);
  if (isAnswer && answered !== asked) setAnswered(asked);
  return {
    options: facts.options,
    retry: facts.retry,
    loading: enabled && facts.state === 'loading',
    settled: isAnswer || (enabled && facts.state === 'stale' && answered === asked),
    failed: enabled && facts.state === 'error',
  };
}
