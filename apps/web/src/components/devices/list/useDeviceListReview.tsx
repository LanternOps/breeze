/**
 * The review list of a reviewed device group inside the shared device list
 * (#14079; the group's own contract: #13824): active while the list's filter is
 * one reviewed group the viewer may review.
 *
 * - Each row's state comes with the row (the `admission` projection), so the
 *   list stays one page of one server query; the counts come from the review
 *   list's own endpoint, which also says who may read it.
 * - A state chip replaces the group condition by `admission.state`, not adds to
 *   it: a device proposed for removal has left the group's members. The group
 *   stays the list's filter in the toolbar and the URL; the state is the
 *   `admission` hash key every review link uses.
 * - Admit and Dismiss on "all matching" are resolved by the server; the
 *   confirmation lists the exact devices and those are the ones decided
 *   (`DeviceListView`). Remove, Keep and Undo dismissal take ticked rows only.
 * - Every decision carries the group revision its rows were read at. Rows read
 *   under different revisions, or a set resolved under another one than the
 *   rows on screen, are never decided: the list is read again.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  GROUP_ADMISSION_ACTION_STATES,
  type DeviceListAdmissionProjection,
  type DeviceListQuery,
  type FilterConditionGroup,
  type GroupAdmissionAction,
} from '@breeze/shared';
import type { DeviceListContext } from '../../../lib/deviceList/deviceListClient';
import type { DeviceRow } from '../../../lib/deviceList/types';
import { usePermissions } from '../../../lib/permissions';
import { showToast } from '../../shared/Toast';
import type { ActionTargets, ListColumn, MatchingResolution, RowFacts } from '../../shared/list/types';
import { ADMISSION_ACTION_ORDER } from '../admissions/AdmissionBulkActions';
import { AdmissionCellContent } from '../admissions/AdmissionCell';
import { AdmissionReviewBar, AllOrgsReviewNote, ReviewCheckError } from '../admissions/AdmissionReviewBar';
import { AdmissionConfirmDialog, isConfirmedAdmission, useAdmissionDecision, type ConfirmedAction } from '../admissions/admissionDecision';
import { useAdmissionFilter } from '../admissions/useAdmissionFilter';
import { useReviewList } from '../admissions/useReviewList';
import { groupReference, referencedGroupId } from '../deviceGroupMenuData';
import { keepHashAcrossOrgSwitch } from '../../../lib/orgSwitch';
import { fetchReviewGroupOrgId } from '../admissions/admissionApi';
import { reviewHashAcrossOrgSwitch } from '../admissions/admissionHash';
import { deviceRowFacts, type DeviceAction } from './deviceActions';
import { reviewStateListQuery } from './reviewStateQuery';

/** The list's own filter state, as its URL names it. */
export interface ListGroupState {
  filter: FilterConditionGroup | null;
  groupIds: readonly string[];
}

/** The one group this filter state lists, as a reference filter; null for any other filter. */
export function listedGroup({ filter, groupIds }: ListGroupState): FilterConditionGroup | null {
  if (filter && filter.conditions.length > 0) return groupIds.length === 0 && referencedGroupId(filter) ? filter : null;
  return groupIds.length === 1 ? groupReference(groupIds[0]!) : null;
}

/** A group decision on "all matching", held to the group it was resolved for. */
export interface MatchingDecision {
  /** The confirmation's title and effect, where the decision changes what the group's jobs run on. */
  title?: string;
  message?: string;
  decide(): Promise<void>;
}

export interface DeviceListReviewState {
  active: boolean;
  /** Clears the selection when the rows on screen start or stop being a review list's. */
  selectionKey: string;
  /** Returns to page one when the review state shown changes. */
  narrowKey: string;
  /** The list's query with the review list's projection and state filter. */
  applyTo(query: DeviceListQuery, state: ListGroupState): DeviceListQuery;
  /** Notes the query a page of rows answers, and the revision they were read at. */
  onRows(query: DeviceListQuery, rows: readonly DeviceRow[]): void;
  factsOf(row: DeviceRow): RowFacts;
  columns: ListColumn<DeviceRow>[];
  actions: DeviceAction[];
  /**
   * The decision a resolved "all matching" selection stands for; null when the
   * action is no group decision. Says so and reads the list again (`'outdated'`)
   * when the set was resolved for another group, or under another revision, than
   * the rows on screen. `query` is the one that was resolved.
   */
  matchingDecision(actionId: string, query: DeviceListQuery, resolution: MatchingResolution): MatchingDecision | 'outdated' | null;
  /** The counts, the state filter and the notes; drawn above the list. */
  bar: ReactNode;
  dialog: ReactNode;
}

const ACTION_ID_PREFIX = 'group-';
const AGENT_ROW_PREFIX = 'agent:';

/** The group whose review states a query reads; null when it reads none. */
const reviewedGroupOf = (query: DeviceListQuery): string | null =>
  (query.include?.find((p) => p.name === 'admission')?.args as { groupId: string } | undefined)?.groupId ?? null;

