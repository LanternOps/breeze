/**
 * Every chat approve entry decides through the decide core.
 *
 * Rule: approving a pending tool execution from chat meets the same
 * approval-security policy as approving it on the Approvals page. The policy
 * is evaluated in one place, `decideApprovalRequest`, and the chat approve
 * routes reach it through `decideChatToolExecution`. These tests pin both
 * halves:
 *
 *  - every route that registers an approve-by-execution path
 *    (`.../approve/:executionId`) hands its decision to
 *    `decideChatToolExecution`, and writes nothing to the execution itself;
 *  - `decideChatToolExecution` decides an approve only through the decide
 *    core, returns the core's refusal unchanged, and refuses an approve it
 *    cannot hand to the core.
 *
 * Adding another approve entry for a tool execution? Route it through
 * `decideChatToolExecution`, and it is covered here automatically.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadSelfDecidableExecution: vi.fn(),
  rejectChatToolExecution: vi.fn(),
  decideApprovalRequest: vi.fn(),
  /** Rows each successive db.select() resolves to. */
  selects: [] as unknown[][],
}));

vi.mock('../aiAgent', () => ({
  CHAT_DECISION_REASON: 'Decided inline in chat by the session owner',
  loadSelfDecidableExecution: mocks.loadSelfDecidableExecution,
  rejectChatToolExecution: mocks.rejectChatToolExecution,
}));

vi.mock('./decideApprovalRequest', () => ({
  decideApprovalRequest: mocks.decideApprovalRequest,
}));

vi.mock('../../db', () => {
  const next = () => Promise.resolve(mocks.selects.shift() ?? []);
  const chain: Record<string, unknown> = {};
  for (const step of ['from', 'where', 'orderBy']) chain[step] = () => chain;
  chain.limit = next;
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => next().then(resolve, reject);
  return { db: { select: () => chain } };
});

import { decideChatToolExecution } from './chatToolApproval';

const ROUTES_DIR = resolve(__dirname, '../../routes');

function routeSources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...routeSources(path));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

/** Each route registration whose path decides a tool execution, with its handler source. */
function approveByExecutionEntries(): Array<{ file: string; path: string; handler: string }> {
  const entries: Array<{ file: string; path: string; handler: string }> = [];
  for (const file of routeSources(ROUTES_DIR)) {
    const src = readFileSync(file, 'utf8');
    const registration = /\.(post|put|patch)\(\s*'([^']*approve[^']*:executionId[^']*)'/g;
    for (const match of src.matchAll(registration)) {
      const start = match.index!;
      // The handler runs to the registration's closing `\n);` at column 0.
      const end = src.indexOf('\n);', start);
      entries.push({
        file: relative(ROUTES_DIR, file),
        path: match[2]!,
        handler: src.slice(start, end === -1 ? undefined : end),
      });
    }
  }
  return entries;
}

