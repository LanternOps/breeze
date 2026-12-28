import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListCountsRequest, GroupExecutionVerdict } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { useJwtClaims } from '../../../lib/authScope';
import { useGroupExecutionVerdicts } from '../../../lib/groupExecutionVerdicts';
import { toDeviceListQuery } from '../../../lib/deviceList/deviceListClient';
import { groupReference, referencedGroupId } from '../../devices/deviceGroupMenuData';
import { readAdmissionStateFromHash } from '../../devices/admissions/admissionHash';
import { reviewStateListQuery } from '../../devices/list/reviewStateQuery';
import { parseListHash } from '../../shared/list/useListHashState';
import { parseHashGrammar } from '../../../lib/hashParams';
import type { DraftRow, StoredAssignment } from './appliesToDraft';
import type { PickerOwner } from './TargetPicker';
import { DRY_RUN_DEBOUNCE_MS, EVALUATION_REREAD_MS, useAssignmentPreview, type RowPreview } from './useAssignmentPreview';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../../hooks/useOrgScope', () => ({ useOrgScope: vi.fn() }));
vi.mock('../../../lib/authScope', () => ({ useJwtClaims: vi.fn() }));
vi.mock('../../../lib/groupExecutionVerdicts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/groupExecutionVerdicts')>()),
  useGroupExecutionVerdicts: vi.fn(),
}));

const ORG = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';
const GROUP_B = '55555555-5555-4555-8555-555555555555';
const POLICY = '66666666-6666-4666-8666-666666666666';

const MSP: PickerOwner = { kind: 'msp' };
const ORG_OWNER: PickerOwner = { kind: 'org', orgId: ORG, orgName: 'Acme' };

let seq = 0;
const stored = (level: StoredAssignment['level'], targetId: string, over: Partial<StoredAssignment> = {}): DraftRow => {
  const id = `a${++seq}`;
  return { kind: 'existing', key: id, assignment: { id, level, targetId, priority: 0, roleFilter: null, osFilter: null, ...over } };
};

type CountsHandler = (request: DeviceListCountsRequest) => { status: number; counts?: Record<string, number> };
type ByIdHandler = (url: string) => { status: number; body?: unknown } | undefined;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body ?? {}), { status, headers: { 'Content-Type': 'application/json' } });

let countsHandler: CountsHandler;
let byIdHandler: ByIdHandler;
const countRequests = () =>
  vi.mocked(fetchWithAuth).mock.calls
    .filter(([url]) => url === '/devices/query/counts')
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as DeviceListCountsRequest);
const byIdCalls = (url: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([u]) => u === url).length;

/** Answers every count with `n`, or the value `byFilter` gives for its filter. */
const answerAll = (byFilter: (request: DeviceListCountsRequest, key: string) => number = () => 7): CountsHandler => (request) => ({
  status: 200,
  counts: Object.fromEntries(request.counts.map(({ key }) => [key, byFilter(request, key)])),
});

const verdicts = new Map<string, GroupExecutionVerdict>();
const reviewed = (groupId: string, applies: string[]): GroupExecutionVerdict => ({
  groupId,
  execution: { source: 'admissions', memberCount: 40, admitted: 30, proposed: 1, removalProposed: 2 },
  policyEffect: { skips: [], applies },
});

const setSwitcher = (orgId: string | null, name = 'Contoso') =>
  vi.mocked(useOrgScope).mockReturnValue(
    (orgId
      ? { ready: true, status: 'resolved', scope: 'org', orgId, org: { id: orgId, name }, error: null }
      : { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }) as ReturnType<typeof useOrgScope>,
  );
const setSession = (scope: 'partner' | 'organization') =>
  vi.mocked(useJwtClaims).mockReturnValue({ status: 'resolved', claims: { scope, orgId: scope === 'organization' ? ORG : null, partnerId: 'p' } });

