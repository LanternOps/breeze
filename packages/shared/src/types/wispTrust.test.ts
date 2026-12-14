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
  WISP_ACKNOWLEDGE_KINDS,
  WISP_CANARY_MAX_DAYS,
  WISP_CANARY_UNAVAILABLE_REASONS,
  WISP_CANARY_LABELS,
  type WispCanaryNumber,
  type WispCanaryReportResponse,
  type WispAcknowledgeKind,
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
    expect([...WISP_PROMOTION_REVOKE_VIAS]).toEqual(['operator', 'org_merge', 'late_failure']);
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
      actingAvailable: false, acting: null,
    };
    expect(waiting.requestRefusal).toBe('request_pending');
  });

  it('carries the acting line (W03b)', () => {
    const ok: WispTrustPromotionDto = {
      creditedHeld: 0, bar: 5, earliestCreditedAt: null, blockedReason: null, current: null,
      pendingRequest: null, requestRefusal: null, actingAvailable: true,
      acting: {
        available: true, policyOptIn: true, promotionValid: true, blocked: false,
        grantId: 'g', grantLevel: 'act_within_policy', limitedBy: null,
      },
    };
    expect(ok.acting?.grantLevel).toBe('act_within_policy');
    expect(ok.actingAvailable).toBe(true);
  });
});

describe('Wisp W03b trust vocabulary', () => {
  it('names acknowledge kinds and the canary vocabulary', () => {
    expect([...WISP_ACKNOWLEDGE_KINDS]).toEqual(['failed', 'did_not_hold', 'unconfirmed']);
    expect(WISP_CANARY_MAX_DAYS).toBe(90);
    expect([...WISP_CANARY_UNAVAILABLE_REASONS]).toEqual(['not_persisted', 'stored_as_failed', 'external']);
    expect([...WISP_CANARY_LABELS]).toEqual([
      'different_population', 'point_in_time', 'external', 'first_gate_only',
      'individually_eligible_when_sampled', 'claim_not_write',
    ]);
  });

  it('types a canary number that cannot be measured', () => {
    const n: WispCanaryNumber = { value: null, denominator: null, missing: 0, unavailable: 'not_persisted', label: null };
    const r: WispCanaryReportResponse = { withheld: 'site_restricted' };
    expect([n, r]).toHaveLength(2);
    const k: WispAcknowledgeKind = 'unconfirmed';
    expect(k).toBe('unconfirmed');
  });
});
