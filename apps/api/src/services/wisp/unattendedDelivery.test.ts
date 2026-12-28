/**
 * #12956 W03b Task 6 — the unattended delivery's pure edges. The delivery
 * itself is proven on a live database in
 * `__tests__/integration/wispUnattendedDelivery.integration.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WISP_WITHDRAWAL_REASONS } from '@breeze/shared';

vi.mock('../../db', () => ({
  db: {},
  hasDbAccessContext: vi.fn(() => true),
  runOutsideDbContext: vi.fn(),
  withDbTransaction: vi.fn(),
  withSystemDbAccessContext: vi.fn(),
}));

const presence = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../agentPresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agentPresence')>()),
  readAgentPresence: presence.read,
}));
const sentry = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('../sentry', () => ({ captureException: sentry.capture }));

import {
  __setWispDeliveryTestHooks,
  deliverWispUnattended,
  readPresenceBounded,
  wispWithdrawalReasonInWords,
  wispWithdrawalReasonOfError,
} from './unattendedDelivery';
import { TenantInactiveCommandRefusedError } from '../tenantWorkEligibility';
import { ParkedDeviceCommandRefusedError } from '../unassignedPool/deliveryEligibility';

afterEach(() => {
  vi.unstubAllEnvs();
  presence.read.mockReset();
  sentry.capture.mockReset();
});

describe('readPresenceBounded', () => {
  it('an unreadable presence store still withdraws (null) but is captured, never silent', async () => {
    const err = new Error('presence store down');
    presence.read.mockRejectedValueOnce(err);
    expect(await readPresenceBounded('agent-1')).toBeNull();
    expect(sentry.capture).toHaveBeenCalledWith(err);
  });

  it('an absent lease is null and is not a fault', async () => {
    presence.read.mockResolvedValueOnce(null);
    expect(await readPresenceBounded('agent-1')).toBeNull();
    expect(sentry.capture).not.toHaveBeenCalled();
  });
});

describe('wispWithdrawalReasonInWords', () => {
  it('names every withdrawal reason in words, never the code itself', () => {
    for (const reason of WISP_WITHDRAWAL_REASONS) {
      const words = wispWithdrawalReasonInWords(reason);
      expect(words.length, reason).toBeGreaterThan(0);
      expect(words, reason).not.toContain(reason);
      expect(words, reason).not.toMatch(/[_:]/);
    }
  });

  it('tells an offline device, an expired lease and the emergency stop apart', () => {
    expect(wispWithdrawalReasonInWords('device:offline')).toBe('the device was offline');
    expect(wispWithdrawalReasonInWords('lease_expired')).toBe('it could not be sent in time');
    const kill = WISP_WITHDRAWAL_REASONS.find((r) => r.startsWith('kill'));
    expect(kill).toBeDefined();
    expect(wispWithdrawalReasonInWords(kill!)).toBe('the emergency stop for AI agents was used');
  });
});

describe('wispWithdrawalReasonInWords never says a restart ran (B-21)', () => {
  it('the 24-hour device repeat says a restart was attempted, not that one happened', () => {
    expect(wispWithdrawalReasonInWords('device:repeat_24h'))
      .toBe('Wisp already attempted a restart on this device in the last day');
  });

  it('a blocked operation and an unresolved history name an earlier attempt, not an earlier restart', () => {
    expect(wispWithdrawalReasonInWords('blocked')).toBe('an earlier restart attempt here still needs someone to review it');
    for (const reason of ['history:pending', 'history:unresolved', 'history:too_recent', 'history:ownership_changed'] as const) {
      expect(wispWithdrawalReasonInWords(reason), reason).toBe('an earlier restart attempt here still needs someone to review it');
    }
  });

  it('no reason sentence asserts that a restart ran', () => {
    for (const reason of WISP_WITHDRAWAL_REASONS) {
      expect(wispWithdrawalReasonInWords(reason), reason).not.toMatch(/\brestarted\b|\bearlier restart (?!attempt)/);
    }
  });
});

describe('wispWithdrawalReasonOfError', () => {
  it('a refusal for a tenant that is not active withdraws the attempt as a refusal, not a fault', () => {
    expect(wispWithdrawalReasonOfError(new TenantInactiveCommandRefusedError('device-1', 'script'))).toBe('release:other');
    expect(wispWithdrawalReasonOfError(new ParkedDeviceCommandRefusedError('device-1', 'script'))).toBe('release:other');
  });

  it('any other error is a fault (null), which the claim reports before withdrawing', () => {
    expect(wispWithdrawalReasonOfError(new Error('insert failed'))).toBeNull();
  });
});

describe('deliverWispUnattended', () => {
  it('refuses to run inside a held DB context (the claim must own its own transaction)', async () => {
    await expect(deliverWispUnattended('00000000-0000-4000-8000-000000000000')).rejects.toThrow(/no DB context held/);
  });
});

describe('__setWispDeliveryTestHooks', () => {
  it('is refused outside the test runner', () => {
    vi.stubEnv('VITEST', '');
    expect(() => __setWispDeliveryTestHooks({})).toThrow(/test runner only/);
  });
});
