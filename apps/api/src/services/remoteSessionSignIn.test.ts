import { describe, expect, it } from 'vitest';
import { inheritedSignInSnapshot, sessionSignInState, signInSnapshotOfToken } from './remoteSessionSignIn';

const user = { authEpoch: 5, mfaEpoch: 2 };

describe('sessionSignInState', () => {
  it('is current while both counters match', () => {
    expect(sessionSignInState({ authEpochSnapshot: 5, mfaEpochSnapshot: 2 }, user)).toBe('current');
  });

  it.each([
    ['a sign-out', { authEpochSnapshot: 4, mfaEpochSnapshot: 2 }],
    ['a factor change', { authEpochSnapshot: 5, mfaEpochSnapshot: 1 }],
    // A restore of the database can leave the live counter behind the session.
    ['a counter that went back', { authEpochSnapshot: 6, mfaEpochSnapshot: 2 }],
  ])('has ended after %s', (_label, session) => {
    expect(sessionSignInState(session, user)).toBe('ended');
  });

  it.each([
    { authEpochSnapshot: null, mfaEpochSnapshot: null },
    { authEpochSnapshot: 5, mfaEpochSnapshot: null },
    { authEpochSnapshot: null, mfaEpochSnapshot: 2 },
  ])('is not recorded when a counter is missing: %o', (session) => {
    expect(sessionSignInState(session, user)).toBe('not_recorded');
  });
});

describe('the snapshot of a new session', () => {
  it('takes the counters of the access token', () => {
    expect(signInSnapshotOfToken({ aep: 3, mep: 1 })).toEqual({ authEpochSnapshot: 3, mfaEpochSnapshot: 1 });
  });

  it.each([null, undefined, {}, { aep: 3 }, { mep: 1 }])('is empty for a principal without them: %o', (token) => {
    expect(signInSnapshotOfToken(token)).toEqual({});
  });

  it('is handed on from the session it replaces', () => {
    expect(inheritedSignInSnapshot({ authEpochSnapshot: 3, mfaEpochSnapshot: 1 }))
      .toEqual({ authEpochSnapshot: 3, mfaEpochSnapshot: 1 });
    // No record is handed on as no record: live counters would vouch for a sign-in nobody checked.
    expect(inheritedSignInSnapshot({ authEpochSnapshot: null, mfaEpochSnapshot: 1 }))
      .toEqual({ authEpochSnapshot: null, mfaEpochSnapshot: null });
  });
});
