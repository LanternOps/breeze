/**
 * The agent socket presence lifecycle (#13656 W2a) under every interleaving of
 * its Redis commands, database statements and socket events, within the bounds
 * each case names. The lifecycle code is the real one; what is simulated, and
 * what is not covered, is stated in __tests__/helpers/agentPresenceExplorer.ts.
 *
 * Rules checked:
 *  - always: a live socket the lease names is the one its process routes to;
 *  - always: no socket is superseded by one accepted before it;
 *  - always, without a fault: no close writes offline over the newest
 *    socket's online write while that socket is live (a later repair would not take its alerts back);
 *  - at rest, without a fault: a live newest socket has an online device, and
 *    when every socket has closed the device is offline;
 *  - at rest, after any faults and then two healthy pong rounds: exactly one
 *    socket is left, the newest, the lease names it and the device is online.
 * Three documented windows are excused and nothing else: an epoch derived by a
 * lease write that was itself delayed past a later accept, an online UPDATE
 * that outlives a later socket's whole life on another process, and a close
 * whose confirming release got no answer from Redis (it writes offline, as
 * closes did before presence leases; the agent's next heartbeat, not
 * simulated, writes the device online again).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { explore, walk, type ExploreOptions, type ExploreResult } from '../__tests__/helpers/agentPresenceExplorer';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const violations = (result: ExploreResult) =>
  [...result.violations].map(([rule, path]) => `${rule}: ${path.join(' | ')}`);

describe('agent socket presence: every interleaving', () => {
  it.each<[string, ExploreOptions, number]>([
    ['one socket, one pong, one fault', { processes: [0], pongs: 1, faults: 1 }, 10_000],
    ['one process: two sockets from their accept on', { processes: [0, 0], pongs: 0, faults: 0, errors: true, evict: true }, 10_000],
    ['one process: a reconnect over an established socket, one fault', { processes: [0, 0], pongs: 0, faults: 1, established: true }, 20_000],
    ['two processes: two sockets from their accept on', { processes: [0, 1], pongs: 0, faults: 0 }, 40_000],
    ['two processes: a reconnect over an established socket, errors and evictions', { processes: [0, 1], pongs: 0, faults: 0, established: true, errors: true, evict: true }, 30_000],
    ['two processes: a reconnect over an established socket, one fault', { processes: [0, 1], pongs: 0, faults: 1, established: true }, 50_000],
  ])('%s', async (_name, options, atLeast) => {
    const result = await explore(options);
    expect(violations(result)).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.states).toBeGreaterThan(atLeast);
  }, 120_000);

  it.each<[string, ExploreOptions]>([
    ['one process, three faults, three pongs', { processes: [0, 0], pongs: 3, faults: 3, errors: true, evict: true }],
    ['two processes, three faults, three pongs', { processes: [0, 1], pongs: 3, faults: 3, errors: true, evict: true }],
    ['three sockets over two processes', { processes: [0, 1, 0], pongs: 2, faults: 2, errors: true, evict: true }],
    ['three sockets on one process', { processes: [0, 0, 0], pongs: 2, faults: 2, errors: true, evict: true }],
    ['three sockets over three processes', { processes: [0, 1, 2], pongs: 2, faults: 2, errors: true, evict: true }],
  ])('random walks beyond those bounds: %s', async (_name, options) => {
    expect(violations(await walk(options, 60_000, 14_274))).toEqual([]);
  }, 120_000);
});

describe('the explorer sees a broken rule', () => {
  const reconnect = (processes: number[], faults: number, sabotage: NonNullable<ExploreOptions['sabotage']>) =>
    explore({ processes, pongs: 0, faults, established: true, sabotage });

  it('epochs from per-process wall clocks: the newer socket loses', async () => {
    const result = await reconnect([0, 1], 0, 'local-clocks');
    expect([...result.violations.keys()]).toContain('a socket was superseded by one accepted before it');
  });

  it.each(['no-row-version', 'no-lease-wait', 'release-ignores-order'] as const)(
    '%s: a close writes offline over a live device without any fault', async (sabotage) => {
      const result = await reconnect([0, 1], 0, sabotage);
      expect([...result.violations.keys()]).toContain('a close wrote offline over the newest live socket, without any fault');
    });

  it('no lease creation id: after a Redis flush the repair is never owed', async () => {
    const result = await reconnect([0, 1], 1, 'no-creation-id');
    expect([...result.violations.keys()]).toContain('a live socket and an offline device after two pong rounds');
  }, 60_000);

  it('a close that ignores a replaced socket\'s running online write leaves the device online', async () => {
    const result = await explore({ processes: [0, 0], pongs: 0, faults: 0, sabotage: 'no-wait-for-replaced-writes' });
    expect([...result.violations.keys()]).toContain('every socket is closed and the device is still online, without any fault');
  }, 60_000);
});
