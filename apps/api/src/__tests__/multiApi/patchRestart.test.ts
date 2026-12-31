/**
 * #14423 item 1 on two real API processes: the restart a patch install owes
 * reaches an agent whose socket api-2 holds. The agent never sends a heartbeat,
 * so a restart that was only written down for one never arrives.
 *
 * Two doors record an install, and each pushes the restart after its commit:
 *  - the agent's own result, on the process that holds its socket;
 *  - the patch scheduler's one-minute pass on the worker, for an install that an
 *    earlier version sent and whose task is gone. The worker holds no sockets,
 *    so this push is relayed.
 */
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Admin, API_1, API_2, eventually, openRedis, ownerOf, SimAgent, sleep, sql, stackSettled } from './stack';

const INSTALL_STDOUT = JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: true, results: [] });

describe('the restart a patch install owes reaches an agent on api-2 (#14423)', () => {
  let redis: Redis;
  let queue: Queue;
  let admin: Admin;
  const agents: SimAgent[] = [];

  beforeAll(async () => {
    redis = openRedis();
    // One client for both: BullMQ treats a client it is handed as shared, so `queue.close()` never quits it.
    queue = new Queue('patch-job-devices', { connection: redis });
    await stackSettled();
    admin = await Admin.login(API_1);
  });

  afterAll(async () => {
    for (const agent of agents) agent.close();
    await queue?.close();
    await redis?.quit();
  });

  /** A new agent on api-2 that has received the install of a running patch job which restarts always. */
  async function installSent(): Promise<{ agent: SimAgent; jobId: string; commandId: string }> {
    const agent = await SimAgent.enroll(API_2, await admin.enrollmentKey(API_1));
    agents.push(agent);
    await agent.connect(API_2);
    await eventually('the api-2 lease', 5_000, () => ownerOf(redis, agent.agentId));
    sql(`UPDATE devices SET os_type = 'windows' WHERE id = '${agent.deviceId}'`);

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
    return { agent, jobId, commandId: install.id };
  }

  /** The restart arrives once, on the same socket, and is the only one written down. */
  async function expectOneRestart(agent: SimAgent, jobId: string, withinMs: number): Promise<void> {
    const restart = await eventually('the restart at the agent', withinMs, async () =>
      agent.received.find((frame) => frame.type === 'schedule_reboot'));
    expect(sql(`SELECT status || ' ' || (payload->>'patchJobId') FROM device_commands WHERE id = '${restart.id}'`))
      .toBe(`sent ${jobId}`);
    await sleep(1_500);
    expect(agent.received.filter((frame) => frame.type === 'schedule_reboot')).toHaveLength(1);
    expect(sql(`SELECT count(*) FROM device_commands WHERE device_id = '${agent.deviceId}' AND type = 'schedule_reboot'`)).toBe('1');
    expect(agent.connected).toBe(true);
  }

  it('the result the agent reports on its socket is followed by the restart', async () => {
    const { agent, jobId, commandId } = await installSent();
    agent.complete(commandId, INSTALL_STDOUT);
    await expectOneRestart(agent, jobId, 10_000);
  }, 90_000);

  it('an install without rows, finished under an earlier version, is recorded by the worker and the restart relayed', async () => {
    const { agent, jobId, commandId } = await installSent();
    // As the earlier version left it: the result stands on the command, the job
    // still counts the device as pending, and no row of the device exists.
    sql(`BEGIN;
         DELETE FROM patch_job_results WHERE job_id = '${jobId}' AND device_id = '${agent.deviceId}';
         UPDATE patch_jobs SET devices_pending = 1, devices_queued = 0, started_at = now() - interval '3 minutes' WHERE id = '${jobId}';
         UPDATE device_commands SET status = 'completed', completed_at = now(),
           result = '{"status":"completed","exitCode":0,"stdout":${JSON.stringify(INSTALL_STDOUT)}}'::jsonb
         WHERE id = '${commandId}';
         COMMIT;`);
    // The pass runs once a minute.
    await expectOneRestart(agent, jobId, 100_000);
    expect(sql(`SELECT count(*) FROM patch_job_results WHERE job_id = '${jobId}' AND device_id = '${agent.deviceId}'`)).toBe('1');
  }, 180_000);
});
