import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

describe('checkAgentWsMessageBudget', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY;
    delete process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND;
    delete process.env.AGENT_WS_MESSAGE_BUDGET_CLOSE_THRESHOLD;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('allows a burst well under the default capacity (300) instantly', async () => {
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    const now = Date.now();
    for (let i = 0; i < 100; i += 1) {
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
    }
  });

  it('allows a sustained 30fps desktop stream (the real ceiling) for many seconds without dropping', async () => {
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    let now = Date.now();
    // 30 frames/sec for 20 seconds = 600 frames, well past the 300 burst
    // capacity, but the 60/sec refill rate keeps up with a steady 30/sec load
    // indefinitely — this must never drop for a genuinely healthy agent.
    for (let sec = 0; sec < 20; sec += 1) {
      for (let frame = 0; frame < 30; frame += 1) {
        now += 1000 / 30;
        expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
      }
    }
  });

  it('drops once the burst capacity is exhausted within a single instant', async () => {
    process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '10';
    process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = '1';
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    const now = Date.now();
    for (let i = 0; i < 10; i += 1) {
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
    }
    expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('drop');
  });

  it('refills over elapsed time and allows again', async () => {
    process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '5';
    process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = '5';
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    let now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
    }
    expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('drop');

    // One second later, the bucket has fully refilled.
    now += 1000;
    expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
  });

  it('closes the connection after sustained consecutive drops, not on a single burst', async () => {
    process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '2';
    process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = '0';
    process.env.AGENT_WS_MESSAGE_BUDGET_CLOSE_THRESHOLD = '5';
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    const now = Date.now();

    expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
    expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');

    // 4 drops: still just dropping, not closing.
    for (let i = 0; i < 4; i += 1) {
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('drop');
    }
    // 5th consecutive drop crosses the threshold.
    expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('close');
  });

  it('keys the budget per socket — two connections never share a bucket', async () => {
    process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '1';
    process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = '0';
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socketA = {};
    const socketB = {};
    const now = Date.now();

    expect(checkAgentWsMessageBudget(socketA, 'agent-1', now)).toBe('allow');
    expect(checkAgentWsMessageBudget(socketA, 'agent-1', now)).toBe('drop');
    // A different socket for the SAME agent id starts with its own full bucket.
    expect(checkAgentWsMessageBudget(socketB, 'agent-1', now)).toBe('allow');
  });

  it('reports throttled/closed counts via the metrics getter', async () => {
    process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '1';
    process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = '0';
    process.env.AGENT_WS_MESSAGE_BUDGET_CLOSE_THRESHOLD = '2';
    const { checkAgentWsMessageBudget, getAgentWsMessageBudgetMetrics, __resetAgentWsMessageBudgetMetricsForTest } =
      await import('./agentWsMessageBudget');
    __resetAgentWsMessageBudgetMetricsForTest();
    const socket = {};
    const now = Date.now();

    checkAgentWsMessageBudget(socket, 'agent-1', now); // allow
    checkAgentWsMessageBudget(socket, 'agent-1', now); // drop 1
    checkAgentWsMessageBudget(socket, 'agent-1', now); // drop 2 -> close

    const metrics = getAgentWsMessageBudgetMetrics();
    expect(metrics.throttled).toBe(2);
    expect(metrics.closed).toBe(1);
  });

  describe('command_result and update_status lanes', () => {
    beforeEach(() => {
      delete process.env.AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_CAPACITY;
      delete process.env.AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_REFILL_PER_SECOND;
      delete process.env.AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_CAPACITY;
      delete process.env.AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_REFILL_PER_SECOND;
    });

    it('command_result, update_status and general are three INDEPENDENT budgets on the same socket', async () => {
      process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '1';
      process.env.AGENT_WS_MESSAGE_BUDGET_REFILL_PER_SECOND = '0';
      const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
      const socket = {};
      const now = Date.now();

      // Exhaust the general bucket.
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('allow');
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now)).toBe('drop');

      // command_result and update_status each have their own, untouched budget.
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'command_result')).toBe('allow');
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'update_status')).toBe('allow');
    });

    it('the update_status lane never exceeds the general lane\'s own capacity by default', async () => {
      const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
      const generalSocket = {};
      const updateStatusSocket = {};
      const now = Date.now();

      // Drain the default general capacity (300) exactly.
      for (let i = 0; i < 300; i += 1) {
        expect(checkAgentWsMessageBudget(generalSocket, 'agent-1', now)).toBe('allow');
      }
      expect(checkAgentWsMessageBudget(generalSocket, 'agent-1', now)).toBe('drop');

      // update_status must drop at or before that same point — it must never
      // get MORE burst room than general, since it is the frame type that
      // serializes most on the devices row and must not be widened.
      for (let i = 0; i < 300; i += 1) {
        checkAgentWsMessageBudget(updateStatusSocket, 'agent-1', now, 'update_status');
      }
      expect(checkAgentWsMessageBudget(updateStatusSocket, 'agent-1', now, 'update_status')).toBe('drop');
    });

    it('the command_result lane is sized for a realistic reconnect/bulk-result burst, not an unbounded escape hatch', async () => {
      const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
      const socket = {};
      const now = Date.now();
      let allowed = 0;
      for (let i = 0; i < 5000; i += 1) {
        if (checkAgentWsMessageBudget(socket, 'agent-1', now, 'command_result') !== 'allow') break;
        allowed += 1;
      }
      // Generous enough for a real reconnect flush of queued results, but a
      // bounded, specific ceiling — not the old 1000-capacity/never-closes lane.
      expect(allowed).toBeGreaterThan(300);
      expect(allowed).toBeLessThan(1000);
    });

    it('closes the connection on sustained abuse on the command_result lane, same as general', async () => {
      process.env.AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_CAPACITY = '2';
      process.env.AGENT_WS_COMMAND_RESULT_MESSAGE_BUDGET_REFILL_PER_SECOND = '0';
      process.env.AGENT_WS_MESSAGE_BUDGET_CLOSE_THRESHOLD = '5';
      const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
      const socket = {};
      const now = Date.now();

      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'command_result')).toBe('allow');
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'command_result')).toBe('allow');
      for (let i = 0; i < 4; i += 1) {
        expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'command_result')).toBe('drop');
      }
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'command_result')).toBe('close');
    });

    it('closes the connection on sustained abuse on the update_status lane, same as general', async () => {
      process.env.AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_CAPACITY = '2';
      process.env.AGENT_WS_UPDATE_STATUS_MESSAGE_BUDGET_REFILL_PER_SECOND = '0';
      process.env.AGENT_WS_MESSAGE_BUDGET_CLOSE_THRESHOLD = '5';
      const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
      const socket = {};
      const now = Date.now();

      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'update_status')).toBe('allow');
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'update_status')).toBe('allow');
      for (let i = 0; i < 4; i += 1) {
        expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'update_status')).toBe('drop');
      }
      expect(checkAgentWsMessageBudget(socket, 'agent-1', now, 'update_status')).toBe('close');
    });
  });
});

