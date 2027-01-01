import { configureStore } from '@reduxjs/toolkit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// A push opens an approval: the request is read first and shown afterwards, and
// whatever was on screen stays there until then. Driven through a real store
// with answers released by hand, so the order of the answers is the test.

const api = vi.hoisted(() => ({
  fetchApproval: vi.fn(),
  fetchPendingApprovals: vi.fn(),
  approveRequest: vi.fn(),
  denyRequest: vi.fn(),
  reportSuspicious: vi.fn(),
}));
const cache = vi.hoisted(() => ({
  readCachedApprovals: vi.fn(async () => []),
  writeCachedApprovals: vi.fn(async () => undefined),
  clearCachedApproval: vi.fn(async () => undefined),
}));
vi.mock('../services/approvals', () => api);
vi.mock('../services/approverDevice', () => ({ gatherApprovalProof: vi.fn(async () => null) }));
vi.mock('../services/approvalCache', () => cache);

import type { ApprovalRequest } from '../services/approvals';
import { selectFocusedApproval } from '../navigation/approvalTakeover';
import reducer, {
  approve,
  confirmEnded,
  confirmStarted,
  deny,
  dismissNotice,
  dismissOpening,
  fetchOne,
  focusNext,
  openApproval,
  pruneExpired,
  refreshPending,
  setFocus,
  showWaiting,
  swapSettled,
} from './approvalsSlice';
import { whileConfirming } from '../screens/approvals/whileConfirming';

function row(id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id,
    requestingClientLabel: 'Example client',
    requestingMachineLabel: null,
    actionLabel: `Action ${id}`,
    actionToolName: 'restart_agent',
    actionArguments: {},
    riskTier: 'medium',
    riskSummary: '',
    customerTenant: null,
    orgName: `Org ${id}`,
    status: 'pending',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    decidedAt: null,
    decisionReason: null,
    isRecursive: false,
    createdAt: new Date().toISOString(),
    ...over,
  };
}
/** What `GET /approvals/:id` answers: the row, without the organization's name. */
function single(id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return row(id, { orgName: null, ...over });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

async function storeShowing(...rows: ApprovalRequest[]) {
  const store = configureStore({ reducer: { approvals: reducer } });
  api.fetchPendingApprovals.mockResolvedValueOnce(rows);
  await store.dispatch(refreshPending());
  return {
    store,
    state: () => store.getState().approvals,
    shown: () => selectFocusedApproval(store.getState().approvals)?.id ?? null,
  };
}

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  api.fetchPendingApprovals.mockImplementation(() => new Promise(() => undefined));
  cache.writeCachedApprovals.mockClear();
});

describe('opening an approval from a push', () => {
  it('keeps the open one until the new one has been read, then shows the new one', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    const read = deferred<ApprovalRequest>();
    api.fetchApproval.mockReturnValueOnce(read.promise);
    void store.dispatch(openApproval('a'));
    await settle();
    expect(shown()).toBe('b');
    expect(state().opening).toMatchObject({ id: 'a', phase: 'loading' });
    read.resolve(single('a'));
    await settle();
    expect(shown()).toBe('a');
    expect(state().opening).toBeNull();
    expect(state().pending.map((a) => a.id).sort()).toEqual(['a', 'b']);
  });

  it('keeps the open one when the new one cannot be read, and trying again opens it', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    api.fetchApproval.mockRejectedValueOnce(new Error('Network request failed'));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBe('b');
    expect(state().opening).toMatchObject({ id: 'a', phase: 'failed' });
    api.fetchApproval.mockResolvedValueOnce(single('a'));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBe('a');
    expect(state().opening).toBeNull();
  });

  it('does not lose the open one for a caller that moves the focus before reading', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    api.fetchApproval.mockRejectedValueOnce(new Error('Network request failed'));
    store.dispatch(setFocus('a'));
    expect(shown()).toBe('b');
    await store.dispatch(fetchOne('a'));
    expect(shown()).toBe('b');
    expect(state().opening?.phase).toBe('failed');
  });

  it('says what was settled and how, and for which request it says so', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    api.fetchApproval.mockResolvedValueOnce(single('a', { status: 'denied' }));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBe('b');
    expect(state().notice).toMatchObject({ outcome: 'denied', shownFor: 'b', approval: { id: 'a' } });
    expect(state().opening).toBeNull();
    store.dispatch(dismissNotice());
    expect(state().notice).toBeNull();
  });

  it('says so too when nothing else is waiting', async () => {
    const { store, state, shown } = await storeShowing();
    api.fetchApproval.mockResolvedValueOnce(single('a', { status: 'expired' }));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBeNull();
    expect(state().notice).toMatchObject({ outcome: 'expired', shownFor: null });
  });

  it('drops the message once another request comes on screen', async () => {
    const { store, state } = await storeShowing(row('b'), row('c'));
    api.fetchApproval.mockResolvedValueOnce(single('a', { status: 'approved' }));
    await store.dispatch(openApproval('a'));
    expect(state().notice).not.toBeNull();
    store.dispatch(focusNext());
    expect(state().notice).toBeNull();
  });

  it('an approval the server no longer has: the open one stays and the error says so', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    api.fetchApproval.mockRejectedValueOnce(new Error('NOT_FOUND'));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBe('b');
    expect(state().opening).toMatchObject({ id: 'a', phase: 'gone' });
    store.dispatch(dismissOpening());
    expect(state().opening).toBeNull();
  });
});

