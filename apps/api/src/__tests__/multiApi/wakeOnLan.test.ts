/**
 * #14332 items 1 and 2 on two real API processes: Wake-on-LAN through the
 * process that does not hold the relay agent's socket.
 *
 *   - The relay agent is connected to api-2: a wake through api-1 reaches it
 *     once, and its result moves the attempt to `sent`.
 *   - The relay agent is online in the database but connected nowhere: the
 *     wake through api-1 answers that it is queued, the attempt stays open,
 *     and the command can be claimed only until the attempt's deadline (the
 *     one the attempt sweep closes it at). The relay's next heartbeat, to
 *     either process, takes it.
 *
 * Item 1 (the answer "another API process is known" read once, while the wake
 * is prepared) cannot be forced here: it needs the registry refresh to fail
 * between preparation and delivery. wakeAttempts.integration.test.ts covers it;
 * this file holds the invariant it protects: an attempt left open exactly
 * while its command can still be delivered.
 */
import { randomInt, randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, openRedis, ownerOf, SimAgent, sql, stackSettled } from './stack';

describe('Wake-on-LAN through the process that does not hold the relay (#14332)', () => {
  let redis: Redis;
  let admin: Admin;
  let relay: SimAgent;
  const targets: SimAgent[] = [];
  const subnet = `10.${randomInt(1, 255)}.${randomInt(0, 255)}`;

  const wake = (deviceId: string) => admin.request(API_1, 'POST', `/devices/${deviceId}/commands`, { type: 'wake' });

  beforeAll(async () => {
    redis = openRedis();
    await stackSettled();
    admin = await Admin.login(API_1);
    const key = await admin.enrollmentKey(API_1);
    relay = await SimAgent.enroll(API_2, key);
    await relay.connect(API_2);
    await eventually('the relay\'s api-2 lease', 5_000, () => ownerOf(redis, relay.agentId));
    for (let i = 0; i < 2; i += 1) targets.push(await SimAgent.enroll(API_1, key));

    // Each target is offline with one wakeable MAC on the relay's /24; the relay has an address there.
    for (const [i, target] of targets.entries()) {
      const mac = `02:00:00:${randomInt(0, 255).toString(16).padStart(2, '0')}:${randomInt(0, 255).toString(16).padStart(2, '0')}:${(i + 1).toString(16).padStart(2, '0')}`;
      sql(`UPDATE devices SET status = 'offline', last_seen_at = NULL WHERE id = '${target.deviceId}'`);
      sql(`INSERT INTO device_network (device_id, org_id, interface_name, mac_address, is_primary)
           SELECT id, org_id, 'eth0', '${mac}', true FROM devices WHERE id = '${target.deviceId}'`);
      sql(`INSERT INTO device_ip_history (device_id, org_id, interface_name, ip_address, ip_type, is_active, subnet_mask, mac_address)
           SELECT id, org_id, 'eth0', '${subnet}.${20 + i}', 'ipv4', true, '255.255.255.0', '${mac}' FROM devices WHERE id = '${target.deviceId}'`);
    }
    sql(`INSERT INTO device_ip_history (device_id, org_id, interface_name, ip_address, ip_type, is_active, subnet_mask)
         SELECT id, org_id, 'eth0', '${subnet}.9', 'ipv4', true, '255.255.255.0' FROM devices WHERE id = '${relay.deviceId}'`);
  });

  afterAll(async () => {
    relay?.close();
    await redis?.quit();
  });

  /** The open attempt of the target and its command, as one row. */
  const attemptAndCommand = (deviceId: string) => sql(`
    SELECT a.outcome || ' ' || c.status || ' ' || coalesce((c.deliver_by = a.deadline_at)::text, 'no-deliver-by')
           || ' ' || coalesce((c.submitted_org_id = a.org_id)::text, 'no-submitting-org') || ' ' || c.id
    FROM device_wake_attempts a JOIN device_commands c ON c.id = a.device_command_id
    WHERE a.device_id = '${deviceId}' AND a.outcome IN ('pending', 'sent')`);

  it('a relay connected to api-2 is reached through api-1 once, and its result moves the attempt to sent', async () => {
    const target = targets[0]!;
    const before = relay.received.length;
    // api-1 admits a relay connected elsewhere only once it has seen api-2 in
    // the registry for the 40 s grace (services/instanceRegistry.ts).
    const answered = await eventually('a wake sent through api-1', 90_000, async () => {
      const res = await wake(target.deviceId);
      const body = await res.json() as { id?: string; code?: string; delivery?: string };
      if (res.status === 202) return body;
      expect(body.code).toBe('NO_RELAY');
      return undefined;
    });
    expect(answered.delivery).toBeUndefined();
    const frame = await eventually('the wake at the relay', 10_000, async () => relay.received[before]);
    expect(frame).toEqual({ id: answered.id, type: 'wake_on_lan' });
    relay.complete(frame.id, JSON.stringify({ packetsSent: 2 }));
    await eventually('the attempt marked sent', 10_000, async () =>
      sql(`SELECT outcome FROM device_wake_attempts WHERE device_id = '${target.deviceId}' AND outcome = 'sent'`) || undefined);
    expect(relay.received.slice(before)).toHaveLength(1);
  }, 120_000);

  it('a relay connected nowhere: queued, the attempt open, the command claimable until the attempt\'s deadline, then a heartbeat takes it', async () => {
    const target = targets[1]!;
    relay.close();
    await eventually('the relay\'s lease released', 10_000, async () => (await ownerOf(redis, relay.agentId)) === undefined || undefined);
    // Online in the database, as a device is between a dropped socket and its
    // offline sweep. The close handler can still mark it offline after this
    // write, and the wake then finds no relay: set it again and retry.
    const answer = await eventually('a wake answered queued through api-1', 20_000, async () => {
      sql(`UPDATE devices SET status = 'online' WHERE id = '${relay.deviceId}'`);
      const res = await wake(target.deviceId);
      const body = await res.json() as { code?: string; error?: string };
      if (body.code === 'NO_RELAY') return undefined;
      return { status: res.status, body };
    });
    expect(answer).toMatchObject({ status: 412, body: { code: 'WS_SEND_FAILED', error: expect.stringContaining('next check-in') } });

    const [outcome, status, deadlineAligned, orgStamped, commandId] = attemptAndCommand(target.deviceId).split(' ');
    expect({ outcome, status, deadlineAligned, orgStamped }).toEqual({
      outcome: 'pending', status: 'pending', deadlineAligned: 'true', orgStamped: 'true',
    });

    const before = relay.received.length;
    await relay.heartbeat(API_1);
    expect(relay.received.slice(before)).toEqual([{ id: commandId, type: 'wake_on_lan' }]);
    expect(attemptAndCommand(target.deviceId).split(' ').slice(0, 2)).toEqual(['pending', 'sent']);
  }, 60_000);
});
