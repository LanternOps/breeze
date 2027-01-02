import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiActionReviewShadowPartnerIds } from './env';

const NAME = 'BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

/** #11990: the list is the only switch, so everything unclear must read as "nobody". */
describe('aiActionReviewShadowPartnerIds', () => {
  beforeEach(() => vi.stubEnv(NAME, ''));
  afterEach(() => vi.unstubAllEnvs());

  it('is empty when unset, blank or only separators', () => {
    for (const value of ['', '  ', ',', ' , ,']) {
      vi.stubEnv(NAME, value);
      expect([...aiActionReviewShadowPartnerIds()]).toEqual([]);
    }
    vi.stubEnv(NAME, undefined);
    expect([...aiActionReviewShadowPartnerIds()]).toEqual([]);
  });

  it('trims, lower-cases, drops duplicates and ignores what is not a UUID; `*` and `all` mean nobody', () => {
    vi.stubEnv(NAME, ` ${A.toUpperCase()} , ${B},${A}, *, all, true`);
    expect([...aiActionReviewShadowPartnerIds()]).toEqual([A, B]);
  });

  it('is read at call time', () => {
    expect(aiActionReviewShadowPartnerIds().size).toBe(0);
    vi.stubEnv(NAME, A);
    expect(aiActionReviewShadowPartnerIds().has(A)).toBe(true);
  });
});