describe('a 404: settled, but the server does not say how', () => {
  it('a request that was in the queue is named, and the open one stays', async () => {
    const { store, state, shown } = await storeShowing(row('b'), row('a'));
    api.fetchApproval.mockRejectedValueOnce(new Error('NOT_FOUND'));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBe('b');
    expect(state().pending.map((x) => x.id)).toEqual(['b']);
    expect(state().notice).toMatchObject({ outcome: 'gone', shownFor: 'b', approval: { id: 'a' } });
    expect(state().opening).toBeNull();
  });

  it('the one on screen itself: the next one comes with a message', async () => {
    const { store, state, shown } = await storeShowing(row('b'), row('c'));
    api.fetchApproval.mockRejectedValueOnce(new Error('NOT_FOUND'));
    await store.dispatch(openApproval('b'));
    expect(shown()).toBe('c');
    expect(state().notice).toMatchObject({ outcome: 'gone', shownFor: 'c', approval: { id: 'b' } });
  });
});

describe('the organization comes from the list', () => {
  it.each(['list first', 'single first'])('%s', async (order) => {
    const { store, state } = await storeShowing(row('b'));
    const one = deferred<ApprovalRequest>();
    const list = deferred<ApprovalRequest[]>();
    api.fetchApproval.mockReturnValueOnce(one.promise);
    api.fetchPendingApprovals.mockReturnValueOnce(list.promise);
    void store.dispatch(openApproval('a'));
    await settle();
    const answers = [() => list.resolve([row('a'), row('b')]), () => one.resolve(single('a'))];
    if (order === 'single first') answers.reverse();
    for (const answer of answers) {
      answer();
      await settle();
    }
    expect(selectFocusedApproval(state())).toMatchObject({ id: 'a', orgName: 'Org a' });
  });

  it('opens the request without a name when the list cannot be read', async () => {
    const { store, state } = await storeShowing();
    api.fetchApproval.mockResolvedValueOnce(single('a'));
    api.fetchPendingApprovals.mockRejectedValueOnce(new Error('Network request failed'));
    await store.dispatch(openApproval('a'));
    await settle();
    expect(selectFocusedApproval(state())?.id).toBe('a');
    expect(selectFocusedApproval(state())?.orgName ?? null).toBeNull();
  });
});