describe('chat approve routes decide through the decide core', () => {
  it('finds the known approve-by-execution routes (the scan is not vacuous)', () => {
    const found = approveByExecutionEntries().map((e) => `${e.file} ${e.path}`).sort();
    expect(found).toEqual([
      'ai.ts /sessions/:id/approve/:executionId',
      'scriptAi.ts /sessions/:id/approve/:executionId',
    ]);
  });

  it.each(approveByExecutionEntries())('$file $path hands the decision to decideChatToolExecution', ({ handler }) => {
    expect(handler).toContain('decideChatToolExecution(');
    // No direct decision write and no second decide path beside it.
    expect(handler).not.toMatch(/\.update\(\s*aiToolExecutions/);
    expect(handler).not.toMatch(/\b(rejectChatToolExecution|loadSelfDecidableExecution)\(/);
    // A refusal is returned to the client, never swallowed into a success.
    expect(handler).toMatch(/outcome === 'refused'/);
  });
});

describe('decideChatToolExecution', () => {
  const auth = { user: { id: 'user-1' } } as never;
  const base = { executionId: 'exec-1', auth, sessionId: 'sess-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selects = [];
    mocks.loadSelfDecidableExecution.mockResolvedValue({ id: 'exec-1', status: 'pending', sessionId: 'sess-1' });
  });

  it('decides an approve through the decide core on the linked approval request', async () => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }], [{ status: 'approved' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: 200, body: { approval: {} } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({ outcome: 'decided' });
    expect(mocks.decideApprovalRequest).toHaveBeenCalledWith({
      auth,
      id: 'req-1',
      status: 'approved',
      reason: 'Decided inline in chat by the session owner',
    });
    expect(mocks.rejectChatToolExecution).not.toHaveBeenCalled();
  });

  it('returns the decide core refusal unchanged, with the approval request id', async () => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }]);
    mocks.decideApprovalRequest.mockResolvedValue({
      httpStatus: 403,
      body: { error: 'step_up_required', requiredLevel: 2 },
    });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({
      outcome: 'refused',
      httpStatus: 403,
      body: { error: 'step_up_required', requiredLevel: 2, approvalRequestId: 'req-1' },
    });
  });

  it('refuses an approve with no approval request instead of deciding it without the policy', async () => {
    mocks.selects.push([]);

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({
      outcome: 'refused',
      httpStatus: 409,
      body: { error: 'This action cannot be approved here.', code: 'approval_request_missing' },
    });
    expect(mocks.decideApprovalRequest).not.toHaveBeenCalled();
    expect(mocks.rejectChatToolExecution).not.toHaveBeenCalled();
  });

  it.each(['executing', 'completed', 'failed'])('reports an approve the agent already moved on to %s as decided', async (status) => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }], [{ status }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: 200, body: { approval: {} } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({ outcome: 'decided' });
  });

  it('never answers a policy refusal with a 401 (chat clients read a 401 as an expired session)', async () => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: 401, body: { error: 'reauth_required' } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({
      outcome: 'refused',
      httpStatus: 403,
      body: { error: 'reauth_required', approvalRequestId: 'req-1' },
    });
  });

  it('links the session-MFA refusal (token in `code`) to Approvals', async () => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: 403, body: { error: 'MFA required', code: 'MFA_REQUIRED' } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({
      outcome: 'refused',
      httpStatus: 403,
      body: { error: 'MFA required', code: 'MFA_REQUIRED', approvalRequestId: 'req-1' },
    });
  });

  it.each([
    [500, { error: 'decide_failed', retryable: true }, 500],
    [401, { error: 'assertion_failed' }, 503],
  ])('a server fault (%i) is a retryable error, never sent to Approvals as a policy refusal', async (status, body, expected) => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: status, body });

    const result = await decideChatToolExecution({ ...base, approved: true });
    expect(result).toEqual({ outcome: 'refused', httpStatus: expected, body: { ...body, retryable: true } });
    expect((result as { body: Record<string, unknown> }).body.approvalRequestId).toBeUndefined();
  });

  it('any other refusal is returned as the core gave it, without an Approvals link', async () => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: 403, body: { error: 'human_decision_required' } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({
      outcome: 'refused',
      httpStatus: 403,
      body: { error: 'human_decision_required' },
    });
  });

  it('does not report an approve the execution never took (closed first by a timeout or a stop)', async () => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }], [{ status: 'rejected' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: 200, body: { approval: {} } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({ outcome: 'not_decidable' });
  });

  it.each([404, 409, 410])('treats a core %i (gone, decided or expired meanwhile) as no longer decidable', async (status) => {
    mocks.selects.push([{ id: 'req-1', status: 'pending' }]);
    mocks.decideApprovalRequest.mockResolvedValue({ httpStatus: status, body: { error: 'x' } });

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({ outcome: 'not_decidable' });
  });

  it('an approve the pre-checks refuse never reaches the decide core', async () => {
    mocks.loadSelfDecidableExecution.mockResolvedValue(null);

    await expect(decideChatToolExecution({ ...base, approved: true })).resolves.toEqual({ outcome: 'not_decidable' });
    expect(mocks.decideApprovalRequest).not.toHaveBeenCalled();
  });

  it('a deny needs no policy: it goes to the deny writer, never the decide core', async () => {
    mocks.rejectChatToolExecution.mockResolvedValue(true);

    await expect(decideChatToolExecution({ ...base, approved: false })).resolves.toEqual({ outcome: 'decided' });
    expect(mocks.rejectChatToolExecution).toHaveBeenCalledWith('exec-1', auth, 'sess-1');
    expect(mocks.decideApprovalRequest).not.toHaveBeenCalled();
  });
});
