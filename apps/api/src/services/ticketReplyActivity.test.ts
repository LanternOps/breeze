import { describe, expect, it, vi } from 'vitest';

vi.mock('../db/schema', () => ({ tickets: { id: 'tickets.id', updatedAt: 'tickets.updated_at' } }));
vi.mock('drizzle-orm', () => ({ eq: (col: unknown, value: unknown) => ({ eq: [col, value] }) }));

import { touchTicketForPublicReply } from './ticketReplyActivity';

function fakeExecutor() {
  const where = vi.fn(async () => undefined);
  const set = vi.fn(() => ({ where }));
  const update = vi.fn(() => ({ set }));
  return { executor: { update }, update, set, where };
}

describe('touchTicketForPublicReply (#14083)', () => {
  it('moves only the ticket updated time, on that ticket', async () => {
    const { executor, update, set, where } = fakeExecutor();
    const at = new Date('2026-12-14T10:00:00.000Z');

    await touchTicketForPublicReply(executor as never, 'ticket-1', at);

    expect(update).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledWith({ updatedAt: at });
    expect(where).toHaveBeenCalledWith({ eq: ['tickets.id', 'ticket-1'] });
  });

  it('defaults to the current time', async () => {
    const { executor, set } = fakeExecutor();
    const before = Date.now();

    await touchTicketForPublicReply(executor as never, 'ticket-1');

    const [{ updatedAt }] = set.mock.calls[0] as unknown as [{ updatedAt: Date }];
    expect(updatedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(updatedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
});
