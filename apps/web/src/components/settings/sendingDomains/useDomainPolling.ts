import { useEffect } from 'react';
import type { SendingDomainDto } from '@breeze/shared';
import { pollIntervalMs } from './domainView';

/** The pauses after the first, the second and every later read in a row that failed. */
const PAUSES_AFTER_FAILURE_MS = [15_000, 30_000, 60_000] as const;

export interface DomainPollingArgs {
  /** The last list that was read; a new array for every read. Null before the first one. */
  domains: SendingDomainDto[] | null;
  /** How many reads in a row have failed since then. */
  failures: number;
  read: () => unknown;
}

/**
 * Reads the domains again until they have settled (`pollIntervalMs`), and after
 * a failed read until one succeeds. Each answer changes `domains` or
 * `failures`, which sets the next timer, so there is never more than one.
 * Nothing runs while the browser tab is hidden or after the page is closed.
 */
export function useDomainPolling({ domains, failures, read }: DomainPollingArgs): void {
  useEffect(() => {
    if (!domains) return;
    const pause = failures > 0
      ? PAUSES_AFTER_FAILURE_MS[Math.min(failures, PAUSES_AFTER_FAILURE_MS.length) - 1]!
      : pollIntervalMs(domains);
    if (pause === null) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (document.visibilityState !== 'hidden') void read();
      }, pause);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') arm();
    };

    arm();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      if (timer !== null) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [domains, failures, read]);
}
