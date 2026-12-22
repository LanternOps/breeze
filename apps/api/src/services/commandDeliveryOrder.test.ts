import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveriesHeld, GIVEN_BACK_HOLD_MS, inDeliveryTurn, openDeliveryOrders } from './commandDeliveryOrder';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS);
  vi.useRealTimers();
});

const give = (agentId: string) => inDeliveryTurn(agentId, async ({ giveBack }) => { giveBack(); });

describe('the order of the writes to one agent', () => {
  it('a turn sees how the one before it ended, and only that of its own agent', async () => {
    const seen: unknown[] = [];
    const look = (agentId: string) => inDeliveryTurn(agentId, async ({ ahead }) => { seen.push(await ahead); });
    const first = inDeliveryTurn('a', async ({ giveBack }) => { await Promise.resolve(); giveBack(); });
    await Promise.all([first, look('a'), look('b')]);
    expect(seen.sort()).toEqual([true, undefined]);
  });

  it('a turn that throws does not break the next one', async () => {
    const broken = inDeliveryTurn('a', async () => { throw new Error('injected'); });
    const next = inDeliveryTurn('a', async ({ ahead }) => ahead);
    await expect(broken).rejects.toThrow('injected');
    expect(await next).toBe(false);
  });

  it('holds the agent for a moment after a command was given back, counted from the last one', async () => {
    await give('a');
    expect([deliveriesHeld('a'), deliveriesHeld('b')]).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS - 1);
    await give('a');
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS - 1);
    expect(deliveriesHeld('a')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(deliveriesHeld('a')).toBe(false);
  });

  it('leaves no entry behind, for however many agents', async () => {
    const agents = Array.from({ length: 500 }, (_, i) => `agent-${i}`);
    await Promise.all(agents.flatMap((agentId, i) => [
      inDeliveryTurn(agentId, async () => {}),
      i % 2 ? give(agentId) : inDeliveryTurn(agentId, async () => { throw new Error('injected'); }).catch(() => {}),
    ]));
    expect(openDeliveryOrders()).toBe(250); // the ones that are held
    await vi.advanceTimersByTimeAsync(GIVEN_BACK_HOLD_MS);
    expect(openDeliveryOrders()).toBe(0);
  });
});
