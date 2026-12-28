import { useEffect, useMemo, useReducer, useRef } from 'react';
import { DEVICE_LIST_PAGE_SIZES, type DeviceListCountRequest, type DeviceListCountsRequest, type DeviceListQuery } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { useJwtClaims } from '../../../lib/authScope';
import { useGroupExecutionVerdicts } from '../../../lib/groupExecutionVerdicts';
import { HttpError } from '../../../lib/httpError';
import { loadDeviceListCounts, toDeviceListQuery } from '../../../lib/deviceList/deviceListClient';
import { admissionChangesPolicy } from '../../filters/GroupExecutionNotice';
import { groupReference } from '../../devices/deviceGroupMenuData';
import { ADMISSION_HASH_KEY, reviewListHref } from '../../devices/admissions/admissionHash';
import { devicesListHref } from '../../devices/list/devicesHref';
import { reviewStateListQuery } from '../../devices/list/reviewStateQuery';
import { effectiveRow, rowIsLive, type DraftRow } from './appliesToDraft';
import { assignmentRowSet, rowSetHref, type AssignmentRowSet, type RowSetContext } from './assignmentRowSet';
import type { PickerOwner } from './TargetPicker';

// How many devices each applies-to row reaches, as the Devices list counts them
// (#8957, spec 5.2). Every count is `POST /devices/query/counts` over the
// list's own query for the row's set (`assignmentRowSet`), and the row links to
// that list, so the number and the list it opens are one compiled query. The
// counts route applies the caller's scope, so a count is "devices you can see".
//
// - One request per context (an organization, or the switcher's), up to 8
//   counts each. The route answers 404 for the whole request when one named
//   group is unreadable, and 403 for a site outside a site-restricted caller's
//   sites, so a refused request is asked again one row per request: only the
//   refused row reads "Count unavailable". Any other failure is unavailable,
//   never 0.
// - Counts are kept per set for the life of the panel: a draft that did not
//   change is not read again, and a changed row is read after the dry run's
//   debounce.
// - A reviewed group whose policy admission changes (the notice's own test)
//   adds the admitted and proposed-for-removal counts of its review list, read
//   with the review list's own query (`reviewStateListQuery`).

/** What a row reaches, and the target's organization: null for a group of all organizations, absent while it is not known. */
export type RowPreview = PreviewState & { targetOrgId?: string | null };

type PreviewState =
  | { state: 'counting' }
  | { state: 'unavailable' }
  | {
      state: 'ready';
      count: number;
      href: string;
      /** The switcher's organization when the row counts in it (a partner row, a partner-wide group); else null. */
      inOrganization: string | null;
      /** A group still being evaluated for the first time, with no member yet. */
      evaluating: boolean;
      /**
       * A reviewed group whose admission changes what the policy does. null: the
       * caller cannot read the group's review list here (or it is not read yet),
       * so the line has no number. Absent: no admitted line.
       */
      admitted?: AdmittedPreview | null;
    };

export interface AdmittedPreview {
  admitted: number;
  removalProposed: number;
  admittedHref: string;
  removalHref: string;
  /** The row also narrows by role or OS: the numbers are the whole group's. */
  groupWide: boolean;
}

type TargetInfo = { orgId: string | null; evaluationPending: boolean };
type CountValue = number | 'unavailable';
type AdmittedValue = { admitted: number; removalProposed: number } | 'unavailable';

/**
 * How long the applies-to panel waits after the last change before it reads:
 * its dry run and these counts. Defined here, not in the panel, which imports
 * this hook.
 */
export const DRY_RUN_DEBOUNCE_MS = 400;
const PAGE_SIZE = DEVICE_LIST_PAGE_SIZES[0];
/** How often a group still being evaluated is read again, and for how long (as `GroupEvaluationStatus` polls). */
export const EVALUATION_REREAD_MS = 5_000;
const EVALUATION_REREAD_LIMIT_MS = 120_000;
const contextKey = (context: RowSetContext) => (context.scope === 'org' ? `org:${context.orgId}` : 'all');
const setKey = (set: AssignmentRowSet) => `${contextKey(set.context)}|${JSON.stringify(set.filter)}`;
const targetKey = (level: string, targetId: string) => `${level}:${targetId}`;

/** The Devices list's query for a context, as the list sends it with no filter of its own. */
function listQuery(context: RowSetContext, filter: AssignmentRowSet['filter'] = null): DeviceListQuery {
  return toDeviceListQuery(
    { filter, search: '', sort: null, page: 1, pageSize: PAGE_SIZE, cls: 'agent' },
    context.scope === 'org' ? { scope: 'org', orgId: context.orgId } : { scope: 'all' },
  );
}

