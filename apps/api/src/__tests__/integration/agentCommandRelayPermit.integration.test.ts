/**
 * The permit scripts on a real Redis (#15336, services/agentCommandRelayPermit.ts):
 * of the owner taking a relay's permit and its caller withdrawing it, at most
 * one ever succeeds. What the caller and the owner do with the answer is
 * agentCommandRelayWithdraw.integration.test.ts.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/agentCommandRelayPermit.integration.test.ts
 */
import './setup';

import { randomUUID } from 'crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  claimRelaySend,
  earlierRelaySend,
  markRelaySendComplete,
  pollRelayAck,
  releaseRelaySendClaim,
  RELAY_TRANSPORT_DEADLINE_MS,
  writeRelayAckPayload,
} from '../../services/agentCommandRelay';
import {
  openRelayPermit,
  relayPermitKey,
  RELAY_PERMIT_TTL_MS,
  withdrawRelayPermit,
  type RelayPermit,
} from '../../services/agentCommandRelayPermit';
import { encodeInstanceRecord, instanceOwnerKey } from '../../services/instanceRegistry';
import { closeRedis, getRedis } from '../../services/redis';
import { SERVER_FEATURES } from '../../services/serverFeatureNames';

const OWNER = randomUUID();
const AGENT = `agent-permit-${randomUUID().slice(0, 8)}`;
/** What a restarted server, or a replica that took over, calls itself. */
const OTHER_RUN = 'f'.repeat(40);

const redis = () => getRedis()!;
const claimKeyOf = (commandId: string) => `agent-relay-claim:${AGENT}:${commandId}`;
const stateOf = (permit: RelayPermit) => redis().get(relayPermitKey(permit.relayId));
const setOwner = (value: string) => redis().set(instanceOwnerKey(OWNER), value, 'PX', 60_000);

async function opened(): Promise<RelayPermit> {
  const permit = await openRelayPermit(randomUUID(), OWNER);
  expect(permit).not.toBeNull();
  return permit!;
}

beforeEach(() => setOwner(encodeInstanceRecord('token')));
afterAll(() => closeRedis());

describe('opening a permit', () => {
  it('reads a record that names features', async () => {
    const record = JSON.parse(encodeInstanceRecord('token')) as Record<string, unknown>;
    expect(record.features).toEqual([...SERVER_FEATURES]);
    expect(SERVER_FEATURES).toContain('policy_window');
    await opened();
    await setOwner(JSON.stringify({ ...record, features: ['invented_feature'] }));
    await opened();
  });

  it('names the run of this Redis server and outlives the caller\'s wait', async () => {
    const permit = await opened();
    expect(await redis().info('server')).toContain(`run_id:${permit.serverRunId}`);
    expect(await stateOf(permit)).toBe('open');
    const ttl = await redis().pttl(relayPermitKey(permit.relayId));
    expect(ttl).toBeGreaterThan(RELAY_TRANSPORT_DEADLINE_MS);
    expect(ttl).toBeLessThanOrEqual(RELAY_PERMIT_TTL_MS);
  });

  it.each([
    ['has no registry record', null],
    ['is of a build that wrote a bare token', 'not-json'],
    ['is of a build whose token happens to be JSON', '17'],
    ['is of the previous release', JSON.stringify({ v: 1, token: 't', instanceId: OWNER, role: 'api' })],
    ['says something else', JSON.stringify({ v: 1, relayPermit: 'true' })],
    ['has a JSON null', 'null'],
  ])('none is opened for an owner that %s', async (_label, record) => {
    if (record === null) await redis().del(instanceOwnerKey(OWNER));
    else await setOwner(record);
    const relayId = randomUUID();
    expect(await openRelayPermit(relayId, OWNER)).toBeNull();
    expect(await redis().exists(relayPermitKey(relayId))).toBe(0);
  });
});

