/**
 * What reads fail, hang or answer late while a viewer connects (#13656 W3a1).
 * The admission rules themselves run on real Redis in
 * __tests__/integration/remoteTicketGeneration.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = vi.hoisted(() => ({ get: vi.fn(), smembers: vi.fn(), mget: vi.fn(), srem: vi.fn() }));
const getRedisMock = vi.hoisted(() => vi.fn());
vi.mock('./redis', () => ({ getRedis: getRedisMock }));
vi.mock('../routes/agentWs', () => ({ findAgentSocketByToken: vi.fn(() => null) }));

const metricValue = async (name: string, reason: string) => {
  const { metricsRegistry } = await import('./metricsRegistry');
  const { values } = await metricsRegistry.getSingleMetric(name)!.get();
  return values.find((v) => v.labels.reason === reason)?.value;
};

describe('remoteTicketOwner', () => {
  let mod: typeof import('./remoteTicketOwner');
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetModules(); // one fresh failure log and registry per test
    vi.stubEnv('BREEZE_INSTANCE_SLOT', 'api-1');
    vi.stubEnv('APP_VERSION', '0.0.0-test'); // unset, the version module warns
    for (const fn of Object.values(redisMock)) fn.mockReset();
    getRedisMock.mockReset().mockReturnValue(redisMock);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mod = await import('./remoteTicketOwner');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('refuseUnboundTicket', () => {
    it('an unreadable registry refuses, is counted every time and logged once per outage', async () => {
      redisMock.smembers.mockRejectedValue(new Error('redis down'));
      for (let i = 0; i < 3; i += 1) expect(await mod.refuseUnboundTicket()).toBe('registry_unavailable');
      expect(await metricValue(mod.TICKET_REFUSALS_METRIC, 'registry_unavailable')).toBe(3);
      expect(warn).toHaveBeenCalledTimes(1);

      redisMock.smembers.mockResolvedValue([]);
      expect(await mod.refuseUnboundTicket()).toBeNull();
      redisMock.smembers.mockRejectedValue(new Error('redis down again'));
      expect(await mod.refuseUnboundTicket()).toBe('registry_unavailable');
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('a registry that does not answer refuses at the deadline', async () => {
      vi.useFakeTimers();
      redisMock.smembers.mockReturnValue(new Promise(() => {}));
      let answer: unknown = 'waiting';
      void mod.refuseUnboundTicket().then((value) => { answer = value; });
      await vi.advanceTimersByTimeAsync(mod.TICKET_OWNER_READ_TIMEOUT_MS - 1);
      expect(answer).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toBe('registry_unavailable');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('no Redis client refuses', async () => {
      getRedisMock.mockReturnValue(null);
      expect(await mod.refuseUnboundTicket()).toBe('registry_unavailable');
    });
  });

  it('refuseOwnedTicket counts a refusal by its reason', async () => {
    const { INSTANCE_ID } = await import('./instanceIdentity');
    const owner = { connectionToken: 't', epoch: 1, slot: 'api-1' };
    expect(await mod.refuseOwnedTicket({ ...owner, instanceId: 'another' })).toBe('owner_mismatch');
    expect(await mod.refuseOwnedTicket({ ...owner, instanceId: INSTANCE_ID })).toBe('generation_mismatch');
    expect(await metricValue(mod.TICKET_REFUSALS_METRIC, 'owner_mismatch')).toBe(1);
    expect(await metricValue(mod.TICKET_REFUSALS_METRIC, 'generation_mismatch')).toBe(1);
  });

  describe('readTicketOwner', () => {
    const lease = { instanceId: 'other-instance', connectionToken: 'token-1', epoch: 42 };

    it.each([
      ['no_lease', null],
      ['no_epoch', JSON.stringify({ instanceId: 'other-instance', connectionToken: 'token-1' })],
    ])('%s: names nobody, and says why in the metric', async (reason, raw) => {
      redisMock.get.mockResolvedValue(raw);
      expect(await mod.readTicketOwner('agent-1')).toBeNull();
      expect(await metricValue(mod.TICKET_DEGRADED_MINTS_METRIC, reason)).toBe(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('lease_unavailable: a failed read and one past the deadline name nobody; logged once', async () => {
      redisMock.get.mockRejectedValueOnce(new Error('redis down'));
      expect(await mod.readTicketOwner('agent-1')).toBeNull();
      vi.useFakeTimers();
      redisMock.get.mockReturnValue(new Promise(() => {}));
      const late = mod.readTicketOwner('agent-1');
      await vi.advanceTimersByTimeAsync(mod.TICKET_OWNER_READ_TIMEOUT_MS);
      expect(await late).toBeNull();
      expect(await metricValue(mod.TICKET_DEGRADED_MINTS_METRIC, 'lease_unavailable')).toBe(2);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("an unreadable registry record costs only the slot: the owner is still named", async () => {
      redisMock.get.mockResolvedValueOnce(JSON.stringify(lease)).mockRejectedValueOnce(new Error('redis down'));
      expect(await mod.readTicketOwner('agent-1')).toEqual({ ...lease, slot: null });
      expect(await metricValue(mod.TICKET_DEGRADED_MINTS_METRIC, 'slot_unavailable')).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('reads its own slot from the environment, with no second Redis read', async () => {
      const { INSTANCE_ID } = await import('./instanceIdentity');
      redisMock.get.mockResolvedValueOnce(JSON.stringify({ ...lease, instanceId: INSTANCE_ID }));
      expect(await mod.readTicketOwner('agent-1')).toEqual({ ...lease, instanceId: INSTANCE_ID, slot: 'api-1' });
      expect(redisMock.get).toHaveBeenCalledTimes(1);
    });
  });
});
