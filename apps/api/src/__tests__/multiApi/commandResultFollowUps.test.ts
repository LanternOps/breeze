/**
 * #14401 (#13656 W2e) on two real API processes: a command that follows from a
 * command result reaches the agent when the result was posted to the process
 * that does not hold its socket. The agent here never sends a heartbeat, so a
 * follow-up the relay refused (as it does inside a DB context) never arrives.
 *
 * The third follow-up, the restart a patch install owes, is not here: the API
 * takes that result over the agent's own socket only, so the process that
 * handles it is the owner. commandResultFollowUps.integration.test.ts covers it.
 */
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, openRedis, ownerOf, SimAgent, sleep, sql, stackSettled } from './stack';

const SITES = [
  {
    name: 'an applied audit policy baseline is followed by the collection',
    type: 'apply_audit_policy_baseline', payload: { settings: {} }, stdout: '{}',
    followUp: 'collect_audit_policy',
  },
  {
    name: 'a filesystem baseline with directories left is followed by the next scan',
    type: 'filesystem_analysis', payload: { path: '/', scanMode: 'baseline', trigger: 'on_demand', autoContinue: true, resumeAttempt: 0 },
    stdout: JSON.stringify({ path: '/', partial: true, summary: { filesScanned: 1 }, checkpoint: { pendingDirs: [{ path: '/var', depth: 1 }] } }),
    followUp: 'filesystem_analysis',
  },
];

describe('a result posted to the non-owner process delivers its follow-up to the agent on the owner (#14401)', () => {
  let redis: Redis;
  let admin: Admin;
  let agent: SimAgent;
  let owner: string;

  beforeAll(async () => {
    redis = openRedis();
    await stackSettled();
    admin = await Admin.login(API_1);
    agent = await SimAgent.enroll(API_2, await admin.enrollmentKey(API_1));
    await agent.connect(API_2);
    const onApi1 = await SimAgent.enroll(API_1, await admin.enrollmentKey(API_1));
    await onApi1.connect(API_1);
    const [mine, other] = await Promise.all([
      eventually('the api-2 lease', 5_000, () => ownerOf(redis, agent.agentId)),
      eventually('the api-1 lease', 5_000, () => ownerOf(redis, onApi1.agentId)),
    ]);
    onApi1.close();
    expect(mine).not.toBe(other);
    owner = mine;
  });

  afterAll(async () => {
    agent?.close();
    await redis?.quit();
  });

  it.each(SITES)('$name', async ({ type, payload, stdout, followUp }) => {
    const commandId = randomUUID();
    sql(`INSERT INTO device_commands (id, device_id, type, payload, status, target_role, executed_at)
         VALUES ('${commandId}', '${agent.deviceId}', '${type}', '${JSON.stringify(payload)}', 'sent', 'agent', now())`);
    const before = agent.received.length;

    expect(await agent.postResult(API_1, commandId, { status: 'completed', exitCode: 0, stdout })).toEqual({ success: true });

    const frame = await eventually(`the ${followUp} at the agent`, 10_000, async () => agent.received[before]);
    expect(frame.type).toBe(followUp);
    expect(frame.id).not.toBe(commandId);
    await sleep(1_000);
    expect(agent.received.slice(before)).toHaveLength(1);
    expect(await admin.command(API_1, agent.deviceId, frame.id)).toMatchObject({ type: followUp, status: 'sent' });
    expect(await admin.command(API_1, agent.deviceId, commandId)).toMatchObject({ status: 'completed' });
    // Still the same socket on api-2: nothing moved the agent to api-1.
    expect(agent.connected).toBe(true);
    expect(await ownerOf(redis, agent.agentId)).toBe(owner);
  }, 60_000);
});
