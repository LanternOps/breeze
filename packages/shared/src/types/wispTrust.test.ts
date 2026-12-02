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
  WISP_PROMOTION_REQUEST_REFUSALS,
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
      'not_pilot',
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

  it('names why a promotion cannot be requested now, in the order the report applies them', () => {
    expect([...WISP_PROMOTION_REQUEST_REFUSALS]).toEqual([
      'evidence_off', 'promotion_not_removed', 'request_pending', 'blocked', 'baseline_off', 'no_second_person',
    ]);
    const waiting: WispTrustPromotionDto = {
      creditedHeld: 6, bar: 6, earliestCreditedAt: '2027-01-01T00:00:00.000Z', blockedReason: null, current: null,
      pendingRequest: { requestedBy: 'Requesting operator', requestedAt: '2027-01-20T00:00:00.000Z' },
      requestRefusal: 'request_pending',
      actingAvailable: false,
    };
    expect(waiting.requestRefusal).toBe('request_pending');
  });

  it('never lets W03a claim acting is available', () => {
    const ok: WispTrustPromotionDto = {
      creditedHeld: 0, bar: 5, earliestCreditedAt: null, blockedReason: null, current: null,
      pendingRequest: null, requestRefusal: null, actingAvailable: false,
    };
    expect(ok.actingAvailable).toBe(false);
    const bad: WispTrustPromotionDto = {
      creditedHeld: 0, bar: 5, earliestCreditedAt: null, blockedReason: null, current: null,
      pendingRequest: null, requestRefusal: null,
      // @ts-expect-error actingAvailable is the literal false in W03a
      actingAvailable: true,
    };
    expect(bad).toBeDefined();
  });
});
