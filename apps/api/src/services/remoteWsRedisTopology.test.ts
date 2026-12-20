import { describe, expect, it } from 'vitest';
import {
  REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS,
  createRemoteWsRedisTopologyMonitor,
} from './remoteWsRedisTopology';

class TopologyRedis {
  replication = 'role:master\r\nmaster_replid:stable\r\nmaster_failover_state:no-failover\r\n';
  persistence = 'aof_enabled:1\r\naof_rewrite_in_progress:0\r\n';
  cluster = 'cluster_enabled:0\r\n';
  policy = 'noeviction';
  fail = false;

  async info(section: string): Promise<string> {
    if (this.fail) throw new Error('redis unavailable');
    if (section === 'replication') return this.replication;
    if (section === 'persistence') return this.persistence;
    if (section === 'cluster') return this.cluster;
    return '';
  }

  async config(): Promise<string[]> {
    if (this.fail) throw new Error('redis unavailable');
    return ['maxmemory-policy', this.policy];
  }
}

function monitor(redis: TopologyRedis, clock: { now: number }) {
  return createRemoteWsRedisTopologyMonitor({
    redis: redis as never,
    requiredTopology: 'standalone-single-primary',
    monotonicNow: () => clock.now,
  });
}

describe('remote websocket Redis topology monitor', () => {
  it('accepts only fresh standalone primary, AOF, noeviction, cluster-disabled evidence', async () => {
    const redis = new TopologyRedis();
    const clock = { now: 0 };
    const topology = monitor(redis, clock);
    expect(await topology.requireAdmission()).toEqual({ ok: true });
    expect(topology.peek()).toMatchObject({
      ok: true,
      evidence: {
        role: 'master',
        aofEnabled: true,
        maxmemoryPolicy: 'noeviction',
        clusterEnabled: false,
      },
    });
  });

  it.each([
    ['replica', (redis: TopologyRedis) => { redis.replication = 'role:slave\r\nmaster_replid:stable\r\n'; }],
    ['failover', (redis: TopologyRedis) => { redis.replication = 'role:master\r\nmaster_failover_state:in-progress\r\n'; }],
    ['aof disabled', (redis: TopologyRedis) => { redis.persistence = 'aof_enabled:0\r\n'; }],
    ['cluster enabled', (redis: TopologyRedis) => { redis.cluster = 'cluster_enabled:1\r\n'; }],
    ['eviction policy', (redis: TopologyRedis) => { redis.policy = 'allkeys-lru'; }],
  ])('freezes admission for %s evidence', async (_name, mutate) => {
    const redis = new TopologyRedis();
    mutate(redis);
    const topology = monitor(redis, { now: 0 });
    expect(await topology.requireAdmission()).toEqual({
      ok: false,
      reason: 'unsupported_topology',
    });
  });

  it('fails closed when evidence is unavailable or stale beyond five seconds', async () => {
    const redis = new TopologyRedis();
    const clock = { now: 0 };
    const topology = monitor(redis, clock);
    expect(await topology.requireAdmission()).toEqual({ ok: true });

    clock.now = 5_001;
    redis.fail = true;
    expect(await topology.requireAdmission()).toEqual({ ok: false, reason: 'unavailable' });
    expect(topology.peek()).toEqual({ ok: false, reason: 'unavailable' });
  });

  describe('concurrent refreshes (#14494)', () => {
    /**
     * A Redis whose INFO replication reply is held until the test releases it,
     * so a second caller can arrive while the first refresh is in flight.
     */
    class GatedRedis extends TopologyRedis {
      replicationCalls = 0;
      private holding = false;
      private gate: { resolve: () => void; reject: (err: Error) => void } | null = null;

      hold(): void {
        this.gate = null;
        this.holding = true;
      }

      release(): void {
        this.holding = false;
        this.gate?.resolve();
      }

      failHeld(): void {
        this.holding = false;
        this.gate?.reject(new Error('redis command timed out'));
      }

      override async info(section: string): Promise<string> {
        if (section === 'replication') {
          this.replicationCalls += 1;
          if (this.holding) {
            await new Promise<void>((resolve, reject) => {
              this.gate = { resolve, reject };
            });
          }
        }
        return super.info(section);
      }
    }

    async function settle(): Promise<void> {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    }

    it('a caller that arrives while a refresh is in flight shares its result', async () => {
      const redis = new GatedRedis();
      const topology = monitor(redis, { now: 0 });
      redis.hold();

      const first = topology.requireAdmission();
      await settle();
      const second = topology.requireAdmission();
      redis.release();

      expect(await first).toEqual({ ok: true });
      expect(await second).toEqual({ ok: true });
      expect(redis.replicationCalls).toBe(1);
    });

    it('three callers renewing together all get the one refresh result', async () => {
      const redis = new GatedRedis();
      const clock = { now: 0 };
      const topology = monitor(redis, clock);
      expect(await topology.requireAdmission()).toEqual({ ok: true });

      clock.now = 5_001;
      redis.hold();
      const callers = [
        topology.requireAdmission(),
        topology.requireAdmission(),
        topology.requireAdmission(),
      ];
      await settle();
      redis.release();

      expect(await Promise.all(callers)).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
      expect(redis.replicationCalls).toBe(2);
    });

    it('a failing shared refresh fails every waiter, never the earlier good evidence', async () => {
      const redis = new GatedRedis();
      const clock = { now: 0 };
      const topology = monitor(redis, clock);
      expect(await topology.requireAdmission()).toEqual({ ok: true });

      // The earlier evidence was good but is now stale: the refresh it forces
      // fails, so neither the caller that started it nor the one that joined it
      // may be told the topology is available.
      clock.now = 5_001;
      redis.hold();
      const first = topology.requireAdmission();
      await settle();
      const second = topology.requireAdmission();
      redis.failHeld();

      expect(await first).toEqual({ ok: false, reason: 'unavailable' });
      expect(await second).toEqual({ ok: false, reason: 'unavailable' });
      expect(topology.peek()).toEqual({ ok: false, reason: 'unavailable' });
      expect(redis.replicationCalls).toBe(2);
    });

    it('a waiter shares an unsupported_topology result too', async () => {
      const redis = new GatedRedis();
      const topology = monitor(redis, { now: 0 });
      redis.policy = 'allkeys-lru';
      redis.hold();

      const first = topology.requireAdmission();
      await settle();
      const second = topology.requireAdmission();
      redis.release();

      const refused = { ok: false, reason: 'unsupported_topology' };
      expect(await first).toEqual(refused);
      expect(await second).toEqual(refused);
      expect(redis.replicationCalls).toBe(1);
    });

    it('a settled refresh is cleared, so the next caller with stale evidence reads again', async () => {
      const redis = new GatedRedis();
      const clock = { now: 0 };
      const topology = monitor(redis, clock);
      redis.hold();
      const first = topology.requireAdmission();
      await settle();
      redis.failHeld();
      expect(await first).toEqual({ ok: false, reason: 'unavailable' });

      // The failed refresh is finished. The next caller starts a new round trip
      // and sees what Redis says now, not the earlier result.
      expect(await topology.requireAdmission()).toEqual({ ok: true });
      expect(redis.replicationCalls).toBe(2);

      clock.now = 5_001;
      redis.fail = true;
      expect(await topology.requireAdmission()).toEqual({ ok: false, reason: 'unavailable' });
      expect(redis.replicationCalls).toBe(3);
    });

    /**
     * A clock whose `expireAfterObservation` hook runs right after the next
     * clock read, which (with every caller suspended on the held read) is the
     * read that stamps the evidence. The hook runs as a microtask, so it lands
     * after the evidence is recorded but before the shared promise is cleared.
     */
    function steppedMonitor(redis: TopologyRedis) {
      const clock: { now: number; afterNextRead: (() => void) | null } = {
        now: 0,
        afterNextRead: null,
      };
      const topology = createRemoteWsRedisTopologyMonitor({
        redis: redis as never,
        requiredTopology: 'standalone-single-primary',
        monotonicNow: () => {
          const hook = clock.afterNextRead;
          clock.afterNextRead = null;
          if (hook) queueMicrotask(hook);
          return clock.now;
        },
      });
      return { clock, topology };
    }

    it('evidence that expires before the shared read is cleared does not admit a joiner', async () => {
      const redis = new GatedRedis();
      const { clock, topology } = steppedMonitor(redis);
      redis.hold();
      const first = topology.requireAdmission();
      await settle();

      // Between the evidence being stamped and the in-flight read being cleared,
      // the window passes and Redis stops being a supported topology. A caller
      // arriving now finds stale evidence; on its own it would read again and
      // be refused, so joining the finishing read must not admit it.
      let joiner: ReturnType<typeof topology.requireAdmission> | null = null;
      clock.afterNextRead = () => {
        clock.now = REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS + 1;
        redis.policy = 'allkeys-lru';
        expect(topology.peek()).toEqual({ ok: false, reason: 'unavailable' });
        joiner = topology.requireAdmission();
      };
      redis.release();

      const refused = { ok: false, reason: 'unsupported_topology' };
      expect(await first).toEqual(refused);
      expect(joiner).not.toBeNull();
      expect(await joiner!).toEqual(refused);
      // One re-read, shared by the original caller and the joiner.
      expect(redis.replicationCalls).toBe(2);
    });

    it('re-reads stale shared evidence once, then fails closed', async () => {
      const redis = new GatedRedis();
      const { clock, topology } = steppedMonitor(redis);
      // Every read takes longer than the window, so its evidence is already
      // stale by the time any caller resumes.
      const expireEachRead = (): void => {
        clock.now += REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS + 1;
        clock.afterNextRead = expireEachRead;
      };
      redis.hold();
      const first = topology.requireAdmission();
      await settle();
      clock.afterNextRead = expireEachRead;
      redis.release();

      expect(await first).toEqual({ ok: false, reason: 'unavailable' });
      expect(redis.replicationCalls).toBe(2);
    });
  });

  it('keeps the five-second freshness window: evidence is reused up to it and re-read after it', async () => {
    expect(REMOTE_WS_TOPOLOGY_EVIDENCE_MAX_AGE_MS).toBe(5_000);
    const redis = new TopologyRedis();
    let reads = 0;
    const info = redis.info.bind(redis);
    redis.info = async (section: string) => {
      if (section === 'replication') reads += 1;
      return info(section);
    };
    const clock = { now: 0 };
    const topology = monitor(redis, clock);
    expect(await topology.requireAdmission()).toEqual({ ok: true });

    clock.now = 5_000;
    expect(await topology.requireAdmission()).toEqual({ ok: true });
    expect(reads).toBe(1);

    clock.now = 5_001;
    expect(await topology.requireAdmission()).toEqual({ ok: true });
    expect(reads).toBe(2);
  });

  it('freezes admission when primary identity changes after initial evidence', async () => {
    const redis = new TopologyRedis();
    const clock = { now: 0 };
    const topology = monitor(redis, clock);
    expect(await topology.requireAdmission()).toEqual({ ok: true });

    clock.now = 5_001;
    redis.replication = 'role:master\r\nmaster_replid:replacement\r\nmaster_failover_state:no-failover\r\n';
    expect(await topology.requireAdmission()).toEqual({
      ok: false,
      reason: 'unsupported_topology',
    });
  });
});
