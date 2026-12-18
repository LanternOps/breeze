/**
 * What reads fail, hang or answer late while a viewer connects (#13656 W3a1).
 * The admission rules themselves run on real Redis in
 * __tests__/integration/remoteTicketGeneration.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redisMock = vi.hoisted(() => ({ get: vi.fn(), smembers: vi.fn(), mget: vi.fn(), srem: vi.fn(), exists: vi.fn() }));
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
    const record = JSON.stringify({ v: 1, token: 't', role: 'api' });
    /** The registry's own checks, over the grace that ends now, with one other process in it. */
    async function seePeer() {
      const registry = await import('./instanceRegistry');
      redisMock.smembers.mockImplementation(async (key: string) => (key === 'api-instances' ? ['peer'] : []));
      redisMock.mget.mockResolvedValue([record]);
      const now = Date.now();
      for (let ago = registry.UNSUPPORTED_TOPOLOGY_GRACE_MS; ago >= 0; ago -= registry.INSTANCE_TOPOLOGY_CHECK_INTERVAL_MS) {
        await registry.checkInstanceTopology(now - ago);
      }
      for (const fn of Object.values(redisMock)) fn.mockClear();
    }

    it('with the switch off, asks nothing and refuses nothing, whatever has been seen', async () => {
      vi.stubEnv('BREEZE_REMOTE_TICKET_V3', '');
      await seePeer();
      expect(mod.unboundTicketsInDoubt()).toBe(false);
      expect(await mod.refuseUnboundTicket()).toBeNull();
      for (const fn of Object.values(redisMock)) expect(fn).not.toHaveBeenCalled();
    });

    it('with the switch on and no other process seen, asks nothing and refuses nothing', async () => {
      vi.stubEnv('BREEZE_REMOTE_TICKET_V3', 'true');
      expect(mod.unboundTicketsInDoubt()).toBe(false);
      expect(await mod.refuseUnboundTicket()).toBeNull();
      for (const fn of Object.values(redisMock)) expect(fn).not.toHaveBeenCalled();
    });

    it('refuses while a process seen running still has its record, with one command', async () => {
      vi.stubEnv('BREEZE_REMOTE_TICKET_V3', 'true');
      await seePeer();
      redisMock.exists.mockResolvedValue(1);
      expect(await mod.refuseUnboundTicket()).toBe('not_sole_instance');
      expect(redisMock.exists.mock.calls).toEqual([['agent-relay-shard:peer']]);
      expect(redisMock.smembers).not.toHaveBeenCalled();
      expect(await metricValue(mod.TICKET_REFUSALS_METRIC, 'not_sole_instance')).toBe(1);
      redisMock.exists.mockResolvedValue(0);
      expect(await mod.refuseUnboundTicket()).toBeNull();
    });

    it('no answer is no evidence: an error, silence past the deadline and no client all accept; logged once per outage', async () => {
      vi.stubEnv('BREEZE_REMOTE_TICKET_V3', 'true');
      await seePeer();
      redisMock.exists.mockRejectedValue(new Error('redis down'));
      for (let i = 0; i < 3; i += 1) expect(await mod.refuseUnboundTicket()).toBeNull();
      getRedisMock.mockReturnValueOnce(null);
      expect(await mod.refuseUnboundTicket()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      redisMock.exists.mockReturnValue(new Promise(() => {}));
      let answer: unknown = 'waiting';
      void mod.refuseUnboundTicket().then((value) => { answer = value; });
      await vi.advanceTimersByTimeAsync(mod.TICKET_OWNER_READ_TIMEOUT_MS - 1);
      expect(answer).toBe('waiting');
      await vi.advanceTimersByTimeAsync(1);
      expect(answer).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(await metricValue(mod.TICKET_REFUSALS_METRIC, 'not_sole_instance')).toBe(0);
    });
  });

  it('refuseOwnedTicket counts a refusal by its reason', async () => {
    const { findAgentSocketByToken } = await import('../routes/agentWs');
    const { INSTANCE_ID } = await import('./instanceIdentity');
    const owner = { connectionToken: 't', epoch: 1, slot: 'api-1' };
    expect(await mod.refuseOwnedTicket({ ...owner, instanceId: 'another' })).toBe('owner_mismatch');
    expect(await mod.refuseOwnedTicket({ ...owner, instanceId: INSTANCE_ID })).toBe('generation_mismatch');
    vi.mocked(findAgentSocketByToken).mockReturnValueOnce({ agentId: 'agent-1', epoch: null });
    expect(await mod.refuseOwnedTicket({ ...owner, instanceId: INSTANCE_ID })).toBe('owner_unavailable');
    expect(await metricValue(mod.TICKET_REFUSALS_METRIC, 'owner_unavailable')).toBe(1);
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

    it('readOwnerSlotUrl: only a slot the proxy routes to, from two reads; a failed or silent one is null, logged once', async () => {
      const record = (slot: unknown) => JSON.stringify({ v: 1, token: 't', slot });
      vi.stubEnv('BREEZE_API_SLOTS', 'api-1,api-2');
      redisMock.get.mockResolvedValueOnce(JSON.stringify(lease)).mockResolvedValueOnce(record('api-2'));
      expect(await mod.readOwnerSlotUrl('agent-1')).toBe('/i/api-2');
      expect(redisMock.get.mock.calls).toEqual([['agent-presence:agent-1'], ['agent-relay-shard:other-instance']]);

      for (const slot of ['api-3', '../x', null]) {
        redisMock.get.mockResolvedValueOnce(JSON.stringify(lease)).mockResolvedValueOnce(record(slot));
        expect(await mod.readOwnerSlotUrl('agent-1'), String(slot)).toBeNull();
      }
      redisMock.get.mockResolvedValueOnce(null);
      expect(await mod.readOwnerSlotUrl('agent-1')).toBeNull();
      expect(warn).not.toHaveBeenCalled();

      redisMock.get.mockRejectedValueOnce(new Error('redis down'));
      expect(await mod.readOwnerSlotUrl('agent-1')).toBeNull();
      vi.useFakeTimers();
      redisMock.get.mockReturnValue(new Promise(() => {}));
      const late = mod.readOwnerSlotUrl('agent-1');
      await vi.advanceTimersByTimeAsync(mod.TICKET_OWNER_READ_TIMEOUT_MS);
      expect(await late).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(await metricValue(mod.TICKET_DEGRADED_MINTS_METRIC, 'slot_unavailable'), 'nothing was minted').toBe(0);
    });

    it('reads its own slot from the environment, with no second Redis read', async () => {
      const { INSTANCE_ID } = await import('./instanceIdentity');
      redisMock.get.mockResolvedValueOnce(JSON.stringify({ ...lease, instanceId: INSTANCE_ID }));
      expect(await mod.readTicketOwner('agent-1')).toEqual({ ...lease, instanceId: INSTANCE_ID, slot: 'api-1' });
      expect(redisMock.get).toHaveBeenCalledTimes(1);
    });
  });
});
