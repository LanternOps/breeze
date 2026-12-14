// The admission filter of the Devices list (`admission=<state>` in the hash),
// kept in step with the hash and cleared once the chosen group has no review list.
import { useCallback, useEffect, useRef } from 'react';
import type { GroupAdmissionState } from '@breeze/shared';
import { useHashState } from '@/lib/useHashState';
import { readAdmissionStateFromHash, writeAdmissionStateToHash } from './admissionHash';

/**
 * `reviewKnown`: the group's verdict is known (so "not reviewed" is an answer);
 * `active`: it has a review list; `groupChosen`: a group is chosen at all.
 */
export function useAdmissionFilter(
  { groupChosen, active, reviewKnown }: { groupChosen: boolean; active: boolean; reviewKnown: boolean },
): [GroupAdmissionState | null, (next: GroupAdmissionState | null) => void] {
  // Adopted from the hash and kept in step with hash changes (links, back/forward);
  // `set` below writes the hash itself.
  const [state, setState] = useHashState<GroupAdmissionState | null>(null, (hash) => readAdmissionStateFromHash(hash));
  const hadGroup = useRef(false);

  useEffect(() => {
    if (groupChosen) hadGroup.current = true;
    // Before any group is seen the hash may simply be ahead of the filter.
    const gone = groupChosen ? reviewKnown && !active : hadGroup.current;
    if (gone && state !== null) {
      // The hash write goes through replaceUrl, which useHashState does not hear.
      setState(null);
      writeAdmissionStateToHash(null);
    }
  }, [groupChosen, active, reviewKnown, state, setState]);

  const set = useCallback((next: GroupAdmissionState | null) => {
    setState(next);
    writeAdmissionStateToHash(next);
  }, []);
  return [state, set];
}
