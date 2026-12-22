import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryHeld, GIVEN_BACK_HOLD_MS, inDeliveryTurn, openDeliveryOrders } from './commandDeliveryOrder';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS);
  vi.useRealTimers();
});

const c = (id: string, type = 'schedule_reboot') => ({ id, type });
const give = (agentId: string, id = 'first', type?: string) => inDeliveryTurn(agentId, c(id, type), async ({ giveBack }) => { giveBack(); });

describe('the order of the writes to one agent', () => {
  it('a turn sees how the one before it ended, and only that of its own agent', async () => {
    const seen: unknown[] = [];
    const look = (agentId: string) => inDeliveryTurn(agentId, c('x'), async ({ ahead }) => { seen.push(await ahead); });
    const first = inDeliveryTurn('a', c('x'), async ({ giveBack }) => { await Promise.resolve(); giveBack(); });
    await Promise.all([first, look('a'), look('b')]);
    expect(seen.sort()).toEqual([true, undefined]);
  });

  it('a turn that throws does not break the next one', async () => {
    const broken = inDeliveryTurn('a', c('x'), async () => { throw new Error('injected'); });
    const next = inDeliveryTurn('a', c('x'), async ({ ahead }) => ahead);
    await expect(broken).rejects.toThrow('injected');
    expect(await next).toBe(false);
  });

  it('holds the agent for a moment after a command was given back, counted from the last one', async () => {
    await give('a');
    expect([deliveryHeld('a', c('other')), deliveryHeld('b', c('other'))]).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS - 1);
    await give('a');
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS - 1);
    expect(deliveryHeld('a', c('other'))).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(deliveryHeld('a', c('other'))).toBe(false);
  });

  it('lets the command that began it through, and none of those given back because of it', async () => {
    await give('a', 'first');
    await give('a', 'second');
    expect(['first', 'second', 'third'].map((id) => deliveryHeld('a', c(id)))).toEqual([false, true, true]);
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS);
    await give('a', 'second');
    expect(['first', 'second'].map((id) => deliveryHeld('a', c(id)))).toEqual([true, false]);
  });

  it('a turn waits for those of other groups too, but only its own says whether something was given back', async () => {
    let end!: () => void;
    const read = inDeliveryTurn('a', c('1', 'file_list'), async ({ giveBack }) => { await new Promise<void>((resolve) => { end = resolve; }); giveBack(); });
    const ended: string[] = [];
    const look = (type: string) => inDeliveryTurn('a', c('2', type), async ({ ahead }) => { const back = await ahead; ended.push(type); return back; });
    const looks = Promise.all([look('set_auto_update'), give('a', 'x', 'set_auto_update'), look('script'), look('set_auto_update')]);
    await vi.advanceTimersByTimeAsync(10);
    expect(ended).toEqual([]);
    end();
    await read;
    expect(await looks).toEqual([false, undefined, false, true]);
    expect(['set_auto_update', 'set_log_level', 'script', 'file_list'].map((type) => deliveryHeld('a', c('y', type)))).toEqual([true, false, false, false]);
  });

  it('leaves no entry behind, for however many agents', async () => {
    const agents = Array.from({ length: 500 }, (_, i) => `agent-${i}`);
    await Promise.all(agents.flatMap((agentId, i) => [
      inDeliveryTurn(agentId, c('x'), async () => {}),
      i % 2 ? give(agentId) : inDeliveryTurn(agentId, c('x'), async () => { throw new Error('injected'); }).catch(() => {}),
    ]));
    await vi.advanceTimersByTimeAsync(0); // the turns end just after their writes
    expect(openDeliveryOrders()).toBe(250); // the ones that are held
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS);
    expect(openDeliveryOrders()).toBe(0);
  });
});
