import { expect, it } from 'vitest';
import type { TicketComment } from '../../services/tickets';
import { channelLabel, commentMeta, openingLine } from './assistThreadCopy';

it('credits the starter and falls back to IT for a blank name', () => {
  const started = (name: string) => openingLine({ assist: { entryPoint: 'technician', startedBy: { name } } });
  expect(started('Sam')).toBe('Sam started this request');
  expect(started('')).toBe('IT started this request');
  expect(started('  ')).toBe('IT started this request');
  expect(openingLine({ assist: { entryPoint: 'chat', startedBy: null } })).toBeNull();
  expect(openingLine({})).toBeNull();
});

it.each([
  ['email', 'Email'], ['assist', 'Breeze Assist'], ['portal', 'Portal'],
  ['console', null], [null, null], [undefined, null],
] as const)('labels %s', (channel, label) => {
  expect(channelLabel(channel)).toBe(label);
});

const now = Date.UTC(2026, 1, 1);
const comment: TicketComment = {
  id: '1', authorName: 'Dana', createdAt: new Date(now - 120000).toISOString(),
  content: 'Private text', isPublic: false, authorRole: 'participant',
};

it('joins only visible metadata with middle dots', () => {
  expect(commentMeta({ ...comment, channel: 'email' }, now)).toBe('Dana · Email · 2m');
  expect(commentMeta(comment, now)).toBe('Dana · 2m');
  expect(commentMeta({ ...comment, authorName: null, channel: 'email' }, now)).toBe('Email · 2m');
  expect(commentMeta({ ...comment, authorName: null }, now)).toBe('2m');
});

it.each([
  [-1, 'now'], [59999, 'now'], [60000, '1m'], [3599999, '59m'], [3600000, '1h'],
  [86399999, '23h'], [86400000, '1d'], [604799999, '6d'], [604800000, '1w'], [1209600000, '2w'],
] as const)('formats %i ms relative to supplied time', (elapsed, expected) => {
  expect(commentMeta({ ...comment, authorName: null, createdAt: new Date(now - elapsed).toISOString() }, now))
    .toBe(expected);
});
