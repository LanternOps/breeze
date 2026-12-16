import { expect, it } from 'vitest';
import { replyArrivalCounts, replyToastsFor } from './replyToast';

const row = {
  type: 'ticket', reason: 'requester_reply', ticketId: 'a', commentId: 'c',
  title: 'Dana replied on T-2026-0042', read: false,
};
const context = () => ({
  carriedTicketId: 'carried', pageTicketId: 'page', lastToastAt: new Map<string, number>(), now: 0,
});

it('allows one toast per ticket per 60 seconds, including within one batch', () => {
  const ctx = context();
  expect(replyToastsFor([row, row, { ...row, ticketId: 'b', commentId: undefined }], ctx)).toEqual([
    { ticketId: 'a', title: row.title, href: '/tickets#a&comment=c' },
    { ticketId: 'b', title: row.title, href: '/tickets#b' },
  ]);
  expect(replyToastsFor([row], { ...ctx, now: 59_999 })).toEqual([]);
  expect(replyToastsFor([row], { ...ctx, now: 60_000 })).toHaveLength(1);
});

it('skips read, carried, on-screen and unrelated rows without consuming the window', () => {
  const ctx = context();
  expect(replyToastsFor([
    { ...row, read: true }, { ...row, ticketId: 'carried' }, { ...row, ticketId: 'page' },
    { ...row, type: 'device' }, { ...row, reason: 'other' }, { ...row, ticketId: '' },
  ], ctx)).toEqual([]);
  expect(ctx.lastToastAt.size).toBe(0);
});

it('counts each new unread reply row per ticket, as the list counts unread reply rows (#14032)', () => {
  expect(replyArrivalCounts([
    row, row, { ...row, ticketId: 'b', commentId: undefined },
    { ...row, read: true }, { ...row, type: 'device' }, { ...row, reason: 'other' }, { ...row, ticketId: '' },
  ])).toEqual({ a: 2, b: 1 });
  expect(replyArrivalCounts([{ ...row, read: true }])).toEqual({});
});