beforeEach(() => {
  seq = 0;
  verdicts.clear();
  countsHandler = answerAll();
  byIdHandler = () => undefined;
  setSwitcher(null);
  setSession('partner');
  vi.mocked(useGroupExecutionVerdicts).mockImplementation((_ids, opts) => ({
    verdictFor: (id: string) => (opts?.enabled === false ? undefined : verdicts.get(id)),
    pending: false,
    load: async () => new Map(),
  }));
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/devices/query/counts') {
      const answer = countsHandler(JSON.parse(String(init?.body)) as DeviceListCountsRequest);
      return json(answer.status, answer.counts ? { counts: answer.counts, evaluatedAt: 'now' } : { error: 'no' });
    }
    const custom = byIdHandler(url);
    if (custom) return json(custom.status, custom.body);
    if (url.startsWith('/device-groups/')) {
      return json(200, { data: { id: url.split('/').pop(), orgId: ORG, ownerScope: 'organization', evaluation: { state: 'current' } } });
    }
    if (url.startsWith('/orgs/sites/')) return json(200, { id: url.split('/').pop(), orgId: ORG, name: 'HQ' });
    return json(404, {});
  });
});

afterEach(() => {
  vi.mocked(fetchWithAuth).mockReset();
});

const ready = (preview: RowPreview | undefined) => {
  if (preview?.state !== 'ready') throw new Error(`not ready: ${JSON.stringify(preview)}`);
  return preview;
};