const admissionValue = (row: DeviceRow): DeviceListAdmissionProjection | null =>
  (row.projections?.admission as DeviceListAdmissionProjection | undefined) ?? null;

export function useDeviceListReview({ enabled, shown, groups, context, onChanged }: {
  enabled: boolean;
  shown: ListGroupState;
  groups: ReadonlyArray<{ id: string; name: string; orgId?: string | null }> | undefined;
  context: DeviceListContext;
  /** A decision landed, or the rows on screen are out of date: read the list again. */
  onChanged(): void;
}): DeviceListReviewState {
  const { t } = useTranslation('devices');
  const { can } = usePermissions();
  const reference = enabled ? listedGroup(shown) : null;
  const review = useReviewList(reference, groups, context.scope === 'all', 'summary');
  // A partner-wide group exists in every scope of the header, so a switch of the
  // organization stays on it, reviewed or not (#16142). The Devices page lists
  // organization groups only, so the owner of a group it does not name is read.
  const chosenId = referencedGroupId(reference);
  const listedOwner = chosenId === null ? undefined : groups?.find((group) => group.id === chosenId)?.orgId;
  const [readOwner, setReadOwner] = useState<{ groupId: string; orgId: string | null } | null>(null);
  const ownerToRead = review.verdictKnown && !review.active && !review.needsAllOrgs && listedOwner === undefined ? chosenId : null;
  useEffect(() => {
    if (ownerToRead === null) return;
    let current = true;
    fetchReviewGroupOrgId(ownerToRead)
      .then((owner) => { if (current) setReadOwner({ groupId: ownerToRead, orgId: owner }); })
      // Not known to be partner-wide: a switch drops the group, as for an organization's group.
      .catch(() => undefined);
    return () => { current = false; };
  }, [ownerToRead]);
  const owner = listedOwner !== undefined ? listedOwner : readOwner?.groupId === chosenId ? readOwner?.orgId : undefined;
  const inEveryScope = review.partnerWide || review.needsAllOrgs || (chosenId !== null && owner === null);
  useEffect(() => (inEveryScope
    ? keepHashAcrossOrgSwitch(() => reviewHashAcrossOrgSwitch(window.location.hash))
    : undefined), [inEveryScope]);
  const [state, orgId, setState] = useAdmissionFilter({
    groupChosen: review.groupChosen,
    active: review.active,
    // Kept for the switch to all organizations, where the list is reviewed.
    reviewKnown: review.verdictKnown && !review.needsAllOrgs && !review.checkError,
  });
  // An organization the list has no counts for narrows nothing: no chip would show it.
  const shownOrg = review.orgCounts.some((org) => org.orgId === orgId) ? orgId : null;
  const { active, groupId, groupName } = review;

  const reload = () => {
    review.reload();
    onChanged();
  };
  const { busy, blockedReason, decide } = useAdmissionDecision({ groupId: groupId ?? '', onDecided: reload, onRevisionChanged: reload });
  const [confirming, setConfirming] = useState<{ groupId: string; action: ConfirmedAction; ids: string[]; revision: number } | null>(null);
  // Asked about one group: the question goes when the list moves to another.
  useEffect(() => setConfirming(null), [groupId]);
  const outdated = () => {
    showToast({ type: 'warning', message: t('errors:GROUP_REVISION_CHANGED') });
    reload();
  };

  // The group whose review states the rows on screen carry. Rows read before the
  // group was known to be reviewed carry none, so the column and the decisions
  // wait for the rows that do.
  const [rowsGroupId, setRowsGroupId] = useState<string | null>(null);
  const rowsRevision = useRef<number | null>(null);
  const onRows = (query: DeviceListQuery, rows: readonly DeviceRow[]) => {
    setRowsGroupId(reviewedGroupOf(query));
    rowsRevision.current = rows.map(admissionValue).find((v) => v?.groupRevision != null)?.groupRevision ?? null;
  };
  const rowsReviewed = active && rowsGroupId === groupId;

  const factsOf = (row: DeviceRow): RowFacts => {
    const facts = deviceRowFacts(row);
    if (!active) return facts;
    const value = admissionValue(row);
    return { ...facts, admission: { state: value?.state ?? null, groupRevision: value?.groupRevision ?? null } };
  };

  /** A decision on ticked rows (or one row): only those in a state it applies to, all read under one revision. */
  const decideRows = async (action: GroupAdmissionAction, targets: ActionTargets<DeviceListQuery>) => {
    if (targets.mode !== 'ids' || !groupId) return;
    const ids: string[] = [];
    const revisions = new Set<number | null>();
    targets.ids.forEach((rowId, i) => {
      const admission = targets.facts[i]?.admission;
      if (!admission?.state || !GROUP_ADMISSION_ACTION_STATES[action].includes(admission.state)) return;
      ids.push(rowId.slice(AGENT_ROW_PREFIX.length));
      revisions.add(admission.groupRevision);
    });
    if (ids.length === 0) {
      showToast({ type: 'warning', message: t('admissions.bulk.notInState') });
      return;
    }
    const [revision] = revisions;
    if (revisions.size !== 1 || revision == null) {
      outdated();
      return;
    }
    if (isConfirmedAdmission(action)) setConfirming({ groupId, action, ids, revision });
    else await decide(action, ids, revision);
  };
  const decideRowsRef = useRef(decideRows);
  decideRowsRef.current = decideRows;

  const mayDecide = rowsReviewed && can('devices', 'write') && can('devices', 'execute');
  const actions = useMemo<DeviceAction[]>(() => {
    if (!mayDecide) return [];
    const notInState = { reason: t('admissions.bulk.notInState') };
    return ADMISSION_ACTION_ORDER.map((action): DeviceAction => {
      const takes = (value: RowFacts['admission']) => value?.state != null && GROUP_ADMISSION_ACTION_STATES[action].includes(value.state);
      const takesRow = (row: DeviceRow) => takes(admissionValue(row) ?? undefined);
      return {
        id: `${ACTION_ID_PREFIX}${action}`,
        label: t(/* i18n-dynamic */ `admissions.bulk.${action}`),
        permission: 'devices:execute',
        surfaces: ['row', 'bulk'],
        // Admit and Dismiss take their limits from the shared registry (`DeviceListView`).
        matching: false,
        visibleFor: takesRow,
        appliesTo: (row) => (takesRow(row) ? true : notInState),
        appliesToFacts: (facts) => (takes(facts.admission) ? true : notInState),
        ...(blockedReason ? { blockedReason } : {}),
        confirm: action === 'remove' ? 'destructive' : 'none',
        run: (targets) => decideRowsRef.current(action, targets),
      };
    });
  }, [mayDecide, blockedReason, t]);

  const columns = useMemo<ListColumn<DeviceRow>[]>(() => (rowsReviewed ? [{
    id: 'admission',
    label: t('admissions.review.column'),
    // Part of reviewing the group, not a display choice.
    locked: true,
    card: 'field',
    cell: (row) => {
      const value = admissionValue(row);
      return (
        <div data-testid={`admission-cell-${row.id}`}>
          <AdmissionCellContent
            deviceId={row.id}
            admission={value?.state ? { state: value.state, decidedBy: value.decidedBy, decidedAt: value.decidedAt } : null}
            enrolledAt={row.enrolledAt}
          />
        </div>
      );
    },
  }] : []), [rowsReviewed, t]);

  const applyTo = (query: DeviceListQuery, listState: ListGroupState): DeviceListQuery => {
    // A filter still settling names another group: its rows are not this review list's.
    const listed = active ? listedGroup(listState) : null;
    if (!listed || referencedGroupId(listed) !== groupId || !groupId) return query;
    return reviewStateListQuery(query, groupId, state, shownOrg);
  };

  const matchingDecision = (actionId: string, query: DeviceListQuery, resolution: MatchingResolution): MatchingDecision | 'outdated' | null => {
    const action = ADMISSION_ACTION_ORDER.find((a) => `${ACTION_ID_PREFIX}${a}` === actionId);
    if (!action) return null;
    const revision = resolution.groupRevision;
    if (!mayDecide || revision === undefined) {
      // The viewer can no longer review this group (or decide on it): the list says so when read again.
      showToast({ type: 'warning', message: t('deviceListV2.matchingNotAvailable') });
      reload();
      return 'outdated';
    }
    if (reviewedGroupOf(query) !== groupId || rowsRevision.current !== revision) {
      outdated();
      return 'outdated';
    }
    const count = resolution.eligibleCount;
    return {
      ...(action === 'admit' ? {
        title: t('admissions.bulk.confirmAdmitTitle', { count, group: groupName }),
        message: t('admissions.bulk.confirmAdmitMessage', { count }),
      } : {}),
      decide: () => decide(action, resolution.eligibleIds, revision),
    };
  };

  const bar = active || review.needsAllOrgs || review.checkError ? (
    <div className="mb-3 rounded-lg border bg-card [&>*]:border-b-0">
      {active && <AdmissionReviewBar review={review} filter={state} orgFilter={shownOrg} onFilter={setState} />}
      {review.needsAllOrgs && <AllOrgsReviewNote />}
      {review.checkError && <ReviewCheckError message={review.checkError} onRetry={review.reload} />}
    </div>
  ) : null;

  // Also for the render before the effect has closed it.
  const asked = confirming?.groupId === groupId ? confirming : null;
  const dialog = (
    <AdmissionConfirmDialog
      action={asked?.action ?? null}
      count={asked?.ids.length ?? 0}
      groupName={groupName}
      busy={busy}
      onClose={() => setConfirming(null)}
      onConfirm={() => {
        if (!asked) return;
        void decide(asked.action, asked.ids, asked.revision).then(() => setConfirming(null));
      }}
    />
  );

  return {
    active,
    selectionKey: rowsReviewed ? groupId ?? '' : '',
    narrowKey: enabled && state ? `${state}:${orgId ?? ''}` : '',
    applyTo,
    onRows,
    factsOf,
    columns,
    actions,
    matchingDecision,
    bar,
    dialog,
  };
}