describe('answers that arrive late', () => {
  it('of two pushes the later one is shown, whatever order they answer in', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    const a = deferred<ApprovalRequest>();
    const c = deferred<ApprovalRequest>();
    api.fetchApproval.mockReturnValueOnce(a.promise).mockReturnValueOnce(c.promise);
    void store.dispatch(openApproval('a'));
    void store.dispatch(openApproval('c'));
    c.resolve(single('c'));
    await settle();
    a.resolve(single('a'));
    await settle();
    expect(shown()).toBe('c');
    expect(state().pending.map((x) => x.id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('a failed first read does not undo a second tap that succeeded', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    const first = deferred<ApprovalRequest>();
    api.fetchApproval.mockReturnValueOnce(first.promise).mockResolvedValueOnce(single('a'));
    void store.dispatch(openApproval('a'));
    await store.dispatch(openApproval('a'));
    first.reject(new Error('Network request failed'));
    await settle();
    expect(shown()).toBe('a');
    expect(state().opening).toBeNull();
    expect(state().error).toBeNull();
  });

  it('a list asked for before the push does not take the new request away again', async () => {
    const { store, shown } = await storeShowing(row('b'));
    const old = deferred<ApprovalRequest[]>();
    api.fetchPendingApprovals.mockReturnValueOnce(old.promise);
    void store.dispatch(refreshPending());
    api.fetchApproval.mockResolvedValueOnce(single('a'));
    await store.dispatch(openApproval('a'));
    old.resolve([row('b')]);
    await settle();
    expect(shown()).toBe('a');
  });

  it('an older list does not replace a newer one', async () => {
    const { store, state } = await storeShowing(row('b'));
    const old = deferred<ApprovalRequest[]>();
    api.fetchPendingApprovals.mockReturnValueOnce(old.promise).mockResolvedValueOnce([row('c')]);
    void store.dispatch(refreshPending());
    await store.dispatch(refreshPending());
    old.resolve([row('b')]);
    await settle();
    expect(state().pending.map((a) => a.id)).toEqual(['c']);
  });

  it('a list asked for before the decision does not bring the decided request back', async () => {
    const { store, state } = await storeShowing(row('b'));
    const old = deferred<ApprovalRequest[]>();
    api.fetchPendingApprovals.mockReturnValueOnce(old.promise);
    void store.dispatch(refreshPending());
    api.approveRequest.mockResolvedValueOnce(row('b', { status: 'approved' }));
    await store.dispatch(approve('b'));
    cache.writeCachedApprovals.mockClear();
    old.resolve([row('b')]);
    await settle();
    expect(state().pending).toEqual([]);
    expect(cache.writeCachedApprovals).toHaveBeenCalledWith([]);
  });
});

describe('a request on screen while its decision is on the way', () => {
  it('is not replaced by a new one, which comes up once the server has answered', async () => {
    const { store, shown } = await storeShowing(row('b'), row('c'));
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    void store.dispatch(approve('b'));
    api.fetchApproval.mockResolvedValueOnce(single('a'));
    await store.dispatch(openApproval('a'));
    expect(shown()).toBe('b');
    answer.resolve(row('b', { status: 'approved' }));
    await settle();
    expect(shown()).toBe('a');
  });

  it('a failed decision leaves the person on the request they decided', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    void store.dispatch(approve('b'));
    api.fetchApproval.mockResolvedValueOnce(single('a'));
    await store.dispatch(openApproval('a'));
    answer.reject(new Error('Network request failed'));
    await settle();
    expect(shown()).toBe('b');
    expect(state().opening).toMatchObject({ id: 'a', how: 'offered' });
  });

  it('is neither dropped by a list nor by the clock before the answer', async () => {
    const { store, state, shown } = await storeShowing(row('b'), row('c'));
    api.approveRequest.mockReturnValueOnce(new Promise(() => undefined));
    void store.dispatch(approve('b'));
    api.fetchPendingApprovals.mockResolvedValueOnce([row('c')]);
    await store.dispatch(refreshPending());
    store.dispatch(pruneExpired(Date.now() + 86_400_000));
    expect(shown()).toBe('b');
    expect(state().notice).toBeNull();
  });
});

describe('a message stays with the page it is about', () => {
  it('settled on a cold start: the message survives the list that brings another request', async () => {
    const store = configureStore({ reducer: { approvals: reducer } });
    const list = deferred<ApprovalRequest[]>();
    api.fetchPendingApprovals.mockReturnValueOnce(list.promise);
    api.fetchApproval.mockResolvedValueOnce(single('a', { status: 'denied' }));
    await store.dispatch(openApproval('a'));
    list.resolve([row('b')]);
    await settle();
    const s = store.getState().approvals;
    expect(selectFocusedApproval(s)?.id).toBe('b');
    expect(s.notice).toMatchObject({ outcome: 'denied', shownFor: 'b', approval: { id: 'a' } });
  });

  it('"no longer available" goes with the page it was shown on', async () => {
    const { store, state } = await storeShowing(row('b'));
    api.fetchApproval.mockRejectedValueOnce(new Error('NOT_FOUND'));
    await store.dispatch(openApproval('a'));
    api.approveRequest.mockResolvedValueOnce(row('b', { status: 'approved' }));
    await store.dispatch(approve('b'));
    expect(state().opening).toBeNull();
  });

  it('"another request is waiting" is over once the person went to it', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    void store.dispatch(approve('b'));
    api.fetchApproval.mockResolvedValueOnce(single('a'));
    await store.dispatch(openApproval('a'));
    answer.reject(new Error('Network request failed'));
    await settle();
    store.dispatch(focusNext());
    expect(shown()).toBe('a');
    expect(state().opening).toBeNull();
  });

  it.each([
    ['ALREADY_DECIDED', 'decided'],
    ['EXPIRED', 'expired'],
    ['TARGET_REMOVED', 'removed'],
  ])('a decision that came too late (%s) is told of its own request, not of the next one', async (code, outcome) => {
    const { store, state, shown } = await storeShowing(row('b'), row('c'));
    api.approveRequest.mockRejectedValueOnce(new Error(code));
    await store.dispatch(approve('b'));
    expect(shown()).toBe('c');
    expect(state().notice).toMatchObject({ outcome, shownFor: 'c', approval: { id: 'b' } });
  });

  it('does not go on loading a request that was decided meanwhile', async () => {
    const { store, state } = await storeShowing(row('b'), row('c'));
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    store.dispatch(setFocus('c'));
    void store.dispatch(approve('b'));
    api.fetchApproval.mockRejectedValueOnce(new Error('NOT_FOUND'));
    await store.dispatch(openApproval('b'));
    answer.resolve(row('b', { status: 'approved' }));
    await settle();
    expect(state().opening).toBeNull();
  });
});

