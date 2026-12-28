import { describe, expect, it } from 'vitest';
import { WISP_ATTEMPT_PHASES, WISP_WITHDRAWAL_REASONS } from '@breeze/shared';
import { WITHDRAWAL_CATEGORIES, parseWispAttempt, withdrawalCategory } from './wispAttempt';

describe('parseWispAttempt', () => {
  it('reads every phase the contract names', () => {
    for (const phase of WISP_ATTEMPT_PHASES) {
      expect(parseWispAttempt({ phase, reason: null })?.phase).toBe(phase);
    }
  });

  it('keeps a reason only on a withdrawn attempt', () => {
    expect(parseWispAttempt({ phase: 'withdrawn', reason: 'kill:engaged' })).toEqual({ phase: 'withdrawn', reason: 'kill:engaged' });
    expect(parseWispAttempt({ phase: 'unconfirmed', reason: 'kill:engaged' })).toEqual({ phase: 'unconfirmed', reason: null });
  });

  it('reads a reason this build does not know as "other", still withdrawn', () => {
    expect(parseWispAttempt({ phase: 'withdrawn', reason: 'brand:new' })).toEqual({ phase: 'withdrawn', reason: 'other' });
    expect(parseWispAttempt({ phase: 'withdrawn' })).toEqual({ phase: 'withdrawn', reason: 'other' });
  });

  it('reads an unknown phase, an absent attempt and a malformed one as none', () => {
    expect(parseWispAttempt({ phase: 'teleported', reason: null })).toBeNull();
    expect(parseWispAttempt(undefined)).toBeNull();
    expect(parseWispAttempt(null)).toBeNull();
    expect(parseWispAttempt('sent')).toBeNull();
    expect(parseWispAttempt([])).toBeNull();
  });
});

describe('withdrawalCategory', () => {
  it('puts every withdrawal reason in a category with words', () => {
    for (const reason of WISP_WITHDRAWAL_REASONS) {
      expect(WITHDRAWAL_CATEGORIES).toContain(withdrawalCategory(reason));
    }
  });

  it('never returns a machine reason, and treats null as other', () => {
    expect(withdrawalCategory(null)).toBe('other');
    for (const reason of WISP_WITHDRAWAL_REASONS) {
      expect(withdrawalCategory(reason)).not.toContain(':');
      expect(withdrawalCategory(reason)).not.toContain('_');
    }
  });

  it('separates the reasons a person acts on differently', () => {
    expect(withdrawalCategory('kill:engaged')).toBe('kill');
    expect(withdrawalCategory('grant:level')).toBe('grant');
    expect(withdrawalCategory('blocked')).toBe('pausedHere');
    expect(withdrawalCategory('device:offline')).toBe('deviceUnreachable');
    expect(withdrawalCategory('lease_expired')).toBe('expired');
  });
});
