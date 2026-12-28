/**
 * #14423 item 1 on two real API processes: the restart a patch install owes,
 * recorded by the per-device patch task, reaches an agent whose socket another
 * process holds. In this topology the task runs on the worker, which holds no
 * sockets, so every push it makes is relayed. Pushed inside the task's own
 * transaction, the relay refused it and the restart waited for a heartbeat;
 * the agent here never sends one.
 *
 * The install's result is written to its row directly, as the transport does
 * once its handler has run. Reported over the socket, the result would also
 * reach the result handler on api-2 (the deferred door): this file is about
 * the task's door, which records a device the handler leaves to it.
 */
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, openRedis, ownerOf, SimAgent, sleep, sql, stackSettled } from './stack';

const INSTALL_STDOUT = JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: true, results: [] });

describe('the restart the patch task owes reaches an agent on another process (#14423)', () => {
  let redis: Redis;
  let queue: Queue;
  let agent: SimAgent;

  beforeAll(async () => {
    redis = openRedis();
    // One client for both: BullMQ treats a client it is handed as shared, so `queue.close()` never quits it.
    queue = new Queue('patch-job-devices', { connection: redis });
    await stackSettled();
    const admin = await Admin.login(API_1);
    agent = await SimAgent.enroll(API_2, await admin.enrollmentKey(API_1));
    await agent.connect(API_2);
    await eventually('the api-2 lease', 5_000, () => ownerOf(redis, agent.agentId));
    sql(`UPDATE devices SET os_type = 'windows' WHERE id = '${agent.deviceId}'`);
  });

  afterAll(async () => {
    agent?.close();
    await queue?.close();
    await redis?.quit();
  });

  it('the task on the worker pushes the restart after recording the install, through the relay', async () => {
    const tag = randomUUID().slice(0, 8);
    // An auto-approved critical patch for this device only, and a running job that restarts always.
    const jobId = sql(`
      WITH d AS (SELECT id, org_id FROM devices WHERE id = '${agent.deviceId}'),
      o AS (SELECT o.id, o.partner_id FROM organizations o JOIN d ON d.org_id = o.id),
      ring AS (INSERT INTO patch_policies (partner_id, kind, name, deferral_days, auto_approve, category_rules, exclude_categories, app_rules)
               SELECT partner_id, 'ring', 'multi-api ring ${tag}', 0, '{"enabled":true,"severities":["critical"]}', '[]', '{}', '[]' FROM o RETURNING id),
      pol AS (INSERT INTO configuration_policies (org_id, name, status) SELECT id, 'multi-api patch ${tag}', 'active' FROM o RETURNING id),
      link AS (INSERT INTO config_policy_feature_links (config_policy_id, feature_type, feature_policy_id, inline_settings)
               SELECT pol.id, 'patch', ring.id, '{}' FROM pol, ring RETURNING id),
      settings AS (INSERT INTO config_policy_patch_settings (feature_link_id, sources) SELECT id, ARRAY['os'] FROM link RETURNING feature_link_id),
      assigned AS (INSERT INTO config_policy_assignments (config_policy_id, level, target_id, priority)
                   SELECT pol.id, 'device', d.id, 0 FROM pol, d RETURNING id),
      p AS (INSERT INTO patches (source, external_id, title, severity, category, release_date, requires_reboot)
            VALUES ('microsoft', 'KB${tag}', 'multi-api restart patch', 'critical', 'security', '2020-01-01', true) RETURNING id),
      dp AS (INSERT INTO device_patches (device_id, patch_id, org_id, status, reported_severity, reported_category)
             SELECT d.id, p.id, d.org_id, 'pending', 'critical', 'security' FROM d, p RETURNING patch_id),
      job AS (INSERT INTO patch_jobs (org_id, name, patches, targets, status, started_at, devices_total, devices_pending)
              SELECT d.org_id, 'multi-api restart ${tag}', jsonb_build_object('patchIds', jsonb_build_array(p.id)),
                     jsonb_build_object('deviceIds', jsonb_build_array(d.id), 'deployment', jsonb_build_object('rebootPolicy', 'always')),
                     'running', now(), 1, 1
              FROM d, p, settings, assigned, dp RETURNING id)
      SELECT id FROM job`);
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
    const orgId = sql(`SELECT org_id FROM devices WHERE id = '${agent.deviceId}'`);

    await queue.add('execute-patch-job-device',
      { type: 'execute-patch-job-device', patchJobId: jobId, deviceId: agent.deviceId, orgId },
      { jobId: `patch-job-device-${jobId}-${agent.deviceId}`, removeOnComplete: true, removeOnFail: 10 });

    const install = await eventually('the install at the agent', 20_000, async () =>
      agent.received.find((frame) => frame.type === 'install_patches'));
    sql(`UPDATE device_commands SET status = 'completed', completed_at = now(),
           result = '{"status":"completed","exitCode":0,"stdout":${JSON.stringify(INSTALL_STDOUT)}}'::jsonb
         WHERE id = '${install.id}'`);

    // The task polls every 5 s; then the restart is relayed from the worker to api-2.
    const restart = await eventually('the restart at the agent', 30_000, async () =>
      agent.received.find((frame) => frame.type === 'schedule_reboot'));
    expect(sql(`SELECT status || ' ' || (payload->>'patchJobId') FROM device_commands WHERE id = '${restart.id}'`))
      .toBe(`sent ${jobId}`);
    await sleep(1_500);
    expect(agent.received.filter((frame) => frame.type === 'schedule_reboot')).toHaveLength(1);
    expect(sql(`SELECT count(*) FROM device_commands WHERE device_id = '${agent.deviceId}' AND type = 'schedule_reboot'`)).toBe('1');
    // Still the same socket on api-2.
    expect(agent.connected).toBe(true);
  }, 90_000);
});