/** The admitted and removal-proposed counts of a group's review list, as the list itself queries them. */
export function admittedCountsRequest(context: RowSetContext, groupId: string): DeviceListCountsRequest {
  const base = listQuery(context, groupReference(groupId));
  const { filter: admitted, ...query } = reviewStateListQuery(base, groupId, 'admitted', null);
  const { filter: removalProposed } = reviewStateListQuery(base, groupId, 'removal_proposed', null);
  return { query, counts: [{ key: 'admitted', filter: admitted }, { key: 'removalProposed', filter: removalProposed }] };
}

/** The review list on one state, in the row's organization when it has one. */
function reviewHref(set: AssignmentRowSet, groupId: string, state: 'admitted' | 'removal_proposed'): string {
  if (!set.pinOrgId) return reviewListHref(groupId, state);
  return devicesListHref({ orgId: set.pinOrgId, filter: groupReference(groupId), extra: { [ADMISSION_HASH_KEY]: state } });
}

const refused = (err: unknown) => err instanceof HttpError && (err.status === 403 || err.status === 404);

function orgIdOf(body: unknown): { found: boolean; orgId: string | null; evaluationPending: boolean } {
  const outer = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const inner = outer.data && typeof outer.data === 'object' ? (outer.data as Record<string, unknown>) : outer;
  const orgId = typeof inner.orgId === 'string' ? inner.orgId : null;
  const evaluation = inner.evaluation && typeof inner.evaluation === 'object' ? (inner.evaluation as Record<string, unknown>) : null;
  return { found: 'orgId' in inner, orgId, evaluationPending: evaluation?.state === 'pending' };
}

