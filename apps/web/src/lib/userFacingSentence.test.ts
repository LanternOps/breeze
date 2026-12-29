import { describe, expect, it } from 'vitest';
import { isUserFacingSentence } from './userFacingSentence';

describe('isUserFacingSentence', () => {
  it.each([
    'User already exists in this scope',
    'The account changed while the invite was being processed. Try again.',
    'This email belongs to a member of a customer organization and cannot also join the partner team. Invite a different address.',
    'That partner identifier is already in use; the other changes were applied',
    'This person or your own access changed while the request ran; retry',
    'Nothing to pay',
  ])('accepts: %s', (text) => {
    expect(isUserFacingSentence(text)).toBe(true);
  });

  it.each([
    ['nothing', ''],
    ['a token', 'some_token'],
    ['a code', 'CONFLICT'],
    ['two words', 'Not found'],
    ['a token in a sentence', 'The request failed with sync_in_progress'],
    ['a sentence without a capital', 'siteIds must not be empty'],
    ['a camelCase name', 'The field orgIds must not be empty'],
    ['a dotted name', 'This needs the permission devices.execute first'],
    ['an address', 'The server 10.0.0.1 did not answer'],
    ['a path', 'Cannot write to /var/lib/thing now'],
    ['a UUID', 'Device 3f2504e0-4f89-41d3-9a0c-0305e82c3301 is busy'],
    ['a long hex id', 'The commit 9fceb02d0ae598e95dc970b74767f19372d61af8 is gone'],
    ['a database error', 'Failed query: duplicate key value violates unique constraint'],
    ['a database word', 'Could not serialize access due to concurrent change'],
    ['JSON', 'Request failed: {"a": 1} was refused'],
    ['more than one line', 'It failed here.\nat handler'],
    ['a very long text', `The change was refused ${'because of this '.repeat(30)}`],
  ])('refuses %s', (_what, text) => {
    expect(isUserFacingSentence(text)).toBe(false);
  });
});
