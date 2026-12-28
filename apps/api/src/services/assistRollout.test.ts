import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSIST_IDENTITY_PARTNER_IDS_ENV,
  ASSIST_IDENTITY_ROLLOUT_ENV,
  ASSIST_REQUESTS_PARTNER_IDS_ENV,
  ASSIST_REQUESTS_ROLLOUT_ENV,
  assistIdentityStage,
  assistRequestsStage,
  deviceMayMint,
  resetAssistRolloutWarningsForTests,
  shouldEnforceAssistIdentity,
} from './assistRollout';

const P_LISTED = '11111111-1111-4111-8111-111111111111';
const P_OTHER = '22222222-2222-4222-8222-222222222222';

const unenforced = (protocol: number) => ({ assistPrincipalProtocolVersion: protocol, assistIdentityEnforcedAt: null });
const enforced = (protocol: number) => ({
  assistPrincipalProtocolVersion: protocol,
  assistIdentityEnforcedAt: new Date('2027-01-01T00:00:00Z'),
});

describe('assistRollout', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetAssistRolloutWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  describe('identity stage', () => {
    it('is off when unset, empty or unrecognised', () => {
      expect(assistIdentityStage(P_LISTED, {})).toBe(false);
      expect(assistIdentityStage(P_LISTED, { [ASSIST_IDENTITY_ROLLOUT_ENV]: '' })).toBe(false);
      expect(assistIdentityStage(P_LISTED, { [ASSIST_IDENTITY_ROLLOUT_ENV]: 'maybe' })).toBe(false);
    });

    it('canary is on only for a listed partner', () => {
      const env = {
        [ASSIST_IDENTITY_ROLLOUT_ENV]: 'canary',
        [ASSIST_IDENTITY_PARTNER_IDS_ENV]: ` ${P_LISTED.toUpperCase()} , not-a-uuid`,
      };
      expect(assistIdentityStage(P_LISTED, env)).toBe(true);
      expect(assistIdentityStage(P_OTHER, env)).toBe(false);
      expect(assistIdentityStage(null, env)).toBe(false);
    });

    it('on is on for every partner, including an unknown one', () => {
      const env = { [ASSIST_IDENTITY_ROLLOUT_ENV]: 'on' };
      expect(assistIdentityStage(P_OTHER, env)).toBe(true);
      expect(assistIdentityStage(null, env)).toBe(true);
    });
  });

  describe('requests stage', () => {
    it('requests are off wherever identity is off', () => {
      const env = {
        [ASSIST_REQUESTS_ROLLOUT_ENV]: 'on',
        [ASSIST_IDENTITY_ROLLOUT_ENV]: 'canary',
        [ASSIST_IDENTITY_PARTNER_IDS_ENV]: P_LISTED,
      };
      expect(assistRequestsStage(P_LISTED, env)).toBe(true);
      expect(assistRequestsStage(P_OTHER, env)).toBe(false);
      expect(assistRequestsStage(P_LISTED, { [ASSIST_REQUESTS_ROLLOUT_ENV]: 'on' })).toBe(false);
    });

    it('requests canary needs the partner on its own list', () => {
      const env = {
        [ASSIST_IDENTITY_ROLLOUT_ENV]: 'on',
        [ASSIST_REQUESTS_ROLLOUT_ENV]: 'canary',
        [ASSIST_REQUESTS_PARTNER_IDS_ENV]: P_LISTED,
      };
      expect(assistRequestsStage(P_LISTED, env)).toBe(true);
      expect(assistRequestsStage(P_OTHER, env)).toBe(false);
    });
  });

  describe('deviceMayMint', () => {
    const on = { [ASSIST_IDENTITY_ROLLOUT_ENV]: 'on' };
    it('a capable device in the rollout may mint', () => {
      expect(deviceMayMint(unenforced(1), P_LISTED, on)).toBe(true);
    });
    it('a capable device outside the rollout may not', () => {
      expect(deviceMayMint(unenforced(1), P_LISTED, {})).toBe(false);
    });
    it('an enforced device may mint with the rollout off', () => {
      expect(deviceMayMint(enforced(1), P_LISTED, {})).toBe(true);
    });
    it('a device at protocol 0 may not mint even when enforced', () => {
      expect(deviceMayMint(enforced(0), P_LISTED, on)).toBe(false);
    });
  });

  describe('shouldEnforceAssistIdentity', () => {
    const canary = { [ASSIST_IDENTITY_ROLLOUT_ENV]: 'canary', [ASSIST_IDENTITY_PARTNER_IDS_ENV]: P_LISTED };
    it('is true for a capable, unenforced device in the rollout', () => {
      expect(shouldEnforceAssistIdentity(unenforced(1), P_LISTED, canary)).toBe(true);
    });
    it('is false at protocol 0 even inside an enabled rollout', () => {
      expect(shouldEnforceAssistIdentity(unenforced(0), P_LISTED, canary)).toBe(false);
      expect(shouldEnforceAssistIdentity(unenforced(0), P_LISTED, { [ASSIST_IDENTITY_ROLLOUT_ENV]: 'on' })).toBe(false);
    });
    it('is false outside the rollout', () => {
      expect(shouldEnforceAssistIdentity(unenforced(1), P_OTHER, canary)).toBe(false);
    });
    it('is false once already stamped (the stamp is written once)', () => {
      expect(shouldEnforceAssistIdentity(enforced(1), P_LISTED, canary)).toBe(false);
    });
  });
});
