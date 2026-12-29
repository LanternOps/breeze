import { describe, expect, it } from 'vitest';
import { isSoleOperatorSelfApprovalForbidden } from './selfApprovalPolicy';

const PROMOTION = { action: 'authorize_supervised_key', kind: 'triage', opKey: 'manage_services:restart', orgId: 'org-1' };

describe('isSoleOperatorSelfApprovalForbidden', () => {
  it('forbids a PAM elevation whatever its arguments', () => {
    expect(isSoleOperatorSelfApprovalForbidden('request_elevation', {})).toBe(true);
    expect(isSoleOperatorSelfApprovalForbidden('request_elevation', null)).toBe(true);
  });

  // #12956 W03a (plan D7, A13): a Wisp promotion needs two different people,
  // so the sole-operator fallback never applies to it.
  it('forbids a Wisp-lane promotion', () => {
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', { ...PROMOTION, lane: 'wisp' })).toBe(true);
  });

  it('keeps the ordinary promotion on the sole-operator fallback, with or without a lane', () => {
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', PROMOTION)).toBe(false);
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', { ...PROMOTION, lane: 'ordinary' })).toBe(false);
  });

  it('reads the lane only on the promotion action of the governance tool', () => {
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', { ...PROMOTION, action: 'other', lane: 'wisp' })).toBe(false);
    expect(isSoleOperatorSelfApprovalForbidden('manage_services', { action: 'restart', lane: 'wisp' })).toBe(false);
  });

  it('treats missing or malformed arguments as no lane', () => {
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', null)).toBe(false);
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', undefined)).toBe(false);
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', ['wisp'])).toBe(false);
    expect(isSoleOperatorSelfApprovalForbidden('manage_ai_agents', { ...PROMOTION, lane: 'WISP' })).toBe(false);
  });
});
