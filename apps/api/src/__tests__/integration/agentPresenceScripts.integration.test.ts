/**
 * #13656 W2a review follow-up: the script models in
 * __tests__/helpers/agentPresenceModel.ts (which the exhaustive interleaving
 * check in services/agentPresenceModel.test.ts runs on) equal the real Lua
 * scripts on real Redis. Every combination of a small grid of states and
 * arguments, plus seeded random samples: same answer, same lease, same
 * displaced list.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentPresenceScripts.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { describe, expect, it } from 'vitest';

import { getRedis } from '../../services/redis';
import {
  agentPresenceDisplacedKey,
  clearAgentPresence,
  writeAgentPresenceFenced,
} from '../../services/agentPresence';
import {
  modelRelease,
  modelWrite,
  type ModelLeaseValue,
  type ModelRedis,
} from '../helpers/agentPresenceModel';

const RUN = randomUUID().slice(0, 8);
let n = 0;
const nextAgent = () => `agent-scripts-${RUN}-${(n += 1)}`;

/** A stored value: a lease, nothing, or one of two malformed shapes. */
type Stored = { lease: ModelLeaseValue; raw: string | null };

const LEASES: Stored[] = [
  { lease: null, raw: null },
  { lease: 'malformed', raw: '{not json' },
  { lease: 'malformed', raw: JSON.stringify({ instanceId: 'i-x', epoch: 5 }) }, // no token
  ...[
    { instanceId: 'i-1', connectionToken: 'tok-m', epoch: 5 },
    { instanceId: 'i-2', connectionToken: 'tok-a', epoch: 5 },
    { instanceId: 'i-2', connectionToken: 'tok-z', epoch: 5 },
    { instanceId: 'i-2', connectionToken: 'tok-o', epoch: 3 },
    { instanceId: 'i-2', connectionToken: 'tok-o', epoch: 8 },
    { instanceId: 'old-process', connectionToken: 'tok-legacy' }, // no epoch: 0
  ].map((lease) => ({ lease, raw: JSON.stringify(lease) })),
];
const DISPLACED: string[][] = [[], ['tok-m'], ['tok-o'], ['tok-m', 'tok-o']];
const WRITES = [
  { instanceId: 'i-1', connectionToken: 'tok-m', epoch: 5 },
  { instanceId: 'i-1', connectionToken: 'tok-m', epoch: 1 },
  { instanceId: 'i-1', connectionToken: 'tok-m', epoch: 9 },
  { instanceId: 'i-1', connectionToken: 'tok-m', epoch: 1_765_843_200_000_123 },
];
const RELEASES = ['tok-m', 'tok-o', 'tok-a'];

async function seed(agent: string, stored: Stored, displaced: string[]): Promise<void> {
  const redis = getRedis()!;
  if (stored.raw !== null) await redis.set(`agent-presence:${agent}`, stored.raw, 'PX', 60_000);
  if (displaced.length > 0) await redis.sadd(agentPresenceDisplacedKey(agent), ...displaced);
}

async function observe(agent: string): Promise<{ lease: ModelLeaseValue; displaced: string[] }> {
  const redis = getRedis()!;
  const raw = await redis.get(`agent-presence:${agent}`);
  let lease: ModelLeaseValue = null;
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      lease = typeof parsed.connectionToken === 'string' ? (parsed as unknown as ModelLeaseValue) : 'malformed';
    } catch {
      lease = 'malformed';
    }
  }
  return { lease, displaced: (await redis.smembers(agentPresenceDisplacedKey(agent))).sort() };
}

function modelState(stored: Stored, displaced: string[]): ModelRedis {
  return { lease: stored.lease === null || stored.lease === 'malformed' ? stored.lease : { ...stored.lease }, displaced: [...displaced].sort(), counter: null };
}

const RESULT_OF_WRITE: Record<string, string> = { created: 'created', refreshed: 'refreshed', superseded: 'superseded' };

describe('presence script models equal the Lua scripts', () => {
  it('WRITE_LEASE_LUA: every state × displaced list × write', async () => {
    let cases = 0;
    for (const stored of LEASES) {
      for (const displaced of DISPLACED) {
        for (const write of WRITES) {
          const agent = nextAgent();
          await seed(agent, stored, displaced);
          const real = await writeAgentPresenceFenced(agent, write);
          const model = modelState(stored, displaced);
          const expected = RESULT_OF_WRITE[modelWrite(model, write)];
          const label = JSON.stringify({ stored: stored.raw, displaced, write });
          expect(real, label).toBe(expected);
          const after = await observe(agent);
          expect(after.lease, label).toEqual(model.lease);
          expect(after.displaced, label).toEqual(model.displaced);
          cases += 1;
        }
      }
    }
    expect(cases).toBe(LEASES.length * DISPLACED.length * WRITES.length);
  }, 60_000);

  it('RELEASE_LEASE_LUA: every state × displaced list × releasing token', async () => {
    for (const stored of LEASES) {
      for (const displaced of DISPLACED) {
        for (const token of RELEASES) {
          const agent = nextAgent();
          await seed(agent, stored, displaced);
          const real = await clearAgentPresence(agent, token);
          const model = modelState(stored, displaced);
          const expected = modelRelease(model, token);
          const label = JSON.stringify({ stored: stored.raw, displaced, token });
          expect(real, label).toBe(expected);
          const after = await observe(agent);
          expect(after.lease, label).toEqual(model.lease);
          expect(after.displaced, label).toEqual(model.displaced);
        }
      }
    }
  }, 60_000);

  it('seeded random sequences of writes and releases from two tokens agree step by step', async () => {
    let state = 1;
    const rand = () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
    for (let run = 0; run < 25; run += 1) {
      const agent = nextAgent();
      const model: ModelRedis = { lease: null, displaced: [], counter: null };
      for (let step = 0; step < 12; step += 1) {
        const token = rand() < 0.5 ? 'tok-a' : 'tok-b';
        const label = `run ${run} step ${step} ${token}`;
        if (rand() < 0.7) {
          const write = { instanceId: 'i-1', connectionToken: token, epoch: 1 + Math.floor(rand() * 4) };
          expect(await writeAgentPresenceFenced(agent, write), label).toBe(RESULT_OF_WRITE[modelWrite(model, write)]);
        } else {
          expect(await clearAgentPresence(agent, token), label).toBe(modelRelease(model, token));
        }
        const after = await observe(agent);
        expect(after.lease, label).toEqual(model.lease);
        expect(after.displaced, label).toEqual(model.displaced);
      }
    }
  }, 60_000);
});