export function useAssignmentPreview(rows: readonly DraftRow[], owner: PickerOwner, policyId: string | null): Record<string, RowPreview> {
  const orgScope = useOrgScope();
  const claims = useJwtClaims();
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // Bumped when cached counts are dropped, so the count effect reads them again.
  const [epoch, bumpEpoch] = useReducer((n: number) => n + 1, 0);
  const targets = useRef(new Map<string, TargetInfo | 'failed'>());
  const targetsAsked = useRef(new Set<string>());
  const counts = useRef(new Map<string, CountValue>());
  const admitted = useRef(new Map<string, AdmittedValue>());
  const inFlight = useRef(new Set<string>());
  /** Bumped when cached counts are dropped; an answer read under an older one is not kept. */
  const generation = useRef(0);
  const mounted = useRef(true);
  // Aborts what is still on its way when the panel closes.
  const abort = useRef(new AbortController());
  useEffect(() => {
    mounted.current = true;
    if (abort.current.signal.aborted) abort.current = new AbortController();
    return () => {
      mounted.current = false;
      abort.current.abort();
    };
  }, []);

  const switcher = useMemo<RowSetContext>(
    () => (orgScope.scope === 'org' ? { scope: 'org', orgId: orgScope.orgId } : { scope: 'all' }),
    [orgScope.scope, orgScope.orgId],
  );
  const switcherName = orgScope.scope === 'org' ? (orgScope.org?.name ?? null) : null;
  // An organization user cannot read a partner-wide group's review list (it answers 403).
  const orgSession = claims.status !== 'resolved' || claims.claims.scope === 'organization';

  const live = rows.filter(rowIsLive).map((row) => ({ key: row.key, values: effectiveRow(row) })).filter((r) => r.values.level !== 'device');
  const groupIds = [...new Set(live.filter((r) => r.values.level === 'device_group').map((r) => r.values.targetId))];
  const verdicts = useGroupExecutionVerdicts(groupIds, { enabled: !!policyId, policyId });

  // The targets whose organization (or evaluation) the rows need: every group,
  // and on an MSP policy every site. Each is read once per panel.
  const needsRead = (level: string) => level === 'device_group' || (level === 'site' && owner.kind === 'msp');
  const readsKey = live.filter((r) => needsRead(r.values.level)).map((r) => targetKey(r.values.level, r.values.targetId)).join(',');
  const rereads = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => rereads.current.forEach(clearTimeout), []);
  const readTarget = (key: string, since: number) => {
    const [level, id] = key.split(':') as [string, string];
    const url = level === 'site' ? `/orgs/sites/${id}` : `/device-groups/${id}`;
    void (async () => {
      let info: TargetInfo | 'failed' = 'failed';
      try {
        // The id is explicit; the switcher's organization must not narrow the read.
        const response = await fetchWithAuth(url, { skipOrgIdInjection: true });
        if (response.ok) {
          const read = orgIdOf(await response.json().catch(() => null));
          if (read.found) info = { orgId: read.orgId, evaluationPending: read.evaluationPending };
          else console.warn('[applies-to preview] the target read named no organization:', url);
        } else if (response.status !== 403 && response.status !== 404) {
          // A refusal is expected for a target the caller may not read; anything else is not.
          console.warn('[applies-to preview] the target read failed:', url, response.status);
        }
      } catch (err) {
        console.warn('[applies-to preview] could not read the target:', err);
      }
      if (!mounted.current) return;
      const before = targets.current.get(key);
      targets.current.set(key, info);
      if (typeof info === 'object' && info.evaluationPending) {
        // A group not evaluated yet has no members: read it again until it is,
        // for as long as the Device Groups page waits on a refresh.
        if (Date.now() - since < EVALUATION_REREAD_LIMIT_MS) {
          const timer = setTimeout(() => {
            rereads.current.delete(timer);
            readTarget(key, since);
          }, EVALUATION_REREAD_MS);
          rereads.current.add(timer);
        }
      } else if (typeof before === 'object' && before.evaluationPending) {
        // Evaluated: the counts read before it are out of date.
        for (const cached of [...counts.current.keys()]) if (cached.includes(id)) counts.current.delete(cached);
        for (const cached of [...admitted.current.keys()]) if (cached.includes(id)) admitted.current.delete(cached);
        // A count still on its way was read before: it is not kept when it lands.
        generation.current += 1;
        bumpEpoch();
      }
      rerender();
    })();
  };
  useEffect(() => {
    const missing = readsKey ? readsKey.split(',').filter((key) => !targetsAsked.current.has(key)) : [];
    for (const key of missing) {
      targetsAsked.current.add(key);
      readTarget(key, Date.now());
    }
    // readTarget only reads refs and setters.
  }, [readsKey]);

  /** The target's organization: undefined while it is read, 'failed' when it could not be. */
  const targetOrg = (level: string, targetId: string): string | null | undefined | 'failed' => {
    if (owner.kind === 'org') return owner.orgId;
    if (level === 'organization') return targetId;
    if (level === 'partner') return null;
    const info = targets.current.get(targetKey(level, targetId));
    return info === 'failed' ? 'failed' : info?.orgId;
  };

  type Planned = { key: string; set: AssignmentRowSet | 'unavailable' | 'waiting'; groupWide: boolean };
  const planned: Planned[] = live.map(({ key, values }) => {
    const org = targetOrg(values.level, values.targetId);
    if (org === 'failed') return { key, set: 'unavailable', groupWide: false };
    if (org === undefined) return { key, set: 'waiting', groupWide: false };
    const set = assignmentRowSet(values, org, switcher);
    return { key, set: set ?? 'unavailable', groupWide: !!(values.roleFilter?.length || values.osFilter?.length) };
  });

  /** Whether a group row reads its admitted counts; null when it may not, undefined when it has no admitted line. */
  const admittedPlan = (set: AssignmentRowSet): 'read' | null | undefined => {
    if (!set.groupId || !policyId) return undefined;
    const verdict = verdicts.verdictFor(set.groupId);
    if (!verdict || !admissionChangesPolicy(verdict)) return undefined;
    // A partner-wide group: its review list is read by the partner, with all organizations selected.
    if (!set.pinOrgId && (orgSession || set.context.scope === 'org')) return null;
    return 'read';
  };

  const sets = planned.flatMap((p) => (typeof p.set === 'object' ? [p.set] : []));
  const toCount = [...new Map(sets.map((set) => [setKey(set), set])).values()];
  const toAdmit = [...new Map(sets.filter((set) => admittedPlan(set) === 'read').map((set) => [`${contextKey(set.context)}|${set.groupId}`, set])).values()];
  const wantedKey = [...toCount.map(setKey), ...toAdmit.map((set) => `admit|${contextKey(set.context)}|${set.groupId}`)].sort().join('\n');

  useEffect(() => {
    const countSets = toCount.filter((set) => !counts.current.has(setKey(set)) && !inFlight.current.has(setKey(set)));
    const admitSets = toAdmit.filter((set) => {
      const key = `${contextKey(set.context)}|${set.groupId}`;
      return !admitted.current.has(key) && !inFlight.current.has(`admit|${key}`);
    });
    if (countSets.length === 0 && admitSets.length === 0) return;
    const timer = setTimeout(() => {
      const controller = abort.current;
      const readAt = generation.current;
      const current = () => generation.current === readAt;
      countSets.forEach((set) => inFlight.current.add(setKey(set)));
      admitSets.forEach((set) => inFlight.current.add(`admit|${contextKey(set.context)}|${set.groupId}`));
      const done = () => {
        if (mounted.current) rerender();
      };

      const ask = async (context: RowSetContext, batch: AssignmentRowSet[]): Promise<void> => {
        const request: DeviceListCountsRequest = {
          query: listQuery(context),
          counts: batch.map((set, i): DeviceListCountRequest => (set.filter ? { key: `c${i}`, filter: set.filter } : { key: `c${i}` })),
        };
        try {
          const answer = await loadDeviceListCounts(request, controller.signal);
          if (current()) batch.forEach((set, i) => counts.current.set(setKey(set), answer[`c${i}`]!));
        } catch (err) {
          if (controller.signal.aborted) return;
          if (refused(err) && batch.length > 1) {
            // One refused row refuses the request: ask each row on its own.
            await Promise.all(batch.map((set) => ask(context, [set])));
            return;
          }
          if (!refused(err)) console.warn('[applies-to preview] the count failed:', err);
          if (current()) batch.forEach((set) => counts.current.set(setKey(set), 'unavailable'));
        }
      };

      const byContext = new Map<string, AssignmentRowSet[]>();
      for (const set of countSets) byContext.set(contextKey(set.context), [...(byContext.get(contextKey(set.context)) ?? []), set]);
      const work: Promise<void>[] = [];
      for (const batch of byContext.values()) {
        for (let i = 0; i < batch.length; i += 8) work.push(ask(batch[0]!.context, batch.slice(i, i + 8)));
      }
      for (const set of admitSets) {
        const key = `${contextKey(set.context)}|${set.groupId}`;
        work.push(
          loadDeviceListCounts(admittedCountsRequest(set.context, set.groupId!), controller.signal).then(
            (answer) => {
              if (current()) admitted.current.set(key, { admitted: answer.admitted!, removalProposed: answer.removalProposed! });
            },
            (err) => {
              if (controller.signal.aborted) return;
              if (!refused(err)) console.warn('[applies-to preview] the admitted count failed:', err);
              if (current()) admitted.current.set(key, 'unavailable');
            },
          ),
        );
      }
      void Promise.all(work).finally(() => {
        countSets.forEach((set) => inFlight.current.delete(setKey(set)));
        admitSets.forEach((set) => inFlight.current.delete(`admit|${contextKey(set.context)}|${set.groupId}`));
        // Answers dropped as out of date are read again.
        if (!current() && mounted.current) bumpEpoch();
        done();
      });
    }, DRY_RUN_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
    // wantedKey stands for toCount and toAdmit: the effect runs when the sets to read change.
  }, [wantedKey, epoch]);

  const previews: Record<string, RowPreview> = {};
  for (const { key, set, groupWide } of planned) {
    if (set === 'unavailable') {
      previews[key] = { state: 'unavailable' };
      continue;
    }
    const count = set === 'waiting' ? undefined : counts.current.get(setKey(set));
    if (set === 'waiting' || count === undefined) {
      previews[key] = { state: 'counting' };
      continue;
    }
    if (count === 'unavailable') {
      previews[key] = { state: 'unavailable' };
      continue;
    }
    const group = set.groupId ? targets.current.get(targetKey('device_group', set.groupId)) : undefined;
    const preview: Extract<PreviewState, { state: 'ready' }> = {
      state: 'ready',
      count,
      href: rowSetHref(set),
      inOrganization: !set.pinOrgId && set.context.scope === 'org' ? switcherName : null,
      evaluating: count === 0 && typeof group === 'object' && group.evaluationPending,
    };
    const plan = admittedPlan(set);
    if (plan === null) preview.admitted = null;
    if (plan === 'read') {
      const value = admitted.current.get(`${contextKey(set.context)}|${set.groupId}`);
      preview.admitted =
        value && value !== 'unavailable'
          ? {
              ...value,
              admittedHref: reviewHref(set, set.groupId!, 'admitted'),
              removalHref: reviewHref(set, set.groupId!, 'removal_proposed'),
              groupWide,
            }
          : null;
    }
    previews[key] = preview;
  }
  for (const { key, values } of live) {
    const org = targetOrg(values.level, values.targetId);
    if (org !== undefined && org !== 'failed') previews[key]!.targetOrgId = org;
  }
  return previews;
}