describe('an answer to a read this session did not send', () => {
  it('does not replace the list of this one', async () => {
    const reset = { type: 'test/reset' };
    const store = configureStore({
      reducer: {
        approvals: (s: ReturnType<typeof reducer> | undefined, a: { type: string }) =>
          reducer(a.type === reset.type ? undefined : s, a),
      },
    });
    const before = deferred<ApprovalRequest[]>();
    const own = deferred<ApprovalRequest[]>();
    api.fetchPendingApprovals.mockReturnValueOnce(before.promise).mockReturnValueOnce(own.promise);
    void store.dispatch(refreshPending());
    store.dispatch(reset);
    void store.dispatch(refreshPending());
    before.resolve([]);
    await settle();
    own.resolve([row('b')]);
    await settle();
    expect(selectFocusedApproval(store.getState().approvals)?.id).toBe('b');
  });
});

describe('the green flash', () => {
  it('is asked for by the answer of the server, and only by one that approved', async () => {
    const { store, state } = await storeShowing(row('b'));
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    const sent = store.dispatch(approve('b'));
    await settle();
    expect(state().approvedCount).toBe(0);
    answer.resolve(row('b', { status: 'approved' }));
    await sent;
    expect(state().approvedCount).toBe(1);
    for (const answered of ['refused', 'failed']) {
      api.fetchPendingApprovals.mockResolvedValueOnce([row(answered)]);
      await store.dispatch(refreshPending());
      if (answered === 'refused') api.approveRequest.mockResolvedValueOnce(row('refused', { status: 'denied' }));
      else api.approveRequest.mockRejectedValueOnce(new Error('Network request failed'));
      await store.dispatch(approve(answered));
    }
    expect(state().approvedCount).toBe(1);
  });

  it('does not play over another request', async () => {
    const { store, state, shown } = await storeShowing(row('b'), row('c'));
    api.approveRequest.mockResolvedValueOnce(row('b', { status: 'approved' }));
    await store.dispatch(approve('b'));
    expect(shown()).toBe('c');
    expect(state().approvedCount).toBe(0);
  });
});

describe('a request that leaves the screen by itself', () => {
  it('decided elsewhere: the next one comes with a message', async () => {
    const { store, state, shown } = await storeShowing(row('b'), row('c'));
    api.fetchPendingApprovals.mockResolvedValueOnce([row('c')]);
    await store.dispatch(refreshPending());
    expect(shown()).toBe('c');
    expect(state().notice).toMatchObject({ outcome: 'gone', shownFor: 'c', approval: { id: 'b' } });
  });

  it('decided elsewhere with nothing behind it: the page just closes', async () => {
    const { store, state, shown } = await storeShowing(row('b'));
    api.fetchPendingApprovals.mockResolvedValueOnce([]);
    await store.dispatch(refreshPending());
    expect(shown()).toBeNull();
    expect(state().notice).toBeNull();
  });

  it('expired: a message, also when nothing is behind it', async () => {
    const { store, state } = await storeShowing(row('b'));
    store.dispatch(pruneExpired(Date.now() + 86_400_000));
    expect(state().notice).toMatchObject({ outcome: 'expired', shownFor: null, approval: { id: 'b' } });
  });
});