describe('useAssignmentPreview', () => {
  it('sends one counts request per context with at most 8 counts', async () => {
    const rows = [stored('organization', ORG), stored('organization', ORG_B), stored('partner', '')];
    const { result } = renderHook(() => useAssignmentPreview(rows, MSP, POLICY));
    await waitFor(() => expect(Object.values(result.current).every((p) => p.state === 'ready')).toBe(true));
    const scopes = countRequests().map((r) => r.query.scope);
    expect(scopes).toHaveLength(3);
    expect(scopes).toEqual(expect.arrayContaining([{ orgIds: [ORG] }, { orgIds: [ORG_B] }, {}]));

    vi.mocked(fetchWithAuth).mockClear();
    const many = Array.from({ length: 10 }, (_, i) => stored('site', `33333333-3333-4333-8333-${String(i).padStart(12, '0')}`));
    const second = renderHook(() => useAssignmentPreview(many, ORG_OWNER, POLICY));
    await waitFor(() => expect(Object.values(second.result.current).filter((p) => p.state === 'ready')).toHaveLength(10));
    const requests = countRequests();
    expect(requests.map((r) => r.counts.length).sort()).toEqual([2, 8]);
    for (const request of requests) {
      expect(request.query).toMatchObject({ scope: { orgIds: [ORG] }, class: 'agent', page: 1, pageSize: 10 });
    }
  });

  it('a 404 batch is re-asked row by row and only the unreadable row is unavailable', async () => {
    const names = (request: DeviceListCountsRequest) => request.counts.map((c) => (c.filter ? referencedGroupId(c.filter) : null));
    countsHandler = (request) =>
      names(request).includes(GROUP_B) ? { status: 404 } : answerAll(() => 5)(request);
    const rows = [stored('device_group', GROUP), stored('device_group', GROUP_B), stored('site', SITE)];
    const { result } = renderHook(() => useAssignmentPreview(rows, ORG_OWNER, POLICY));
    await waitFor(() => expect(result.current[rows[1]!.key]?.state).toBe('unavailable'));
    await waitFor(() => expect(result.current[rows[0]!.key]?.state).toBe('ready'));
    expect(ready(result.current[rows[0]!.key]).count).toBe(5);
    expect(ready(result.current[rows[2]!.key]).count).toBe(5);
    // The batch, then one request per row.
    expect(countRequests().map((r) => r.counts.length)).toEqual([3, 1, 1, 1]);
  });

  it('a 503 answer is unavailable, never 0', async () => {
    countsHandler = () => ({ status: 503 });
    const rows = [stored('organization', ORG), stored('site', SITE)];
    const { result } = renderHook(() => useAssignmentPreview(rows, ORG_OWNER, POLICY));
    await waitFor(() => expect(result.current[rows[0]!.key]?.state).toBe('unavailable'));
    expect(result.current[rows[1]!.key]?.state).toBe('unavailable');
    // Not re-asked row by row: the answer says nothing about any one row.
    expect(countRequests()).toHaveLength(1);
  });

  it('a removed row is not counted', async () => {
    const kept = stored('organization', ORG);
    const removed: DraftRow = { ...stored('site', SITE), removed: true } as DraftRow;
    const { result } = renderHook(() => useAssignmentPreview([kept, removed], ORG_OWNER, POLICY));
    await waitFor(() => expect(result.current[kept.key]?.state).toBe('ready'));
    expect(result.current[removed.key]).toBeUndefined();
    expect(countRequests().flatMap((r) => r.counts)).toHaveLength(1);
  });

  it("changing a row's role filter recounts after the debounce; an unchanged draft is not read again", async () => {
    const row = stored('site', SITE);
    const { result, rerender } = renderHook(({ rows }) => useAssignmentPreview(rows, ORG_OWNER, POLICY), { initialProps: { rows: [row] } });
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    expect(countRequests()).toHaveLength(1);

    rerender({ rows: [{ ...row }] });
    await new Promise((resolve) => setTimeout(resolve, DRY_RUN_DEBOUNCE_MS + 50));
    expect(countRequests()).toHaveLength(1);

    const edited: DraftRow = { ...row, edits: { roleFilter: ['server'] } } as DraftRow;
    rerender({ rows: [edited] });
    expect(countRequests()).toHaveLength(1);
    expect(result.current[row.key]?.state).toBe('counting');
    await waitFor(() => expect(countRequests()).toHaveLength(2));
    expect(countRequests()[1]!.counts[0]!.filter).toEqual({
      operator: 'AND',
      conditions: [
        { field: 'siteId', operator: 'equals', value: SITE },
        { field: 'deviceRole', operator: 'in', value: ['server'] },
      ],
    });
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
  });

  it('an MSP site row is read by id once for its organization', async () => {
    byIdHandler = (url) => (url === `/orgs/sites/${SITE}` ? { status: 200, body: { id: SITE, orgId: ORG_B } } : undefined);
    const row = stored('site', SITE);
    const { result, rerender } = renderHook(({ rows }) => useAssignmentPreview(rows, MSP, POLICY), { initialProps: { rows: [row] } });
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    rerender({ rows: [{ ...row }] });
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    expect(byIdCalls(`/orgs/sites/${SITE}`)).toBe(1);
    expect(vi.mocked(fetchWithAuth).mock.calls.find(([u]) => u === `/orgs/sites/${SITE}`)?.[1]).toMatchObject({ skipOrgIdInjection: true });
    expect(countRequests()[0]!.query.scope).toEqual({ orgIds: [ORG_B] });
    expect(result.current[row.key]?.targetOrgId).toBe(ORG_B);
    expect(parseHashGrammar(ready(result.current[row.key]).href.slice('/devices'.length), []).params.orgId).toEqual([ORG_B]);
  });

  it('says whose a group is, also when its devices cannot be counted, and nothing when the group cannot be read', async () => {
    const OTHER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    byIdHandler = (url) => {
      if (url === `/device-groups/${GROUP}`) return { status: 200, body: { data: { id: GROUP, orgId: ORG_B, evaluation: { state: 'current' } } } };
      return url === `/device-groups/${OTHER}` ? { status: 404, body: {} } : undefined;
    };
    countsHandler = () => ({ status: 503 });
    const [mine, unread] = [stored('device_group', GROUP), stored('device_group', OTHER)];
    const { result } = renderHook(() => useAssignmentPreview([mine, unread], MSP, POLICY));
    await waitFor(() => expect(result.current[mine.key]?.state).toBe('unavailable'));
    expect(result.current[mine.key]?.targetOrgId).toBe(ORG_B);
    expect(result.current[unread.key]).toEqual({ state: 'unavailable' });
  });

  it('a new partner-wide group with 0 members and a pending evaluation is evaluating', async () => {
    byIdHandler = (url) =>
      url === `/device-groups/${GROUP}` ? { status: 200, body: { data: { id: GROUP, orgId: null, ownerScope: 'partner', evaluation: { state: 'pending' } } } } : undefined;
    countsHandler = answerAll(() => 0);
    const row: DraftRow = { kind: 'added', key: 'added-1', level: 'device_group', targetId: GROUP, name: 'POS', priority: 0, roleFilter: null, osFilter: null };
    const { result } = renderHook(() => useAssignmentPreview([row], MSP, POLICY));
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    expect(ready(result.current[row.key])).toMatchObject({ count: 0, evaluating: true });
    expect(countRequests()[0]!.query.scope).toEqual({});
  });

  it('a pending group is read again until it is evaluated, then counted again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pending = true;
      byIdHandler = (url) =>
        url === `/device-groups/${GROUP}`
          ? { status: 200, body: { data: { id: GROUP, orgId: null, ownerScope: 'partner', evaluation: { state: pending ? 'pending' : 'current' } } } }
          : undefined;
      let members = 0;
      countsHandler = answerAll(() => members);
      const row: DraftRow = { kind: 'added', key: 'added-2', level: 'device_group', targetId: GROUP, name: 'POS', priority: 0, roleFilter: null, osFilter: null };
      const { result } = renderHook(() => useAssignmentPreview([row], MSP, POLICY));
      await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
      expect(ready(result.current[row.key]).evaluating).toBe(true);

      await vi.advanceTimersByTimeAsync(EVALUATION_REREAD_MS);
      expect(byIdCalls(`/device-groups/${GROUP}`)).toBe(2);
      expect(countRequests()).toHaveLength(1);

      pending = false;
      members = 6;
      await vi.advanceTimersByTimeAsync(EVALUATION_REREAD_MS);
      await vi.advanceTimersByTimeAsync(DRY_RUN_DEBOUNCE_MS + 10);
      await waitFor(() => expect(ready(result.current[row.key]).count).toBe(6));
      expect(ready(result.current[row.key]).evaluating).toBe(false);
      const reads = byIdCalls(`/device-groups/${GROUP}`);
      await vi.advanceTimersByTimeAsync(EVALUATION_REREAD_MS * 3);
      expect(byIdCalls(`/device-groups/${GROUP}`)).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a reviewed group with a feature that runs on the device reads admitted and removalProposed with the admission projection', async () => {
    verdicts.set(GROUP, reviewed(GROUP, ['software_policy']));
    countsHandler = (request) =>
      request.query.include?.some((p) => p.name === 'admission')
        ? { status: 200, counts: { admitted: 30, removalProposed: 2 } }
        : answerAll(() => 42)(request);
    const row = stored('device_group', GROUP);
    const { result } = renderHook(() => useAssignmentPreview([row], ORG_OWNER, POLICY));
    await waitFor(() => expect(ready(result.current[row.key]).admitted).toBeTruthy());
    const preview = ready(result.current[row.key]);
    expect(preview.count).toBe(42);
    expect(preview.admitted).toMatchObject({ admitted: 30, removalProposed: 2, groupWide: false });
    const admission = countRequests().find((r) => r.query.include?.length)!;
    expect(admission.query.include).toEqual([{ name: 'admission', args: { groupId: GROUP } }]);
    expect(admission.counts.map((c) => c.key)).toEqual(['admitted', 'removalProposed']);

    const admittedHash = preview.admitted!.admittedHref.slice('/devices'.length);
    expect(referencedGroupId(parseListHash(admittedHash).filter)).toBe(GROUP);
    expect(readAdmissionStateFromHash(admittedHash)).toBe('admitted');
    expect(parseHashGrammar(admittedHash, []).params.orgId).toEqual([ORG]);
    expect(readAdmissionStateFromHash(preview.admitted!.removalHref.slice('/devices'.length))).toBe('removal_proposed');
  });

  it('the admitted counts equal reviewStateListQuery for the same group and state', async () => {
    verdicts.set(GROUP, reviewed(GROUP, ['peripheral_control']));
    countsHandler = answerAll(() => 1);
    const row = stored('device_group', GROUP, { osFilter: ['windows'] });
    const { result } = renderHook(() => useAssignmentPreview([row], ORG_OWNER, POLICY));
    await waitFor(() => expect(ready(result.current[row.key]).admitted).toBeTruthy());
    expect(ready(result.current[row.key]).admitted!.groupWide).toBe(true);
    const admission = countRequests().find((r) => r.query.include?.length)!;
    const listQuery = toDeviceListQuery(
      { filter: groupReference(GROUP), search: '', sort: null, page: 1, pageSize: 10, cls: 'agent' },
      { scope: 'org', orgId: ORG },
    );
    for (const [key, state] of [['admitted', 'admitted'], ['removalProposed', 'removal_proposed']] as const) {
      const count = admission.counts.find((c) => c.key === key)!;
      expect({ ...admission.query, filter: count.filter }).toEqual(reviewStateListQuery(listQuery, GROUP, state, null));
    }
  });

  it('no admitted read when the verdict is not admissions or admissionChangesPolicy is false', async () => {
    verdicts.set(GROUP, reviewed(GROUP, ['security', 'warranty']));
    verdicts.set(GROUP_B, { groupId: GROUP_B, execution: { source: 'members', memberCount: 3 }, policyEffect: { skips: [], applies: ['software_policy'] } });
    const rows = [stored('device_group', GROUP), stored('device_group', GROUP_B)];
    const { result } = renderHook(() => useAssignmentPreview(rows, ORG_OWNER, POLICY));
    await waitFor(() => expect(Object.values(result.current).every((p) => p.state === 'ready')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, DRY_RUN_DEBOUNCE_MS + 50));
    expect(countRequests().some((r) => r.query.include?.length)).toBe(false);
    for (const row of rows) expect(ready(result.current[row.key]).admitted).toBeUndefined();
  });

  it('no admitted read for a partner-wide group in an organization-scope session', async () => {
    setSession('organization');
    verdicts.set(GROUP, reviewed(GROUP, ['software_policy']));
    byIdHandler = (url) =>
      url === `/device-groups/${GROUP}` ? { status: 200, body: { data: { id: GROUP, orgId: null, ownerScope: 'partner', evaluation: null } } } : undefined;
    const row = stored('device_group', GROUP);
    const { result } = renderHook(() => useAssignmentPreview([row], MSP, POLICY));
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    await new Promise((resolve) => setTimeout(resolve, DRY_RUN_DEBOUNCE_MS + 50));
    expect(countRequests().some((r) => r.query.include?.length)).toBe(false);
    expect(ready(result.current[row.key]).admitted).toBeNull();
  });

  it('no admitted read for a partner-wide group while the switcher holds one organization', async () => {
    setSwitcher(ORG_B);
    verdicts.set(GROUP, reviewed(GROUP, ['software_policy']));
    byIdHandler = (url) =>
      url === `/device-groups/${GROUP}` ? { status: 200, body: { data: { id: GROUP, orgId: null, ownerScope: 'partner', evaluation: { state: 'current' } } } } : undefined;
    const row = stored('device_group', GROUP);
    const { result } = renderHook(() => useAssignmentPreview([row], MSP, POLICY));
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    await new Promise((resolve) => setTimeout(resolve, DRY_RUN_DEBOUNCE_MS + 50));
    expect(countRequests().some((r) => r.query.include?.length)).toBe(false);
    expect(ready(result.current[row.key]).admitted).toBeNull();
  });

  it('a partner-wide group read by a partner with all organizations reads its admitted counts', async () => {
    verdicts.set(GROUP, reviewed(GROUP, ['software_policy']));
    byIdHandler = (url) =>
      url === `/device-groups/${GROUP}` ? { status: 200, body: { data: { id: GROUP, orgId: null, ownerScope: 'partner', evaluation: { state: 'current' } } } } : undefined;
    countsHandler = (request) =>
      request.query.include?.some((p) => p.name === 'admission')
        ? { status: 200, counts: { admitted: 4, removalProposed: 1 } }
        : answerAll(() => 9)(request);
    const row = stored('device_group', GROUP);
    const { result } = renderHook(() => useAssignmentPreview([row], MSP, POLICY));
    await waitFor(() => expect(ready(result.current[row.key]).admitted).toBeTruthy());
    expect(ready(result.current[row.key]).admitted).toMatchObject({ admitted: 4, removalProposed: 1, groupWide: false });
    expect(countRequests().find((r) => r.query.include?.length)!.query.scope).toEqual({});
    const hash = ready(result.current[row.key]).admitted!.admittedHref.slice('/devices'.length);
    expect(parseHashGrammar(hash, []).params.orgId).toBeUndefined();
    expect(readAdmissionStateFromHash(hash)).toBe('admitted');
  });

  it('a target whose organization cannot be read is unavailable and not counted', async () => {
    const SITE_B = '77777777-7777-4777-8777-777777777777';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    byIdHandler = (url) => {
      if (url === `/orgs/sites/${SITE}`) return { status: 500, body: {} };
      if (url === `/orgs/sites/${SITE_B}`) return { status: 200, body: { id: SITE_B, name: 'No org' } };
      if (url === `/device-groups/${GROUP}`) return { status: 404, body: {} };
      return undefined;
    };
    const rows = [stored('site', SITE), stored('site', SITE_B), stored('device_group', GROUP), stored('organization', ORG)];
    const { result } = renderHook(() => useAssignmentPreview(rows, MSP, POLICY));
    await waitFor(() => expect(result.current[rows[3]!.key]?.state).toBe('ready'));
    for (const row of rows.slice(0, 3)) expect(result.current[row.key]?.state).toBe('unavailable');
    expect(countRequests().flatMap((r) => r.counts)).toHaveLength(1);
    // A failed read is logged; a refused one (the 404) is not.
    expect(warn.mock.calls.map((call) => String(call[1] ?? ''))).toEqual(
      expect.arrayContaining([`/orgs/sites/${SITE}`, `/orgs/sites/${SITE_B}`]),
    );
    expect(warn.mock.calls.some((call) => String(call[1] ?? '').includes(GROUP))).toBe(false);
    warn.mockRestore();
  });

  it('a count still on its way when the group finishes evaluating is not kept', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let pending = true;
      byIdHandler = (url) =>
        url === `/device-groups/${GROUP}`
          ? { status: 200, body: { data: { id: GROUP, orgId: null, ownerScope: 'partner', evaluation: { state: pending ? 'pending' : 'current' } } } }
          : undefined;
      // The first count is held until the group has been read as evaluated.
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let members = 0;
      let first = true;
      vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/devices/query/counts') {
          const request = JSON.parse(String(init?.body)) as DeviceListCountsRequest;
          const answer = Object.fromEntries(request.counts.map(({ key }) => [key, members]));
          if (first) {
            first = false;
            await held;
            return json(200, { counts: Object.fromEntries(request.counts.map(({ key }) => [key, 0])), evaluatedAt: 'now' });
          }
          return json(200, { counts: answer, evaluatedAt: 'now' });
        }
        const custom = byIdHandler(url);
        return custom ? json(custom.status, custom.body) : json(404, {});
      });
      const row: DraftRow = { kind: 'added', key: 'added-3', level: 'device_group', targetId: GROUP, name: 'POS', priority: 0, roleFilter: null, osFilter: null };
      const { result } = renderHook(() => useAssignmentPreview([row], MSP, POLICY));
      await waitFor(() => expect(countRequests()).toHaveLength(1));

      pending = false;
      members = 6;
      await vi.advanceTimersByTimeAsync(EVALUATION_REREAD_MS);
      release();
      await vi.advanceTimersByTimeAsync(DRY_RUN_DEBOUNCE_MS + 10);
      await waitFor(() => expect(ready(result.current[row.key]).count).toBe(6));
      expect(countRequests()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with no policy id it counts rows and reads no verdict', async () => {
    verdicts.set(GROUP, reviewed(GROUP, ['software_policy']));
    const row: DraftRow = { kind: 'added', key: 'added-9', level: 'device_group', targetId: GROUP, name: 'POS', priority: 0, roleFilter: null, osFilter: null };
    const { result } = renderHook(() => useAssignmentPreview([row], ORG_OWNER, null));
    await waitFor(() => expect(result.current[row.key]?.state).toBe('ready'));
    expect(vi.mocked(useGroupExecutionVerdicts).mock.calls.every(([, opts]) => opts?.enabled === false)).toBe(true);
    expect(ready(result.current[row.key]).admitted).toBeUndefined();
  });

  it('a switcher on one organization names it on partner rows', async () => {
    setSwitcher(ORG_B, 'Contoso');
    const partner = stored('partner', '');
    const org = stored('organization', ORG);
    const { result } = renderHook(() => useAssignmentPreview([partner, org], MSP, POLICY));
    await waitFor(() => expect(Object.values(result.current).every((p) => p.state === 'ready')).toBe(true));
    expect(ready(result.current[partner.key]).inOrganization).toBe('Contoso');
    expect(ready(result.current[org.key]).inOrganization).toBeNull();
    expect(countRequests().map((r) => r.query.scope)).toEqual(expect.arrayContaining([{ orgIds: [ORG_B] }, { orgIds: [ORG] }]));
    expect(parseHashGrammar(ready(result.current[partner.key]).href.slice('/devices'.length), []).params.orgId).toBeUndefined();
  });
});