describe('checkAgentWsTunnelBudget', () => {
  const originalEnv = { ...process.env };
  const TUNNEL_A = '44444444-4444-4444-8444-444444444444';
  const TUNNEL_B = '55555555-5555-4555-8555-555555555555';
  const frame = (tunnelId: string, bytes = 77) => ({ tunnelId, bytes });

  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env = { ...originalEnv };
    for (const name of Object.keys(process.env)) {
      if (/^AGENT_WS_.*BUDGET/.test(name)) delete process.env[name];
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('reads the tunnel of a frame from its first byte and its length', async () => {
    const { readTunnelFrame } = await import('./agentWsMessageBudget');
    const data = Buffer.concat([Buffer.from([0x03]), Buffer.from(TUNNEL_A), Buffer.from('x')]);
    const asArrayBuffer = new Uint8Array(data).buffer;
    expect(readTunnelFrame(data)).toEqual({ tunnelId: TUNNEL_A, bytes: 38 });
    expect(readTunnelFrame(asArrayBuffer)).toEqual({ tunnelId: TUNNEL_A, bytes: 38 });
    expect(readTunnelFrame(data.subarray(0, 37))).toBeNull(); // no data in it
    const desktop = Buffer.from(data);
    desktop[0] = 0x02;
    expect(readTunnelFrame(desktop)).toBeNull();
    expect(readTunnelFrame('{"type":"heartbeat"}')).toBeNull();
    expect(readTunnelFrame(Buffer.alloc(0))).toBeNull();
  });

  it('takes 10,000 messages at once and 4,000 a second, then ends the tunnel once', async () => {
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const socket = {};
    let now = 1_000_000;
    for (let i = 0; i < 10_000; i += 1) expect(check(socket, 'a', frame(TUNNEL_A), true, now)).toBe('allow');
    now += 1000;
    for (let i = 0; i < 4_000; i += 1) expect(check(socket, 'a', frame(TUNNEL_A), true, now)).toBe('allow');
    expect(check(socket, 'a', frame(TUNNEL_A), true, now)).toBe('end');
    // Also when the lane would have room again, and the tunnel still counts as owned.
    now += 5000;
    expect(check(socket, 'a', frame(TUNNEL_A), true, now)).toBe('late');
  });

  it('takes 64 MB at once and 32 MB a second', async () => {
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const MB = 1024 * 1024;
    const socket = {};
    for (let i = 0; i < 128; i += 1) expect(check(socket, 'a', frame(TUNNEL_A, MB / 2), true, 0)).toBe('allow');
    for (let i = 0; i < 64; i += 1) expect(check(socket, 'a', frame(TUNNEL_A, MB / 2), true, 1000)).toBe('allow');
    expect(check(socket, 'a', frame(TUNNEL_A, 77), true, 1000)).toBe('end');
  });

  it('reads each number from its environment variable', async () => {
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY = '3';
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_REFILL_PER_SECOND = '1';
    process.env.AGENT_WS_TUNNEL_BYTE_BUDGET_CAPACITY = '1000';
    process.env.AGENT_WS_TUNNEL_BYTE_BUDGET_REFILL_PER_SECOND = '100';
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const byCount = {};
    for (let i = 0; i < 3; i += 1) expect(check(byCount, 'a', frame(TUNNEL_A, 100), true, 0)).toBe('allow');
    expect(check(byCount, 'a', frame(TUNNEL_A, 100), true, 1000)).toBe('allow');
    expect(check(byCount, 'a', frame(TUNNEL_A, 100), true, 1000)).toBe('end');
    const bySize = {};
    expect(check(bySize, 'a', frame(TUNNEL_B, 1000), true, 0)).toBe('allow');
    expect(check(bySize, 'a', frame(TUNNEL_B, 100), true, 1000)).toBe('allow');
    expect(check(bySize, 'a', frame(TUNNEL_B, 100), true, 1000)).toBe('end');
  });

  it('does not spend the general budget, nor does the general budget hold it up', async () => {
    const { checkAgentWsTunnelBudget, checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    for (let i = 0; i < 5_000; i += 1) checkAgentWsTunnelBudget(socket, 'a', frame(TUNNEL_A), true, 0);
    for (let i = 0; i < 300; i += 1) expect(checkAgentWsMessageBudget(socket, 'a', 0)).toBe('allow');
    expect(checkAgentWsMessageBudget(socket, 'a', 0)).toBe('drop');
    expect(checkAgentWsTunnelBudget(socket, 'a', frame(TUNNEL_A), true, 0)).toBe('allow');
  });

  it('counts a tunnel the agent does not own in the general lane, up to the close', async () => {
    const { checkAgentWsTunnelBudget: check, checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    for (let i = 0; i < 300; i += 1) expect(check(socket, 'a', frame(TUNNEL_A), false, 0)).toBe('allow');
    expect(checkAgentWsMessageBudget(socket, 'a', 0)).toBe('drop');
    for (let i = 0; i < 198; i += 1) expect(check(socket, 'a', frame(TUNNEL_A), false, 0)).toBe('drop');
    expect(check(socket, 'a', frame(TUNNEL_A), false, 0)).toBe('close');
  });

  it('gives each tunnel of an agent its own lane', async () => {
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY = '2';
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const socket = {};
    expect([1, 2, 3].map(() => check(socket, 'a', frame(TUNNEL_A), true, 0))).toEqual(['allow', 'allow', 'end']);
    expect([1, 2, 3].map(() => check(socket, 'a', frame(TUNNEL_B), true, 0))).toEqual(['allow', 'allow', 'end']);
  });

  it.each([
    ['ended for its limit', true],
    ['ended in any other way', false],
  ])('late frames of a tunnel that %s do not count for 10 s, then they do', async (_name, overLimit) => {
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY = '1000';
    const { checkAgentWsTunnelBudget: check, checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const socket = {};
    const before = overLimit ? 1001 : 1;
    let verdict = '';
    for (let i = 0; i < before; i += 1) verdict = check(socket, 'a', frame(TUNNEL_A), true, 0);
    expect(verdict).toBe(overLimit ? 'end' : 'allow');

    for (let i = 0; i < 900; i += 1) expect(check(socket, 'a', frame(TUNNEL_A), false, i * 11)).toBe('late');
    // None of them was charged to the general lane.
    for (let i = 0; i < 300; i += 1) expect(checkAgentWsMessageBudget(socket, 'a', 9_900)).toBe('allow');
    // An agent that does not stop is general traffic again, and loses its connection.
    const after = new Set<string>();
    for (let i = 0; i < 200; i += 1) after.add(check(socket, 'a', frame(TUNNEL_A), false, 10_000));
    expect(after).toEqual(overLimit ? new Set(['late', 'drop']) : new Set(['allow', 'drop']));
    for (let i = 0; i < 10; i += 1) after.add(check(socket, 'a', frame(TUNNEL_A), false, 10_000));
    expect(after).toContain('close');
  });

  it('bounds the late frames by count and by size as well', async () => {
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY = '5';
    process.env.AGENT_WS_TUNNEL_BYTE_BUDGET_CAPACITY = '1000';
    process.env.AGENT_WS_MESSAGE_BUDGET_CAPACITY = '0';
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const byCount = {};
    check(byCount, 'a', frame(TUNNEL_A), true, 0);
    expect(Array.from({ length: 6 }, () => check(byCount, 'a', frame(TUNNEL_A), false, 1)))
      .toEqual(['late', 'late', 'late', 'late', 'late', 'drop']);
    const bySize = {};
    check(bySize, 'a', frame(TUNNEL_A), true, 0);
    expect(Array.from({ length: 3 }, () => check(bySize, 'a', frame(TUNNEL_A, 500), false, 1)))
      .toEqual(['late', 'late', 'drop']);
  });

  it('never lets data through after the gap while the end of the tunnel is not through', async () => {
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY = '1';
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const socket = {};
    check(socket, 'a', frame(TUNNEL_A), true, 0);
    expect(check(socket, 'a', frame(TUNNEL_A), true, 0)).toBe('end');
    for (const now of [1, 9_999, 10_000, 70_000, 3_600_000]) {
      expect(check(socket, 'a', frame(TUNNEL_A), true, now)).toBe('late');
      check(socket, 'a', frame(`other-tunnel-${now}`), true, now); // a new lane: idle ones are forgotten
    }
  });

  it('ends the tunnel again on a new socket of the agent, as its data still has the gap', async () => {
    process.env.AGENT_WS_TUNNEL_MESSAGE_BUDGET_CAPACITY = '1';
    const { checkAgentWsTunnelBudget: check, rememberTunnelOverLimit } = await import('./agentWsMessageBudget');
    const first = {};
    const second = {};
    check(first, 'a', frame(TUNNEL_A), true, 0);
    expect(check(first, 'a', frame(TUNNEL_A), true, 0)).toBe('end');
    // Not from the verdict alone: the caller has yet to check the credential.
    expect(check({}, 'a', frame(TUNNEL_A), true, 1)).toBe('allow');
    rememberTunnelOverLimit(TUNNEL_A);
    expect(check(second, 'a', frame(TUNNEL_A), true, 1)).toBe('end');
    expect(check(second, 'a', frame(TUNNEL_A), true, 1)).toBe('late');
    expect(check(second, 'a', frame(TUNNEL_B), true, 1)).toBe('allow');
  });

  it('remembers the newest 1,000 tunnels that were ended', async () => {
    const { checkAgentWsTunnelBudget: check, rememberTunnelOverLimit } = await import('./agentWsMessageBudget');
    for (let i = 0; i <= 1_000; i += 1) rememberTunnelOverLimit(`t-${i}`);
    expect(['t-0', 't-1', 't-1000'].map((id) => check({}, 'a', frame(id), true, 0))).toEqual(['allow', 'end', 'end']);
  });

  it.each([
    ['messages', 77, 10_000],
    ['bytes', 1024 * 512, 128],
  ])('gives all tunnels of a connection together twice one lane, in %s', async (_name, bytes, lane) => {
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const socket = {};
    const send = (id: string, n: number, now: number) => {
      const verdicts = new Set<string>();
      for (let i = 0; i < n; i += 1) verdicts.add(check(socket, 'a', frame(id, bytes), true, now));
      return [...verdicts];
    };
    expect(send(TUNNEL_A, lane, 0)).toEqual(['allow']);
    expect(send(TUNNEL_B, lane - 1, 0)).toEqual(['allow']);
    expect(send('third', 1, 0)).toEqual(['allow']); // the last that fits
    expect(send('third', 1, 0)).toEqual(['end']);
    // The total refills like two lanes, so the two go on, each at its full rate.
    const perSecond = lane === 10_000 ? 4_000 : 64;
    for (const now of [1000, 2000, 3000]) {
      expect(send(TUNNEL_A, perSecond, now)).toEqual(['allow']);
      expect(send(TUNNEL_B, perSecond, now)).toEqual(['allow']);
    }
    expect(send('fourth', 1, 3000)).toEqual(['end']); // and no faster than two
    // Another connection has a total of its own.
    expect(check({}, 'a', frame('fifth', bytes), true, 3000)).toBe('allow');
  });

  it.each(['0', '-5', 'many', '0.5', ''])('takes the defaults for the value "%s"', async (value) => {
    for (const name of ['MESSAGE_BUDGET_CAPACITY', 'MESSAGE_BUDGET_REFILL_PER_SECOND', 'BYTE_BUDGET_CAPACITY', 'BYTE_BUDGET_REFILL_PER_SECOND']) {
      process.env[`AGENT_WS_TUNNEL_${name}`] = value;
    }
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const burst = (id: string, bytes: number) => {
      const socket = {};
      const allowed = (now: number, atMost: number) => {
        let n = 0;
        while (n < atMost && check(socket, 'a', frame(id, bytes), true, now) === 'allow') n += 1;
        return n;
      };
      const full = bytes === 77 ? 10_000 : 128;
      return [allowed(0, full), allowed(1000, Infinity)];
    };
    expect(burst(TUNNEL_A, 77)).toEqual([10_000, 4_000]);
    expect(burst(TUNNEL_B, 1024 * 512)).toEqual([128, 64]);
  });

  it('ends the tunnel for a frame larger than the server takes, instead of leaving it out', async () => {
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const socket = {};
    expect(check(socket, 'a', frame(TUNNEL_A, 1_000_000), true, 0)).toBe('allow');
    expect(check(socket, 'a', frame(TUNNEL_A, 1_000_001), true, 0)).toBe('end');
  });

  it('forgets the lanes that are idle for a minute when another tunnel starts', async () => {
    const { checkAgentWsTunnelBudget: check } = await import('./agentWsMessageBudget');
    const socket = {};
    check(socket, 'a', frame(TUNNEL_A), true, 0);
    check(socket, 'a', frame(TUNNEL_B), true, 59_999);
    expect(check(socket, 'a', frame(TUNNEL_A), false, 59_999)).toBe('late'); // still known
    check(socket, 'a', frame('third-tunnel'), true, 60_000);
    expect(check(socket, 'a', frame(TUNNEL_A), false, 60_000)).toBe('allow'); // general traffic
  });

  it('leaves the numbers of the other lanes as they were', async () => {
    const { checkAgentWsMessageBudget } = await import('./agentWsMessageBudget');
    const measure = (kind: 'general' | 'command_result' | 'update_status') => {
      const socket = {};
      const allowed = (now: number) => {
        let n = 0;
        while (checkAgentWsMessageBudget(socket, 'a', now, kind) === 'allow') n += 1;
        return n;
      };
      const burst = allowed(0);
      const perSecond = allowed(1000);
      let dropsToClose = 1;
      while (checkAgentWsMessageBudget(socket, 'a', 1000, kind) === 'drop') dropsToClose += 1;
      return { burst, perSecond, dropsToClose: dropsToClose + 1 };
    };
    expect(measure('general')).toEqual({ burst: 300, perSecond: 60, dropsToClose: 200 });
    expect(measure('command_result')).toEqual({ burst: 600, perSecond: 120, dropsToClose: 200 });
    expect(measure('update_status')).toEqual({ burst: 300, perSecond: 60, dropsToClose: 200 });
  });
});
