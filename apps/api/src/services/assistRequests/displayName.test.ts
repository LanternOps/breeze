import { expect, it } from 'vitest';
import { assistDisplayName } from './displayName';

it.each([
  [null, null], [undefined, null], ['', null], [' \n ', null], ['  Pat  ', 'Pat'],
  ['x'.repeat(256), 'x'.repeat(255)], ['😀'.repeat(255), '😀'.repeat(255)],
  ['😀'.repeat(256), '😀'.repeat(255)],
])('formats the ticket copy of an attested display name', (input, expected) => {
  expect(assistDisplayName(input)).toBe(expected);
});

it('identifies the Assist system actor by its pipeline name when the requester has no display name', async () => {
  const { assistTicketActor } = await import('./displayName');
  expect(assistTicketActor(null)).toEqual({ kind: 'system', source: 'assist', name: 'Breeze Assist' });
});
