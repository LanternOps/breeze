// The review list behind the Devices list while a reviewed device group is chosen
// (#13824 A3b). The server's verdict says whether the group is reviewed; only
// then is the list read, so choosing an ordinary group costs no admissions request.
//
// A partner-wide group (#13824 A4b) holds devices of several organizations. Who
// may read its list is the server's answer (403 = no review list here), so
// nothing of it shows until that answer is in. It is reviewed with all
// organizations selected, where the list shows every organization's devices.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GROUP_ADMISSION_STATES,
  type FilterConditionGroup,
  type GroupAdmissionCounts,
  type GroupAdmissionDevice,
  type GroupAdmissionOrgCounts,
  type GroupAdmissionState,
} from '@breeze/shared';
import { useGroupExecutionVerdicts } from '@/lib/groupExecutionVerdicts';
import { referencedGroupId } from '../deviceGroupMenuData';
import {
  AdmissionAccessDeniedError,
  fetchAdmissionPage,
  fetchAdmissionSummary,
  fetchAllAdmissions,
  fetchReviewGroupOrgId,
  type AllAdmissions,
} from './admissionApi';

export const EMPTY_ADMISSION_COUNTS: GroupAdmissionCounts = {
  admitted: 0, proposed: 0, removalProposed: 0, dismissed: 0, pinnedUnmatched: 0,
};

const COUNT_KEY: Record<GroupAdmissionState, keyof GroupAdmissionCounts> = {
  admitted: 'admitted', proposed: 'proposed', removal_proposed: 'removalProposed',
  dismissed: 'dismissed', pinned_unmatched: 'pinnedUnmatched',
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
  /** A partner-wide group's counts per organization; empty when only part of the list was read. */
  orgCounts: GroupAdmissionOrgCounts[];
  /** The chosen group is partner-wide: it exists in every scope of the header. */
  partnerWide: boolean;
  /** The caller may review this partner-wide group, once all organizations are selected. */
  needsAllOrgs: boolean;
  /** With one organization selected, that check failed. */
  checkError: string | null;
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
  partnerWide: boolean;
  /** All organizations were selected when this was read. */
  allOrgs: boolean;
  needsAllOrgs?: boolean;
}

export function useReviewList(
  advancedFilter: FilterConditionGroup | null | undefined,
  groups: ReadonlyArray<{ id: string; name: string; orgId?: string | null }> | undefined,
  allOrgsSelected: boolean,
  /**
   * `devices`: read every device of the list (`byId`, `idsByState`). `summary`:
   * read the counts and the revision only.
   */
  read: 'devices' | 'summary' = 'devices',
): ReviewList {
  const groupId = referencedGroupId(advancedFilter ?? null);
  const group = groupId ? groups?.find(g => g.id === groupId) : undefined;
  const orgId = group?.orgId;
  const { verdictFor } = useGroupExecutionVerdicts(groupId ? [groupId] : []);
  const execution = groupId ? verdictFor(groupId)?.execution : undefined;
  const reviewed = execution?.source === 'admissions';
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    const mine = generation.current;
    if (!groupId || !reviewed) return;
    let partnerWide = orgId === null;
    const readList = async (): Promise<Pick<Loaded, 'data' | 'needsAllOrgs'> | null> => {
      if (orgId === undefined) {
        const owner = await fetchReviewGroupOrgId(groupId);
        if (mine !== generation.current) return null;
        partnerWide = owner === null;
        // Once ownership is known, an organization group shows the normal loading state.
        if (!partnerWide) {
          setLoaded(prev => prev?.groupId === groupId ? prev
            : { groupId, data: null, error: null, done: false, partnerWide, allOrgs: allOrgsSelected });
        }
      }
      try {
        // With one organization selected, only ask whether there is a list to read.
        if (partnerWide && !allOrgsSelected) {
          return { data: null, needsAllOrgs: (await fetchAdmissionPage(groupId, { limit: 1 })) !== null };
        }
        return { data: await (read === 'summary' ? fetchAdmissionSummary : fetchAllAdmissions)(groupId) };
      } catch (err) {
        if (partnerWide && err instanceof AdmissionAccessDeniedError) return { data: null };
        throw err;
      }
    };
    readList()
      .then((answer) => {
        if (answer && mine === generation.current) {
          setLoaded({ groupId, ...answer, error: null, done: true, partnerWide, allOrgs: allOrgsSelected });
        }
      })
      .catch((err: unknown) => {
        if (mine !== generation.current) return;
        setLoaded((prev) => ({
          groupId,
          data: prev?.groupId === groupId ? prev.data : null,
          error: err instanceof Error && err.message ? err.message : 'error',
          done: true,
          partnerWide,
          allOrgs: allOrgsSelected,
        }));
      });
    return () => { generation.current += 1; };
  }, [groupId, orgId, reviewed, allOrgsSelected, read, tick]);

  const reload = useCallback(() => {
    setLoaded((prev) => (prev ? { ...prev, done: false, error: null } : prev));
    setTick((n) => n + 1);
  }, []);

  const mine = loaded && loaded.groupId === groupId && (!loaded.partnerWide || loaded.allOrgs === allOrgsSelected)
    ? loaded : null;
  // Until the owner is known, and for a partner-wide group until the server has
  // answered, nothing of a review list shows.
  const pending = reviewed && !orgId && !mine;
  // A partner-wide group shows nothing of its list with one organization selected.
  const scopedOut = !!mine?.partnerWide && !allOrgsSelected;
  // A reviewed group whose list answers "no review list here" is not active.
  const active = reviewed && !pending && !scopedOut && !(mine?.done && mine.data === null && mine.error === null);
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

  const orgCounts = useMemo(() => {
    if (!mine?.partnerWide || !data || data.truncated) return [];
    if (data.orgCounts) return data.orgCounts;
    const byOrg = new Map<string, GroupAdmissionOrgCounts>();
    for (const d of data.devices) {
      let row = byOrg.get(d.orgId);
      if (!row) byOrg.set(d.orgId, row = { orgId: d.orgId, orgName: d.orgName, counts: { ...EMPTY_ADMISSION_COUNTS } });
      row.counts[COUNT_KEY[d.admission.state]] += 1;
    }
    return [...byOrg.values()].sort((a, b) => a.orgName.localeCompare(b.orgName));
  }, [data, mine?.partnerWide]);

  return {
    active,
    groupId: active ? groupId : null,
    groupChosen: groupId !== null,
    verdictKnown: execution !== undefined && !pending,
    groupName: group?.name ?? '',
    fields: execution?.fields ?? [],
    byId,
    idsByState,
    counts: data?.counts ?? EMPTY_ADMISSION_COUNTS,
    groupRevision: data?.groupRevision ?? 0,
    truncated: data?.truncated ?? false,
    orgCounts,
    partnerWide: active && (mine?.partnerWide ?? false),
    needsAllOrgs: reviewed && (mine?.needsAllOrgs ?? false),
    checkError: reviewed && scopedOut ? mine?.error ?? null : null,
    hasData: data !== null,
    loading: active && !(mine?.done ?? false),
    error: active ? mine?.error ?? null : null,
    reload,
  };
}
