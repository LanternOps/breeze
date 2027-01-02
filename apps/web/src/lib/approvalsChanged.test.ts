import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../stores/authenticator', async (orig) => ({
  ...(await orig<typeof import('../stores/authenticator')>()),
  getApprovalAssertion: vi.fn(async () => ({})),
  getBatchApprovalAssertion: vi.fn(async () => ({})),
}));

import { fetchWithAuth } from '../stores/auth';
import { AssertionChallengeError, getApprovalAssertion, getBatchApprovalAssertion } from '../stores/authenticator';
import { onApprovalsChanged } from './approvalsChanged';
import { decideChatPlan, decideChatToolExecution } from './chatToolApproval';
import { decideIntentApproval, decideIntentApprovalBatch } from './intentApprovals';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const told = vi.fn();
let stop = () => {};

beforeEach(() => { vi.clearAllMocks(); stop = onApprovalsChanged(told); });
afterEach(() => stop());

const DECISIONS: [string, () => Promise<unknown>][] = [
  ['one approved', () => decideIntentApproval('a1', 'approve')],
  ['one denied', () => decideIntentApproval('a1', 'deny', 'no')],
  ['several approved', () => decideIntentApprovalBatch(['a1', 'a2'], 'approve')],
  ['several denied', () => decideIntentApprovalBatch(['a1', 'a2'], 'deny', 'no')],
  ['a tool in a chat', () => decideChatToolExecution('/ai/sessions/s/approve/e', true, 'failed')],
  ['a plan in a chat', () => decideChatPlan('/ai/sessions/s/approve-plan', true, 'failed')],
];

describe.each(DECISIONS)('%s', (_what, decide) => {
  it('is announced once when the server has answered', async () => {
    fetchMock.mockResolvedValue(answer(200, { results: [] }));
    await decide();
    expect(told).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it('is announced also when the server refused: it may have been decided elsewhere', async () => {
    fetchMock.mockResolvedValue(answer(409, { error: 'Already approved' }));
    await decide().catch(() => {});
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('is not announced when the server was not reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    await decide().catch(() => {});
    expect(told).not.toHaveBeenCalled();
  });
});

it('a cancelled verification is no decision', async () => {
  const cancelled = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });
  vi.mocked(getApprovalAssertion).mockRejectedValueOnce(cancelled);
  vi.mocked(getBatchApprovalAssertion).mockRejectedValueOnce(cancelled);
  await decideIntentApproval('a1', 'approve').catch(() => {});
  await decideIntentApprovalBatch(['a1'], 'approve').catch(() => {});
  expect(told).not.toHaveBeenCalled();
});

it('tells the menu when the question for the passkey finds the request decided already', async () => {
  const refusal = { error: 'Already denied', finalStatus: 'denied' };
  vi.mocked(getApprovalAssertion).mockRejectedValueOnce(new AssertionChallengeError('Already denied', 409, 'Already denied', undefined, undefined, refusal));
  await expect(decideIntentApproval('a1', 'approve')).rejects.toMatchObject({ status: 409 });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(told).toHaveBeenCalledTimes(1);
});
