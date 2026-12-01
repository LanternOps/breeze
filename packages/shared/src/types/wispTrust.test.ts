import { describe, expect, it } from 'vitest';
import {
  WISP_ACKNOWLEDGE_MAX_ATTEMPTS,
  WISP_ASSESSMENT_BLOCKED_REASONS,
  WISP_TRUST_MAX_OPERATIONS,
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