describe('round 2: no other request under the thumb of a person who is deciding', () => {
  it('after a failed decision, a request that is still loading is only offered', async () => {
    const { store, state, shown } = await storeShowing(row('a'));
    const read = deferred<ApprovalRequest>();
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    api.fetchApproval.mockReturnValueOnce(read.promise);
    void store.dispatch(approve('a'));
    void store.dispatch(openApproval('b'));
    answer.reject(new Error('Network request failed'));
    await settle();
    read.resolve(single('b'));
    await settle();
    expect(shown()).toBe('a');
    expect(state().opening).toMatchObject({ id: 'b', how: 'offered' });
    store.dispatch(showWaiting('b'));
    expect(shown()).toBe('b');
    expect(state().opening).toBeNull();
  });

  it('waits while the prompt for face or finger is open, and is offered when it was cancelled', async () => {
    const { store, state, shown } = await storeShowing(row('a'));
    store.dispatch(confirmStarted('a'));
    api.fetchApproval.mockResolvedValueOnce(single('b'));
    await store.dispatch(openApproval('b'));
    expect(shown()).toBe('a');
    store.dispatch(confirmEnded('a'));
    expect(shown()).toBe('a');
    expect(state().opening).toMatchObject({ id: 'b', how: 'offered' });
  });

  it('a prompt that led to a decision goes on waiting for the answer', async () => {
    const { store, state, shown } = await storeShowing(row('a'));
    const answer = deferred<ApprovalRequest>();
    api.approveRequest.mockReturnValueOnce(answer.promise);
    await whileConfirming(store.dispatch, 'a', async () => {
      api.fetchApproval.mockResolvedValueOnce(single('b'));
      await store.dispatch(openApproval('b'));
      void store.dispatch(approve('a'));
    });
    expect(state().confirming).toBeNull();
    expect(shown()).toBe('a');
    answer.resolve(row('a', { status: 'approved' }));
    await settle();
    expect(shown()).toBe('b');
  });

  it('the mark ends also when the prompt throws', async () => {
    const { store, state } = await storeShowing(row('a'));
    const marks: (string | null)[] = [];
    await expect(
      whileConfirming(store.dispatch, 'a', async () => {
        marks.push(state().confirming);
        throw new Error('prompt');
      }),
    ).rejects.toThrow('prompt');
    expect(marks).toEqual(['a']);
    expect(state().confirming).toBeNull();
  });

  it.each(['list', 'clock', 'single read', '404'])('the %s does not take the request away behind the prompt', async (by) => {
    const { store, shown } = await storeShowing(row('a'), row('b'));
    store.dispatch(confirmStarted('a'));
    if (by === 'list') {
      api.fetchPendingApprovals.mockResolvedValueOnce([row('b')]);
      await store.dispatch(refreshPending());
    } else if (by === 'clock') {
      store.dispatch(pruneExpired(Date.now() + 86_400_000));
    } else {
      if (by === '404') api.fetchApproval.mockRejectedValueOnce(new Error('NOT_FOUND'));
      else api.fetchApproval.mockResolvedValueOnce(single('a', { status: 'denied' }));
      await store.dispatch(fetchOne('a'));
    }
    expect(shown()).toBe('a');
  });

  it.each(['confirming', 'decision on its way'])('the conversation does not go around it: %s', async (why) => {
    const { store, state, shown } = await storeShowing(row('a'), row('b'));
    if (why === 'confirming') store.dispatch(confirmStarted('a'));
    else {
      api.approveRequest.mockReturnValueOnce(new Promise(() => undefined));
      void store.dispatch(approve('a'));
    }
    store.dispatch(setFocus('b'));
    expect(shown()).toBe('a');
    expect(state().opening).toMatchObject({ id: 'b' });
  });
});

