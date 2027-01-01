import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FindingRow } from '@breeze/shared';
import { useOrgStore } from '@/stores/orgStore';
import { claimThreatRequests, hasThreatRequest, releaseThreatRequests, s1RequestKey, threatRequestKey } from '../threatRequests';
import { sendFindingAction } from './sendFindingActions';
import { EXAMPLE_DEVICE, exampleRow } from './threatsTestKit';

interface SendInit { method?: string; body?: string; orgIdOverride?: string; beforeSend?(): void; onAnswer?(status: number): void }
interface Call { path: string; orgId: string | undefined; body: { orgId: string; action: string; threatIds: string[] } | null }

const flags = vi.hoisted(() => ({ edr: true }));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/featureFlags')>()),
  get ENABLE_EDR_INTEGRATIONS() { return flags.edr; },
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../../shared/Toast', () => ({ showToast }));

const calls: Call[] = [];
/** `fetchWithAuth` renews the session after a 401: true sends again and gets no answer, false fails before that. */
const replay = vi.hoisted(() => ({ after401: null as boolean | null }));
/** The server: what it answers for a call. A thrown error is an answer that never came. */
const server = vi.hoisted(() => ({ answer: (_call: unknown): unknown => undefined, beforeLeaving: null as Error | null }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: async (path: string, init: SendInit = {}) => {
    if (server.beforeLeaving) throw server.beforeLeaving;
    init.beforeSend?.();
    if (replay.after401 !== null) {
      init.onAnswer?.(401);
      if (replay.after401) init.beforeSend?.();
      throw new Error('no answer');
    }
    const call: Call = { path, orgId: init.orgIdOverride, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const res = (await server.answer(call)) as { status: number };
    init.onAnswer?.(res.status);
    return res;
  },
}));

const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
const fine = (call: Call) => reply(200, { data: call.body ? { unmatchedThreatIds: [] } : { id: call.path.split('/').at(-2) } });
const answer = (to: (call: Call) => unknown) => { server.answer = (call) => to(call as Call); };