describe('taking and withdrawing', () => {
  it('taken: the claim is held, and it can no longer be withdrawn', async () => {
    const permit = await opened();
    const commandId = randomUUID();
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe('claimed');
    expect(await stateOf(permit)).toBe('taken');
    // ioredis repeats a script whose reply was lost: that run may not write.
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe('in-flight');
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(false);
    // Nor once the claim was given back or has expired.
    await redis().del(claimKeyOf(commandId));
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(false);
  });

  it('withdrawn: it can no longer be taken, no claim is left behind, and withdrawing again says the same', async () => {
    const permit = await opened();
    const commandId = randomUUID();
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(true);
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe('no-permit');
    expect(await redis().exists(claimKeyOf(commandId))).toBe(0);
    // ioredis repeats a script whose reply was lost.
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(true);
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe('no-permit');
  });

  it('a permit that is gone (expired, evicted, flushed) can be neither taken nor withdrawn', async () => {
    const permit = await opened();
    const commandId = randomUUID();
    await redis().del(relayPermitKey(permit.relayId));
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(false);
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe('no-permit');
  });

  it('a permit another run of the server opened can be neither taken nor withdrawn, though it is still open', async () => {
    const permit = { ...await opened(), serverRunId: OTHER_RUN };
    const commandId = randomUUID();
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(false);
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe('no-permit');
    expect(await stateOf(permit)).toBe('open');
    expect(await redis().exists(claimKeyOf(commandId))).toBe(0);
  });

  it.each(['claimed', 'sent'])('it is not withdrawn while another relay of the command left "%s"', async (left) => {
    const permit = await opened();
    const commandId = randomUUID();
    if (left === 'sent') await markRelaySendComplete(AGENT, commandId);
    else expect(await claimRelaySend(AGENT, commandId)).toBe('claimed');
    expect(await withdrawRelayPermit(permit, claimKeyOf(commandId))).toBe(false);
    // The owner's answer is the claim's, and the permit is left alone.
    expect(await claimRelaySend(AGENT, commandId, permit)).toBe(left === 'sent' ? 'already-sent' : 'in-flight');
    expect(await stateOf(permit)).toBe('open');
  });

  it('a job without a permit is claimed as before', async () => {
    const commandId = randomUUID();
    expect(await claimRelaySend(AGENT, commandId)).toBe('claimed');
    expect(await claimRelaySend(AGENT, commandId)).toBe('in-flight');
    await markRelaySendComplete(AGENT, commandId);
    expect(await claimRelaySend(AGENT, commandId)).toBe('already-sent');
  });

  it('at the same moment, from two connections, exactly one of them succeeds', async () => {
    // The caller is another process: a fresh module graph has its own client.
    vi.resetModules();
    const caller = await import('../../services/agentCommandRelayPermit');
    const callerRedis = await import('../../services/redis');
    expect(callerRedis.getRedis()).not.toBe(getRedis());
    let taken = 0;
    let withdrawn = 0;
    try {
      for (let round = 0; round < 400; round += 1) {
        const permit = await opened();
        const commandId = randomUUID();
        // One of them a round trip behind the other, by turns, or neither.
        const [claim, done] = await Promise.all([
          Promise.resolve(round % 3 === 0 ? redis().ping() : null).then(() => claimRelaySend(AGENT, commandId, permit)),
          Promise.resolve(round % 3 === 1 ? redis().ping() : null).then(() => caller.withdrawRelayPermit(permit, claimKeyOf(commandId))),
        ]);
        expect([claim === 'claimed', done].filter(Boolean)).toHaveLength(1);
        if (done) withdrawn += 1;
        else taken += 1;
      }
    } finally {
      await callerRedis.closeRedis();
    }
    expect(taken).toBeGreaterThan(20);
    expect(withdrawn).toBeGreaterThan(20);
  }, 30_000);
});

describe('a job that runs again (#15350)', () => {
  it('sees how far its first run came', async () => {
    const permit = await opened();
    const command = randomUUID();
    const earlier = () => earlierRelaySend(AGENT, command, permit.relayId);
    expect(await earlier()).toBe('no');
    expect(await claimRelaySend(AGENT, command, permit)).toBe('claimed');
    expect(await earlier()).toBe('unknown');
    await markRelaySendComplete(AGENT, command);
    expect(await earlier()).toBe('sent');
    // The claim was given back or is over: the permit still says that a run got this far.
    const other = await opened();
    const second = randomUUID();
    await claimRelaySend(AGENT, second, other);
    await releaseRelaySendClaim(AGENT, second);
    expect(await earlierRelaySend(AGENT, second, other.relayId)).toBe('unknown');
  });

  it('cannot replace the first answer', async () => {
    const relayId = randomUUID();
    await writeRelayAckPayload(relayId, { status: 'sent', via: 'relay' });
    await writeRelayAckPayload(relayId, { status: 'expired' });
    expect(await pollRelayAck(relayId, 0)).toEqual({ status: 'sent', via: 'relay' });
    expect(JSON.parse((await redis().get(`agent-relay-ack:${relayId}`))!)).toEqual({ status: 'sent', via: 'relay' });
  });
});
