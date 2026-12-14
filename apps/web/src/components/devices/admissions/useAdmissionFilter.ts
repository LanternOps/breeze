// The admission filter of the Devices list (`admission=<state>` in the hash),
// kept in step with the hash and cleared once the chosen group has no review list.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { GroupAdmissionState } from '@breeze/shared';
import { URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { readAdmissionStateFromHash, writeAdmissionStateToHash } from './admissionHash';

const readHash = (): GroupAdmissionState | null =>
  typeof window === 'undefined' ? null : readAdmissionStateFromHash(window.location.hash);

/**
 * `reviewKnown`: the group's verdict is known (so "not reviewed" is an answer);
 * `active`: it has a review list; `groupChosen`: a group is chosen at all.
 */
export function useAdmissionFilter(
  { groupChosen, active, reviewKnown }: { groupChosen: boolean; active: boolean; reviewKnown: boolean },
): [GroupAdmissionState | null, (next: GroupAdmissionState | null) => void] {
  const [state, setState] = useState<GroupAdmissionState | null>(readHash);
  const hadGroup = useRef(false);

  useEffect(() => {
    const sync = () => setState(readHash());
    window.addEventListener('hashchange', sync);
    window.addEventListener(URL_CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('hashchange', sync);
      window.removeEventListener(URL_CHANGE_EVENT, sync);
    };
  }, []);

  useEffect(() => {
    if (groupChosen) hadGroup.current = true;
    // Before any group is seen the hash may simply be ahead of the filter.
    const gone = groupChosen ? reviewKnown && !active : hadGroup.current;
    if (gone && state !== null) writeAdmissionStateToHash(null);
  }, [groupChosen, active, reviewKnown, state]);

  const set = useCallback((next: GroupAdmissionState | null) => {
    setState(next);
    writeAdmissionStateToHash(next);
  }, []);
  return [state, set];
}
