import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** Rows of the run's intent read, with the caller's joined approval row. */
  rows: [] as Array<Record<string, unknown>>,
  /** The intent each per-row read returns, in call order. */
  intentReads: [] as Array<Record<string, unknown> | Error>,
  intentReadCount: 0,
  transactions: 0,
  live: vi.fn(async (..._a: unknown[]): Promise<boolean> => true),
}));

vi.mock('../../db', () => {
  const select = () => {
    const chain: Record<string, unknown> = {};
    chain.from = () => chain;
    chain.leftJoin = () => chain;
    chain.where = () => chain;
    // The run's intent read is awaited after `where`.
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(h.rows).then(resolve, reject);
    // The per-row intent read ends in `limit`.
    chain.limit = async () => {
      const next = h.intentReads[h.intentReadCount++];
      if (next instanceof Error) throw next;
      return next ? [next] : [];
    };
    return chain;
  };
  return {
    db: { select },
    withDbTransactionIfHeld: async (fn: () => Promise<unknown>) => { h.transactions += 1; return fn(); },
  };
});

vi.mock('../approvals/liveAuthorization', () => ({
  isIntentRowLiveAuthorized: h.live,
  makeOrgDecideAuthorizer: () => vi.fn(async () => true),
  makeAgentDecideAuthorizer: () => vi.fn(async () => true),
}));

import { selectRunIntentsForCaller } from './runIntentsForCaller';

const RUN = '00000000-0000-4000-8000-0000000000a1';
const ORG = '00000000-0000-4000-8000-0000000000a2';
const USER = '00000000-0000-4000-8000-0000000000a3';

const withRow = {
  id: 'intent-1', status: 'pending_approval', actionName: 'manage_services', approvalScope: 'supervised', decidedVia: null,
  approvalRequestId: 'ar-1', actionLabel: 'Restart the Spooler', riskSummary: 'Restarts the Print Spooler service',
};
const withoutRow = {
  id: 'intent-2', status: 'completed', actionName: 'manage_services', approvalScope: 'supervised', decidedVia: 'human',
  approvalRequestId: null, actionLabel: null, riskSummary: null,
};
const liveIntent = { id: 'intent-1', status: 'pending_approval', approvalScope: 'supervised', orgId: ORG };

const read = () => selectRunIntentsForCaller({ runId: RUN, runOrgId: ORG, userId: USER, orgCondition: undefined });

beforeEach(() => {
  h.rows = [];
  h.intentReads = [];
  h.intentReadCount = 0;
  h.transactions = 0;
  h.live.mockReset().mockResolvedValue(true);
});

describe('selectRunIntentsForCaller: the pending approval row', () => {
  it('is returned to a caller who can still decide it', async () => {
    h.rows = [withRow];
    h.intentReads = [liveIntent];
    expect(await read()).toEqual([withRow]);
    expect(h.live).toHaveBeenCalledWith(liveIntent, USER, expect.any(Function), expect.any(Function));
  });

  it('is withheld from a caller who can no longer decide it; the intent is still listed', async () => {
    h.rows = [withRow];
    h.intentReads = [liveIntent];
    h.live.mockResolvedValue(false);
    expect(await read()).toEqual([{ ...withRow, approvalRequestId: null, actionLabel: null, riskSummary: null }]);
  });

  it('is withheld when the check fails, and the read still answers', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.rows = [withRow, withoutRow];
    h.intentReads = [new Error('connection reset')];
    expect(await read()).toEqual([{ ...withRow, approvalRequestId: null, actionLabel: null, riskSummary: null }, withoutRow]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[runIntentsForCaller]'), expect.objectContaining({ intentId: 'intent-1' }));
    error.mockRestore();
  });

  it('is withheld when the decide check itself fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.rows = [withRow];
    h.intentReads = [liveIntent];
    h.live.mockRejectedValue(new Error('permission read failed'));
    expect(await read()).toEqual([{ ...withRow, approvalRequestId: null, actionLabel: null, riskSummary: null }]);
    error.mockRestore();
  });

  it('is withheld when the intent can no longer be read', async () => {
    h.rows = [withRow];
    h.intentReads = [];
    h.live.mockImplementation(async (intent) => intent !== null);
    expect(await read()).toEqual([{ ...withRow, approvalRequestId: null, actionLabel: null, riskSummary: null }]);
  });

  it('an intent with no row for the caller is listed without a check or a read', async () => {
    h.rows = [withoutRow];
    expect(await read()).toEqual([withoutRow]);
    expect(h.live).not.toHaveBeenCalled();
    expect(h.intentReadCount).toBe(0);
    expect(h.transactions).toBe(0);
  });

  it('each row is checked in its own transaction, with its own result', async () => {
    const second = { ...withRow, id: 'intent-3', approvalRequestId: 'ar-3' };
    h.rows = [withRow, withoutRow, second];
    h.intentReads = [liveIntent, { ...liveIntent, id: 'intent-3' }];
    h.live.mockImplementation(async (intent) => (intent as { id: string }).id === 'intent-1');
    expect(await read()).toEqual([withRow, withoutRow, { ...second, approvalRequestId: null, actionLabel: null, riskSummary: null }]);
    expect(h.transactions).toBe(2);
  });

  it('the second check starts only after the first has finished', async () => {
    const second = { ...withRow, id: 'intent-3', approvalRequestId: 'ar-3' };
    h.rows = [withRow, second];
    h.intentReads = [liveIntent, { ...liveIntent, id: 'intent-3' }];
    const events: string[] = [];
    let finishFirst!: () => void;
    h.live.mockImplementation(async (intent) => {
      const id = (intent as { id: string }).id;
      events.push(`start ${id}`);
      if (id === 'intent-1') await new Promise<void>((resolve) => { finishFirst = resolve; });
      events.push(`end ${id}`);
      return true;
    });
    const pending = read();
    await vi.waitFor(() => expect(events).toEqual(['start intent-1']));
    // Give a check that does not wait its turn the chance to start.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['start intent-1']);
    finishFirst();
    await pending;
    expect(events).toEqual(['start intent-1', 'end intent-1', 'start intent-3', 'end intent-3']);
  });

  it('lists an intent once even if the join matched twice', async () => {
    h.rows = [withRow, { ...withRow, approvalRequestId: 'ar-dup' }];
    h.intentReads = [liveIntent];
    expect(await read()).toEqual([withRow]);
  });
});
