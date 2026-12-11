import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServiceManagementMode } from '../serviceManagement';
import {
  assistRequestsAvailability,
  assistRequestsDiscovery,
  deviceSignsInPerPerson,
  requestRefusal,
} from './availability';

const PARTNER = '11111111-1111-4111-8111-111111111111';
const OTHER_PARTNER = '22222222-2222-4222-8222-222222222222';
const principal = { principalKey: 'win:S-1-5-21-1-2-3-1001', principalKind: 'windows_sid' as const, displayUsername: 'alice' };
const ENFORCED = new Date('2026-12-01T00:00:00Z');

function device(overrides: Partial<{
  serviceManagementMode: ServiceManagementMode | null;
  assistIdentityEnforcedAt: Date | null;
  assistPrincipalProtocolVersion: number;
}> = {}) {
  return {
    serviceManagementMode: 'native' as ServiceManagementMode | null,
    assistIdentityEnforcedAt: ENFORCED as Date | null,
    assistPrincipalProtocolVersion: 1,
    ...overrides,
  };
}

const show = { showRequestSupport: true };

describe('Assist requests availability', () => {
  beforeEach(() => {
    vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'on');
    vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'on');
  });
  afterEach(() => vi.unstubAllEnvs());

  describe('assistRequestsDiscovery (GET /helper/config)', () => {
    it('is on for a per-person credential when every feature gate holds', () => {
      expect(assistRequestsDiscovery(device(), PARTNER, show, principal)).toBe('on');
    });

    it('is on for the device credential on an enforced device that reports protocol 1', () => {
      expect(assistRequestsDiscovery(device(), PARTNER, show, null)).toBe('on');
    });

    it('is on for the device credential on an enforced device that reports a later protocol', () => {
      expect(assistRequestsDiscovery(device({ assistPrincipalProtocolVersion: 2 }), PARTNER, show, null)).toBe('on');
    });

    it('is off for the device credential when the device is not enforced', () => {
      expect(assistRequestsDiscovery(device({ assistIdentityEnforcedAt: null }), PARTNER, show, null)).toBe('off');
    });

    it('is off for the device credential on an enforced device that reports protocol 0 (re-enrolled, old agent)', () => {
      expect(assistRequestsDiscovery(device({ assistPrincipalProtocolVersion: 0 }), PARTNER, show, null)).toBe('off');
    });

    it('is off for the device credential when neither enforced nor protocol 1', () => {
      expect(assistRequestsDiscovery(device({ assistIdentityEnforcedAt: null, assistPrincipalProtocolVersion: 0 }), PARTNER, show, null)).toBe('off');
    });

    describe.each([
      ['per-person credential', principal],
      ['device credential', null],
    ] as const)('feature gates with the %s', (_label, who) => {
      it('is off when the policy does not show request support', () => {
        expect(assistRequestsDiscovery(device(), PARTNER, { showRequestSupport: false }, who)).toBe('off');
      });

      it('is off when settings are missing', () => {
        expect(assistRequestsDiscovery(device(), PARTNER, undefined, who)).toBe('off');
      });

      it('is off when the requests rollout is off', () => {
        vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
        expect(assistRequestsDiscovery(device(), PARTNER, show, who)).toBe('off');
      });

      it('is off when the identity rollout is off (requests need identity)', () => {
        vi.stubEnv('ASSIST_IDENTITY_ROLLOUT', 'off');
        expect(assistRequestsDiscovery(device(), PARTNER, show, who)).toBe('off');
      });

      it('follows the canary partner list', () => {
        vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'canary');
        vi.stubEnv('ASSIST_REQUESTS_PARTNER_IDS', PARTNER);
        expect(assistRequestsDiscovery(device(), PARTNER, show, who)).toBe('on');
        expect(assistRequestsDiscovery(device(), OTHER_PARTNER, show, who)).toBe('off');
        expect(assistRequestsDiscovery(device(), null, show, who)).toBe('off');
      });

      it.each([
        [null, 'off'],
        ['off', 'off'],
        ['native', 'on'],
        ['external', 'on'],
      ] as const)('Service Management mode %s reads as %s', (mode, want) => {
        expect(assistRequestsDiscovery(device({ serviceManagementMode: mode }), PARTNER, show, who)).toBe(want);
      });
    });
  });

  describe('deviceSignsInPerPerson', () => {
    it.each([
      [ENFORCED, 1, true],
      [ENFORCED, 2, true],
      [ENFORCED, 0, false],
      [null, 1, false],
      [null, 0, false],
    ] as const)('enforced=%s protocol=%s -> %s', (enforcedAt, protocol, want) => {
      expect(deviceSignsInPerPerson({ assistIdentityEnforcedAt: enforcedAt, assistPrincipalProtocolVersion: protocol })).toBe(want);
    });
  });

  describe('requestRefusal and assistRequestsAvailability (personal routes) keep a principal mandatory', () => {
    it('refuse the device credential even on an enforced protocol 1 device with every gate on', () => {
      expect(requestRefusal(device(), PARTNER, show, null)).toBe('requests_unavailable');
      expect(assistRequestsAvailability(device(), PARTNER, show, null)).toBe('off');
    });

    it('refuse the device credential before reporting Service Management off', () => {
      expect(requestRefusal(device({ serviceManagementMode: 'off' }), PARTNER, show, null)).toBe('requests_unavailable');
    });

    it('admit a principal when every gate holds', () => {
      expect(requestRefusal(device(), PARTNER, show, principal)).toBeNull();
      expect(assistRequestsAvailability(device(), PARTNER, show, principal)).toBe('on');
    });

    it('report Service Management off to a principal', () => {
      expect(requestRefusal(device({ serviceManagementMode: 'off' }), PARTNER, show, principal)).toBe('service_management_off');
    });

    it.each([
      ['mode not loaded', { serviceManagementMode: null }, show],
      ['support hidden', {}, { showRequestSupport: false }],
    ] as const)('refuse a principal when %s', (_label, overrides, settings) => {
      expect(requestRefusal(device(overrides), PARTNER, settings, principal)).toBe('requests_unavailable');
    });

    it('refuse a principal when the rollout is off', () => {
      vi.stubEnv('ASSIST_REQUESTS_ROLLOUT', 'off');
      expect(requestRefusal(device(), PARTNER, show, principal)).toBe('requests_unavailable');
    });
  });
});