const uuid = (letter: string, n: number) => `${letter}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const device = (n: number) => ({ ...EXAMPLE_DEVICE, id: uuid('d', n) });
const s1 = (n: number, over: Partial<FindingRow> = {}) => exampleRow('s1', { id: uuid('c', n), device: device(n), ...over });
const breeze = (n: number, over: Partial<FindingRow> = {}) => exampleRow('breeze', { id: uuid('b', n), device: device(n), ...over });
const keys = (rows: FindingRow[]) => rows.map((row) => row.key);
const range = <T>(count: number, make: (n: number) => T) => Array.from({ length: count }, (_, n) => make(n + 1));

beforeEach(() => {
  calls.length = 0;
  flags.edr = true;
  server.beforeLeaving = null;
  replay.after401 = null;
  showToast.mockReset();
  answer(fine);
});

describe('the requests', () => {
  it('450 rows of one organization go in three groups, one after the other', async () => {
    let open = 0;
    let most = 0;
    answer(async (call) => {
      most = Math.max(most, ++open);
      await Promise.resolve();
      open -= 1;
      return fine(call);
    });
    const rows = range(450, s1);
    const result = await sendFindingAction('quarantine', rows);
    expect(calls.map((call) => call.body!.threatIds.length)).toEqual([200, 200, 50]);
    expect(calls.flatMap((call) => call.body!.threatIds)).toEqual(rows.map((row) => row.id));
    expect(most).toBe(1);
    expect(result).toEqual({ sent: keys(rows), refused: [], notSent: [] });
  });

  it('two organizations never share a group, and each request names its own, whatever the switcher shows', async () => {
    useOrgStore.setState({ currentOrgId: 'org-in-view', allOrgs: false });
    const rows = [s1(1, { orgId: 'org-a' }), s1(2, { orgId: 'org-b' }), s1(3, { orgId: 'org-a' }), breeze(4, { orgId: 'org-b' })];
    await sendFindingAction('quarantine', rows);
    expect(calls).toEqual([
      { path: `/security/threats/${rows[3]!.id}/quarantine`, orgId: 'org-b', body: null },
      { path: '/s1/threat-action', orgId: 'org-a', body: { orgId: 'org-a', action: 'quarantine', threatIds: [rows[0]!.id, rows[2]!.id] } },
      { path: '/s1/threat-action', orgId: 'org-b', body: { orgId: 'org-b', action: 'quarantine', threatIds: [rows[1]!.id] } },
    ]);
    useOrgStore.setState({ currentOrgId: null });
  });

  it('two threats of one device share a group at the border of 200', async () => {
    const rows = [...range(200, s1), s1(201, { device: device(200) })];
    await sendFindingAction('kill', rows);
    const groups = calls.map((call) => call.body!.threatIds);
    expect(groups.map((ids) => ids.length)).toEqual([199, 2]);
    expect(groups[1]).toEqual([rows[199]!.id, rows[200]!.id]);
  });

  it('more than 200 threats of one device still go at most 200 at a time', async () => {
    const rows = range(201, (n) => s1(n, { device: device(1) }));
    const result = await sendFindingAction('kill', rows);
    expect(calls.map((call) => call.body!.threatIds.length)).toEqual([200, 1]);
    expect(result.sent).toHaveLength(201);
  });

  it.each(['quarantine', 'remove'] as const)('Breeze rows go one after the other: %s', async (action) => {
    const rows = range(3, breeze);
    const result = await sendFindingAction(action, rows);
    expect(calls.map((call) => call.path)).toEqual(rows.map((row) => `/security/threats/${row.id}/${action}`));
    expect(result.sent).toEqual(keys(rows));
  });

  it('restores a contained Breeze row', async () => {
    const row = breeze(1, { state: 'contained' });
    expect((await sendFindingAction('restore', [row])).sent).toEqual([row.key]);
    expect(calls.map((call) => call.path)).toEqual([`/security/threats/${row.id}/restore`]);
  });

  it('two products in one selection: each finding goes once, to its own product', async () => {
    const [ours, theirs] = [breeze(1, { device: device(1) }), s1(1, { device: device(1) })];
    const result = await sendFindingAction('quarantine', [ours, theirs]);
    expect(calls.map((call) => [call.path, call.body?.threatIds])).toEqual([
      [`/security/threats/${ours.id}/quarantine`, undefined],
      ['/s1/threat-action', [theirs.id]],
    ]);
    expect(result.sent).toEqual([ours.key, theirs.key]);
  });

  it('a row that is given twice is sent and counted once', async () => {
    const rows = [breeze(1), s1(2)];
    const result = await sendFindingAction('quarantine', [...rows, ...rows]);
    expect(calls).toHaveLength(2);
    expect(result).toEqual({ sent: keys(rows), refused: [], notSent: [] });
  });
});

describe('rows that take no request', () => {
  it('a Huntress row, a framework row, a blocked row and a closed row cause no request', async () => {
    const rows = [
      exampleRow('huntress'), exampleRow('edr'), s1(1, { disconnected: true }), breeze(2, { state: 'contained' }), s1(3, { state: 'closed' }),
    ];
    const result = await sendFindingAction('quarantine', rows);
    expect(calls).toEqual([]);
    expect(result).toEqual({
      sent: [], refused: [],
      notSent: [
        { key: rows[0]!.key, reason: 'Breeze cannot do this for Huntress findings' },
        { key: rows[1]!.key, reason: 'Breeze cannot do this for Bitdefender GravityZone findings' },
        { key: rows[2]!.key, reason: 'SentinelOne is disconnected' },
        { key: rows[3]!.key, reason: 'Already quarantined' },
        { key: rows[4]!.key, reason: 'This threat is closed' },
      ],
    });
  });

  it('an action that the server did not name on the row is not sent, nor one that has no route', async () => {
    const unnamed = breeze(1, { actions: [{ name: 'create_incident' }] });
    const noRoute = [exampleRow('huntress', { actions: [{ name: 'quarantine' }] }), exampleRow('edr', { actions: [{ name: 'quarantine' }] })];
    const result = await sendFindingAction('quarantine', [unnamed, ...noRoute]);
    expect(calls).toEqual([]);
    expect(result.notSent.map(({ key }) => key)).toEqual(keys([unnamed, ...noRoute]));
    expect((await sendFindingAction('create_incident', [breeze(1)])).sent).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('with the EDR switch off a SentinelOne row causes no request', async () => {
    flags.edr = false;
    const [ours, theirs] = [breeze(1), s1(2)];
    const result = await sendFindingAction('quarantine', [ours, theirs]);
    expect(calls.map((call) => call.path)).toEqual([`/security/threats/${ours.id}/quarantine`]);
    expect(result.sent).toEqual([ours.key]);
    expect(result.notSent.map(({ key }) => key)).toEqual([theirs.key]);
  });
});

describe('what the server says', () => {
  it('one refused group, two sent ones: all rows of the refused one count as refused, with its reason', async () => {
    const rows = range(450, s1);
    answer((call) => (calls.length === 2 ? reply(403, { error: 'Access to one or more device sites denied' }) : fine(call)));
    const result = await sendFindingAction('quarantine', rows);
    expect(calls).toHaveLength(3);
    expect(result.sent).toEqual(keys([...rows.slice(0, 200), ...rows.slice(400)]));
    expect(result.refused).toEqual(rows.slice(200, 400).map(({ key }) => ({ key, reason: 'Access to one or more device sites denied' })));
    expect(result.notSent).toEqual([]);
  });

  it('an id that was not matched is not sent, although the answer is a success', async () => {
    const rows = range(3, s1);
    answer(() => reply(200, { data: { unmatchedThreatIds: [rows[1]!.id] } }));
    const result = await sendFindingAction('quarantine', rows);
    expect(result.sent).toEqual(keys([rows[0]!, rows[2]!]));
    expect(result.notSent).toEqual([{ key: rows[1]!.key, reason: 'Breeze did not find this threat in the connected SentinelOne account' }]);
  });

  it.each([null, {}, { data: {} }])('a success that does not say what was matched is not counted as sent: %j', async (body) => {
    answer(() => reply(200, body));
    const row = s1(1);
    expect(await sendFindingAction('quarantine', [row])).toEqual({
      sent: [], notSent: [], refused: [{ key: row.key, reason: expect.stringContaining('may have been sent'), mayHaveHappened: true }],
    });
  });

  it.each([
    ['an empty body', () => { throw new SyntaxError('Unexpected end of JSON input'); }],
    ['a page of HTML', () => { throw new SyntaxError('Unexpected token <'); }],
    ['no data', () => ({})],
    ['no id', () => ({ data: {} })],
    ['another id', () => ({ data: { id: uuid('b', 9) } })],
  ])('a success of Breeze that does not name the finding may have been sent, and does not stop the others: %s', async (_name, body) => {
    const rows = [breeze(1), breeze(2)];
    answer((call) => (calls.length === 1 ? { ok: true, status: 200, json: async () => body() } : fine(call)));
    expect(await sendFindingAction('quarantine', rows)).toEqual({
      sent: [rows[1]!.key], notSent: [],
      refused: [{ key: rows[0]!.key, reason: 'No answer came – the request may have been sent', mayHaveHappened: true }],
    });
  });

  it('a 200 that says it failed is a refusal', async () => {
    answer(() => reply(200, { success: false, error: 'No' }));
    const rows = [breeze(1), s1(2)];
    expect((await sendFindingAction('quarantine', rows)).refused).toEqual(rows.map(({ key }) => ({ key, reason: 'No' })));
  });

  it('gives back the warnings of a sent group, each once', async () => {
    answer(() => reply(200, { data: { unmatchedThreatIds: [] }, warnings: ['No activity id', '', 7] }));
    const result = await sendFindingAction('quarantine', [s1(1, { orgId: 'a' }), s1(2, { orgId: 'b' })]);
    expect(result.warnings).toEqual(['No activity id']);
    expect(result.sent).toHaveLength(2);
  });

  it('a 403 for one row does not stop the others', async () => {
    const rows = [breeze(1), breeze(2), s1(3)];
    answer((call) => (calls.length === 1 ? reply(403, { error: 'Not yours' }) : fine(call)));
    const result = await sendFindingAction('quarantine', rows);
    expect(result).toEqual({ sent: keys(rows.slice(1)), refused: [{ key: rows[0]!.key, reason: 'Not yours' }], notSent: [] });
  });

  it('a 401 stops: nothing more is sent, and the caller is told', async () => {
    const rows = [breeze(1), breeze(2), s1(3)];
    answer((call) => (calls.length === 2 ? reply(401, {}) : fine(call)));
    const result = await sendFindingAction('quarantine', rows);
    expect(calls).toHaveLength(2);
    expect(result.sent).toEqual([rows[0]!.key]);
    expect(result.refused).toEqual([]);
    expect(result.notSent.map(({ key }) => key)).toEqual(keys(rows.slice(1)));
    expect(result.signedOut).toBe(true);
  });

  it('an answer of a broken gateway: says that it may have been sent, never that it was not', async () => {
    answer(() => reply(502, null));
    const rows = [breeze(1), s1(2)];
    const result = await sendFindingAction('quarantine', rows);
    // One try each: it never sends again by itself.
    expect(calls).toHaveLength(2);
    expect(result).toEqual({
      sent: [], notSent: [],
      refused: rows.map(({ key }) => ({ key, reason: expect.stringContaining('may have been sent'), mayHaveHappened: true })),
    });
  });

  it('no answer: that one may have been sent, and nothing after it is tried on a dead connection', async () => {
    answer((call) => { if (calls.length === 2) throw new TypeError('Failed to fetch'); return fine(call); });
    const rows = [breeze(1), breeze(2), breeze(3), s1(4)];
    const result = await sendFindingAction('quarantine', rows);
    expect(calls).toHaveLength(2);
    expect(result).toEqual({
      sent: [rows[0]!.key],
      refused: [{ key: rows[1]!.key, reason: 'No answer came – the request may have been sent', mayHaveHappened: true }],
      notSent: rows.slice(2).map(({ key }) => ({ key, reason: 'The request could not be sent. Try again in a moment.' })),
    });
  });

  it.each([
    ['the second one gets no answer: it may have been sent', true],
    ['the session cannot be renewed: it was not sent', false],
  ])('a 401 that is tried again with a new session, and %s', async (_name, again) => {
    replay.after401 = again;
    const row = breeze(1);
    const result = await sendFindingAction('quarantine', [row]);
    expect(result.refused.map(({ key }) => key)).toEqual(again ? [row.key] : []);
    expect(result.notSent.map(({ key }) => key)).toEqual(again ? [] : [row.key]);
    expect(result.signedOut).toBeUndefined();
  });

  it('a 5xx with a reason keeps it, and still may have been sent', async () => {
    answer(() => reply(502, { error: 'SentinelOne did not answer in time' }));
    const [refused] = (await sendFindingAction('quarantine', [s1(1)])).refused;
    expect(refused).toMatchObject({ mayHaveHappened: true });
    expect(refused!.reason).toContain('SentinelOne did not answer in time');
    expect(refused!.reason).toContain('may have been sent');
  });

  it('a request that never left the browser is not sent, and neither are the ones after it', async () => {
    server.beforeLeaving = new Error('Could not renew the session right now');
    const rows = [breeze(1), s1(2)];
    const result = await sendFindingAction('quarantine', rows);
    expect(result.refused).toEqual([]);
    expect(result.notSent).toEqual(rows.map(({ key }) => ({ key, reason: 'The request could not be sent. Try again in a moment.' })));
  });

  it('shows no toast of its own', async () => {
    answer((call) => (call.body ? reply(500, { error: 'x' }) : reply(403, { error: 'y' })));
    await sendFindingAction('quarantine', [breeze(1), s1(2)]);
    answer(fine);
    await sendFindingAction('quarantine', [breeze(1), s1(2)]);
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('one request at a time', () => {
  it('a second click while the first runs sends nothing', async () => {
    const rows = [breeze(1), s1(2)];
    let go = () => {};
    const wait = new Promise<void>((resolve) => { go = resolve; });
    answer(async (call) => { await wait; return fine(call); });
    const first = sendFindingAction('quarantine', rows);
    const second = await sendFindingAction('quarantine', rows);
    expect(second).toEqual({
      sent: [], refused: [],
      notSent: [
        { key: rows[0]!.key, reason: 'A request for this threat is still being sent' },
        { key: rows[1]!.key, reason: 'A request for this device is still being sent' },
      ],
    });
    go();
    expect((await first).sent).toEqual(keys(rows));
    expect(calls).toHaveLength(2);
  });

  it('two readings of one finding with two devices, sent at once: one request', async () => {
    const [inList, inDrawer] = [s1(1), s1(1, { device: device(2) })];
    const [first, second] = await Promise.all([sendFindingAction('quarantine', [inList]), sendFindingAction('quarantine', [inDrawer])]);
    expect(calls.map((call) => call.body!.threatIds)).toEqual([[inList.id]]);
    expect(first.sent).toEqual([inList.key]);
    expect(second).toEqual({ sent: [], refused: [], notSent: [{ key: inList.key, reason: 'A request for this threat is still being sent' }] });
    // Both holds of both callers have ended.
    for (const deviceId of [inList.device!.id, inDrawer.device!.id, null]) expect(hasThreatRequest(s1RequestKey({ id: inList.id, deviceId }))).toBe(false);
  });

  it('holds every row until the whole batch is done', async () => {
    const rows = range(2, breeze);
    const heldAt: boolean[] = [];
    answer((call) => { heldAt.push(rows.every((row) => hasThreatRequest(threatRequestKey(row.id)))); return fine(call); });
    await sendFindingAction('quarantine', rows);
    expect(heldAt).toEqual([true, true]);
  });

  it('a request of another list for the device holds its threats back, and is not released here', async () => {
    const row = s1(1);
    const key = s1RequestKey({ id: row.id, deviceId: row.device!.id });
    claimThreatRequests([key]);
    const result = await sendFindingAction('quarantine', [row]);
    expect(calls).toEqual([]);
    expect(result.notSent).toHaveLength(1);
    expect(hasThreatRequest(key)).toBe(true);
    releaseThreatRequests([key]);
  });

  it.each([
    ['no answer', () => { throw new TypeError('Failed to fetch'); }],
    ['a refusal', () => reply(409, { error: 'x' })],
    ['a 401', () => reply(401, {})],
  ])('the claim ends also after %s', async (_name, to) => {
    answer(to);
    const rows = [breeze(1), s1(2)];
    await sendFindingAction('quarantine', rows);
    expect(hasThreatRequest(threatRequestKey(rows[0]!.id))).toBe(false);
    expect(hasThreatRequest(s1RequestKey({ id: rows[1]!.id, deviceId: rows[1]!.device!.id }))).toBe(false);
  });
});
