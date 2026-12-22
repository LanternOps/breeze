// The admission filter of the Devices list (`admission=<state>` in the hash,
// and `admissionOrg=<id>` when narrowed to one organization), kept in step with
// the hash and cleared once the chosen group has no review list.
import { useCallback, useEffect, useRef } from 'react';
import type { GroupAdmissionState } from '@breeze/shared';
import { useHashState } from '@/lib/useHashState';
import { readAdmissionOrgFromHash, readAdmissionStateFromHash, writeAdmissionStateToHash } from './admissionHash';

/**
 * `reviewKnown`: the group's verdict is known (so "not reviewed" is an answer);
 * `active`: it has a review list; `groupChosen`: a group is chosen at all.
 */
export function useAdmissionFilter(
  { groupChosen, active, reviewKnown }: { groupChosen: boolean; active: boolean; reviewKnown: boolean },
): [GroupAdmissionState | null, string | null, (next: GroupAdmissionState | null, orgId?: string) => void] {
  // Adopted from the hash and kept in step with hash changes (links, back/forward);
  // `set` below writes the hash itself.
  const [state, setState] = useHashState<GroupAdmissionState | null>(null, (hash) => readAdmissionStateFromHash(hash));
  const [org, setOrg] = useHashState<string | null>(null, (hash) => readAdmissionOrgFromHash(hash));
  const hadGroup = useRef(false);

  useEffect(() => {
    if (groupChosen) hadGroup.current = true;
    // Before any group is seen the hash may simply be ahead of the filter.
    const gone = groupChosen ? reviewKnown && !active : hadGroup.current;
    if (gone && state !== null) {
      // The hash write goes through replaceUrl, which useHashState does not hear.
      setState(null);
      setOrg(null);
      writeAdmissionStateToHash(null);
    }
  }, [groupChosen, active, reviewKnown, state, setState, setOrg]);

  const set = useCallback((next: GroupAdmissionState | null, orgId?: string) => {
    const nextOrg = next ? orgId ?? null : null;
    setState(next);
    setOrg(nextOrg);
    writeAdmissionStateToHash(next, nextOrg);
  }, [setState, setOrg]);
  return [state, state ? org : null, set];
}
