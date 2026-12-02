import { describe, expect, it } from 'vitest';
import {
  WISP_ACKNOWLEDGE_MAX_ATTEMPTS,
  WISP_ASSESSMENT_BLOCKED_REASONS,
  WISP_TRUST_MAX_OPERATIONS,
  WISP_PROMOTION_LANES,
  WISP_PROMOTION_REVOKE_VIAS,
  WISP_PROMOTION_BLOCKED_REASONS,
  WISP_PROMOTION_INVALID_BY,
  WISP_PILOT_OP_KEY,
  type WispTrustPromotionDto,
  type WispAcknowledgeRequest,
  type WispAcknowledgeResponse,
  type WispTrustReportResponse,
} from '../index';

describe('Wisp trust report vocabulary (#12956 W02, C10)', () => {
  it('names the graduation blocked reasons', () => {
    expect([...WISP_ASSESSMENT_BLOCKED_REASONS]).toEqual([
      'not_policy_decidable',
      'needs_partner_baseline',
      'has_failures',
      'below_assessment_threshold',
      'too_recent',
    ]);
  });

  it('caps the operations list and one acknowledgement at 50', () => {
    expect(WISP_TRUST_MAX_OPERATIONS).toBe(50);
    expect(WISP_ACKNOWLEDGE_MAX_ATTEMPTS).toBe(50);
  });

  it('types the wire shapes', () => {
    const withheld: WispTrustReportResponse = { withheld: 'site_restricted' };
    const request: WispAcknowledgeRequest = {
      orgId: 'org',
      opKey: 'manage_services:restart',
      attempts: [{ intentId: 'intent', kind: 'did_not_hold', adverseAt: '2027-01-01T00:00:00.000Z' }],
      reason: 'restarted by hand',
      stepUpGrantId: 'grant',
    };
    const response: WispAcknowledgeResponse = { acknowledged: ['intent'], alreadyAcknowledged: [], stillSuspended: false };
    expect([withheld, request, response]).toHaveLength(3);
  });
});

describe('Wisp promotion vocabulary (#12956 W03a)', () => {
  it('names the lanes, revoke vias, blocked reasons and invalid-by values', () => {
    expect([...WISP_PROMOTION_LANES]).toEqual(['ordinary', 'wisp']);
    expect([...WISP_PROMOTION_REVOKE_VIAS]).toEqual(['operator', 'org_merge']);
    expect([...WISP_PROMOTION_BLOCKED_REASONS]).toEqual([
      'not_pilot', 'has_failures', 'below_assessment_threshold', 'too_recent', 'already_promoted',
    ]);
    expect([...WISP_PROMOTION_INVALID_BY]).toEqual(['revoked', 'baseline_replaced', 'adverse_after']);
    expect(WISP_PILOT_OP_KEY).toBe('manage_services:restart');
  });

  it('never lets W03a claim acting is available', () => {
    const ok: WispTrustPromotionDto = {
      creditedHeld: 0, bar: 5, earliestCreditedAt: null, blockedReason: null, current: null, actingAvailable: false,
    };
    expect(ok.actingAvailable).toBe(false);
    const bad: WispTrustPromotionDto = {
      creditedHeld: 0, bar: 5, earliestCreditedAt: null, blockedReason: null, current: null,
      // @ts-expect-error actingAvailable is the literal false in W03a
      actingAvailable: true,
    };
    expect(bad).toBeDefined();
  });
});
