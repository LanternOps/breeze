import { describe, expect, it } from 'vitest';
import { AuthRefreshUnavailableError, AuthSessionExpiredError, AuthThrottledError } from '../stores/auth';
import { sessionMayReturn, wasNeverSent } from './neverSent';

// The real errors of `fetchWithAuth`: a new name there must not go unnoticed here.
const expired = new (AuthSessionExpiredError as new (...args: unknown[]) => Error)('x');
const throttled = new (AuthThrottledError as unknown as new (...args: unknown[]) => Error)(1);
const unavailable = new (AuthRefreshUnavailableError as unknown as new (...args: unknown[]) => Error)('x');

describe('wasNeverSent', () => {
  it.each([['expired', expired], ['throttled', throttled], ['unavailable', unavailable]])(
    'is true when the session could not be renewed first (%s)', (_name, err) => expect(wasNeverSent(err)).toBe(true));

  it.each([
    ['a lost connection', new TypeError('Failed to fetch')],
    ['an error of another kind whose name starts the same', Object.assign(new Error('x'), { name: 'AuthorizationError' })],
    ['something that is no error', { name: 'AuthSessionExpiredError' }],
    ['nothing', null],
  ])('is false for %s', (_name, err) => expect(wasNeverSent(err)).toBe(false));
});

describe('sessionMayReturn', () => {
  it('is true only while the session still stands', () => {
    expect([expired, throttled, unavailable, new TypeError('x')].map(sessionMayReturn)).toEqual([false, true, true, false]);
  });
});