describe('round 2: the pause after a swap nobody asked for', () => {
  it('starts when the next request takes the place of a decided one, and ends with its own timer', async () => {
    const { store, state, shown } = await storeShowing(row('a'), row('b'), row('c'));
    expect(state().swap).toBeNull();
    api.approveRequest.mockResolvedValueOnce(row('a', { status: 'approved' }));
    await store.dispatch(approve('a'));
    expect(shown()).toBe('b');
    const first = state().swap!;
    expect(first).toEqual(expect.any(Number));
    api.denyRequest.mockResolvedValueOnce(row('b', { status: 'denied' }));
    await store.dispatch(deny({ id: 'b' }));
    const second = state().swap!;
    expect(second).not.toBe(first);
    store.dispatch(swapSettled(first));
    expect(state().swap).toBe(second);
    store.dispatch(swapSettled(second));
    expect(state().swap).toBeNull();
  });

  it('there is none for Next, "Show it" and a tap on a notification', async () => {
    const { store, state, shown } = await storeShowing(row('a'), row('b'));
    store.dispatch(focusNext());
    expect(shown()).toBe('b');
    expect(state().swap).toBeNull();
    store.dispatch(showWaiting('a'));
    expect(shown()).toBe('a');
    expect(state().swap).toBeNull();
    api.fetchApproval.mockResolvedValueOnce(single('c'));
    await store.dispatch(openApproval('c'));
    expect(shown()).toBe('c');
    expect(state().swap).toBeNull();
  });

  it('there is one when the conversation brings a request', async () => {
    const { store, state } = await storeShowing(row('a'), row('b'));
    store.dispatch(setFocus('b'));
    expect(state().swap).not.toBeNull();
  });
});

describe('round 2: the next page names the request just decided', () => {
  it.each([
    ['approved', 'confirmed'],
    ['denied', 'refused'],
  ] as const)('an approve answered %s', async (status, outcome) => {
    const { store, state } = await storeShowing(row('a'), row('b'));
    api.approveRequest.mockResolvedValueOnce(row('a', { status }));
    await store.dispatch(approve('a'));
    expect(state().notice).toMatchObject({ outcome, shownFor: 'b', approval: { id: 'a' } });
  });

  it('a deny', async () => {
    const { store, state } = await storeShowing(row('a'), row('b'));
    api.denyRequest.mockResolvedValueOnce(row('a', { status: 'denied' }));
    await store.dispatch(deny({ id: 'a' }));
    expect(state().notice).toMatchObject({ outcome: 'declined', shownFor: 'b', approval: { id: 'a' } });
  });

  it('with nothing behind it the toast says it', async () => {
    const { store, state } = await storeShowing(row('a'));
    api.approveRequest.mockResolvedValueOnce(row('a', { status: 'approved' }));
    await store.dispatch(approve('a'));
    expect(state().notice).toBeNull();
  });
});

describe('round 2: a push nobody tapped', () => {
  it('is offered over an open request', async () => {
    const { store, state, shown } = await storeShowing(row('a'));
    api.fetchApproval.mockResolvedValueOnce(single('b'));
    await store.dispatch(openApproval('b', false));
    expect(shown()).toBe('a');
    expect(state().opening).toMatchObject({ id: 'b', how: 'offered' });
  });

  it('opens when nothing is on screen', async () => {
    const { store, shown } = await storeShowing();
    api.fetchApproval.mockResolvedValueOnce(single('b'));
    await store.dispatch(openApproval('b', false));
    expect(shown()).toBe('b');
  });

  it('opens with a tap after all', async () => {
    const { store, shown } = await storeShowing(row('a'));
    api.fetchApproval.mockResolvedValue(single('b'));
    await store.dispatch(openApproval('b', false));
    await store.dispatch(openApproval('b'));
    expect(shown()).toBe('b');
  });

  it('does not take the place of one the person tapped and that is still loading', async () => {
    const { store, shown } = await storeShowing(row('a'));
    const tapped = deferred<ApprovalRequest>();
    api.fetchApproval.mockReturnValueOnce(tapped.promise).mockResolvedValueOnce(single('c'));
    void store.dispatch(openApproval('b'));
    await store.dispatch(openApproval('c', false));
    expect(shown()).toBe('a');
    tapped.resolve(single('b'));
    await settle();
    expect(shown()).toBe('b');
  });
});
