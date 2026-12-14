// The review list behind the Devices list while a reviewed device group is chosen
// (#13824 A3b). The server's verdict says whether the group is reviewed; only
// then is the list read, so choosing an ordinary group costs no admissions request.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GROUP_ADMISSION_STATES,
  type FilterConditionGroup,
  type GroupAdmissionCounts,
  type GroupAdmissionDevice,
  type GroupAdmissionState,
} from '@breeze/shared';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { referencedGroupId } from '../deviceGroupMenuData';
import { fetchAllAdmissions, fetchReviewGroupOrgId, type AllAdmissions } from './admissionApi';

export const EMPTY_ADMISSION_COUNTS: GroupAdmissionCounts = {
  admitted: 0, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0,
};

export interface ReviewList {
  /** A reviewed group is chosen: the Admission column, filter and bulk actions show. */
  active: boolean;
  groupId: string | null;
  /** A group is referenced by the list filter (the server may not have answered yet). */
  groupChosen: boolean;
  /** The server has answered whether the chosen group is reviewed. */
  verdictKnown: boolean;
  /** The review list has loaded at least once for this group (counts and sets are real). */
  hasData: boolean;
  groupName: string;
  /** The device-reported fields that make the group reviewed. */
  fields: string[];
  byId: Map<string, GroupAdmissionDevice>;
  idsByState: Record<GroupAdmissionState, Set<string>>;
  counts: GroupAdmissionCounts;
  groupRevision: number;
  truncated: boolean;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

const emptyIdsByState = () =>
  Object.fromEntries(GROUP_ADMISSION_STATES.map((s) => [s, new Set<string>()])) as Record<GroupAdmissionState, Set<string>>;

interface Loaded {
  groupId: string;
  data: AllAdmissions | null;
  error: string | null;
  done: boolean;
}

export function useReviewList(
  advancedFilter: FilterConditionGroup | null | undefined,
  groups: ReadonlyArray<{ id: string; name: string; orgId?: string | null }> | undefined,
): ReviewList {
  const groupId = referencedGroupId(advancedFilter ?? null);
  const group = groupId ? groups?.find(g => g.id === groupId) : undefined;
  const orgId = group?.orgId;
  // The API allows partner operators to review partner groups. This list
  // supports only organization groups, regardless of the viewer's role.
  const { verdictFor } = useGroupExecutionVerdicts(groupId && orgId !== null ? [groupId] : []);
  const execution = groupId ? verdictFor(groupId)?.execution : undefined;
  const reviewed = orgId !== null && execution?.source === 'admissions';
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    const mine = generation.current;
    if (!groupId || !reviewed) return;
    const read = async () => {
      if (orgId === undefined) {
        const owner = await fetchReviewGroupOrgId(groupId);
        if (owner === null || mine !== generation.current) return null;
        // Once ownership is known, show the normal review loading state.
        setLoaded(prev => prev?.groupId === groupId ? prev : { groupId, data: null, error: null, done: false });
      }
      return fetchAllAdmissions(groupId);
    };
    read()
      .then((data) => { if (mine === generation.current) setLoaded({ groupId, data, error: null, done: true }); })
      .catch((err: unknown) => {
        if (mine !== generation.current) return;
        setLoaded((prev) => ({
          groupId,
          data: prev?.groupId === groupId ? prev.data : null,
          error: err instanceof Error && err.message ? err.message : 'error',
          done: true,
        }));
      });
    return () => { generation.current += 1; };
  }, [groupId, orgId, reviewed, tick]);

  const reload = useCallback(() => {
    setLoaded((prev) => (prev ? { ...prev, done: false, error: null } : prev));
    setTick((n) => n + 1);
  }, []);

  const mine = loaded && loaded.groupId === groupId ? loaded : null;
  // A reviewed group whose list answers "no review list here" is not active.
  const pendingOwner = reviewed && orgId === undefined && !mine;
  const active = reviewed && !pendingOwner && !(mine?.done && mine.data === null && mine.error === null);
  const data = active ? mine?.data ?? null : null;

  const { byId, idsByState } = useMemo(() => {
    const map = new Map<string, GroupAdmissionDevice>();
    const ids = emptyIdsByState();
    for (const d of data?.devices ?? []) {
      map.set(d.id, d);
      ids[d.admission.state].add(d.id);
    }
    return { byId: map, idsByState: ids };
  }, [data]);

  return {
    active,
    groupId: active ? groupId : null,
    groupChosen: groupId !== null,
    verdictKnown: orgId === null || (execution !== undefined && !pendingOwner),
    groupName: group?.name ?? '',
    fields: execution?.fields ?? [],
    byId,
    idsByState,
    counts: data?.counts ?? EMPTY_ADMISSION_COUNTS,
    groupRevision: data?.groupRevision ?? 0,
    truncated: data?.truncated ?? false,
    hasData: data !== null,
    loading: active && !(mine?.done ?? false),
    error: active ? mine?.error ?? null : null,
    reload,
  };
}
