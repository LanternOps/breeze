/**
 * The consumers a review-change 409 lists are the ones the caller could read
 * through each consumer's own API (#13824 A3a, contract C7), through
 * `PATCH /groups/:id`, the legacy `PATCH /devices/groups/:id` and the
 * assistant's `manage_groups update`, against real Postgres as `breeze_app`.
 *
 * A configuration policy is read with `devices:read` and the policy read rule;
 * automations and flows with `automations:read`; an automation by a
 * site-restricted caller only through the automations API's own target check,
 * which the save does not run, so it is not listed. A consumer the caller may
 * not read is counted by kind and never named.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

import { db, withSystemDbAccessContext } from '../../db';
import { configPolicyAssignments, configurationPolicies, organizationUsers } from '../../db/schema';
import { groupRoutes } from '../../routes/groups';
import { groupsRoutes as legacyGroupRoutes } from '../../routes/devices/groups';
import { clearPermissionCache } from '../../services/permissions';
import { setupTestEnvironment } from './db-utils';
import { HAS_DB, WEB_RULE, WINDOWS_RULE, call, confirmReview, mfaToken, runTool, seedDevice, toolAuth, unique, type Fixture } from './deviceGroupSaveFixtures';
import { seedEnabledFlow } from './helpers/flowSeed';
import { getTestDb } from './setup';

const runDb = it.runIf(HAS_DB);

type Grant = { resource: string; action: string };
const DEVICES_READ = { resource: 'devices', action: 'read' };
const DEVICES_WRITE = { resource: 'devices', action: 'write' };
const AUTOMATIONS_READ = { resource: 'automations', action: 'read' };

async function setupWith(rolePermissions: Grant[]): Promise<Fixture> {
  const env = await setupTestEnvironment({ rolePermissions });
  const app = new Hono();
  app.route('/groups', groupRoutes);
  app.route('/devices', legacyGroupRoutes);
  const web1 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const web2 = await seedDevice(env.organization.id, env.site.id, `web-${randomUUID().slice(0, 6)}`);
  const db1 = await seedDevice(env.organization.id, env.site.id, `db-${randomUUID().slice(0, 6)}`);
  return { env, token: await mfaToken(env), auth: toolAuth(env), app, web1, web2, db1 };
}

/**
 * A reviewed group in the caller's site with one consumer of each kind: an org
 * policy assigned to it, an automation whose target names it and an enabled
 * flow whose publication names it.
 */
async function reviewedGroupWithConsumers(f: Fixture) {
  const orgId = f.env.organization.id;
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}::uuid, ${f.env.site.id}::uuid, ${unique('g')}, 'dynamic', ${JSON.stringify(WEB_RULE)}::jsonb, '{hostname}'::text[])
    RETURNING id
  `);
  const groupId = row!.id;
  const policyName = unique('Policy');
  const [policy] = await withSystemDbAccessContext(() => db.insert(configurationPolicies).values({ orgId, name: policyName, status: 'active' }).returning());
  await withSystemDbAccessContext(() => db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'device_group', targetId: groupId, priority: 0 }));
  const automationId = randomUUID();
  const automationName = unique('Automation');
  await getTestDb().execute(sql`
    INSERT INTO automations (id, org_id, name, trigger, conditions, actions)
    VALUES (${automationId}::uuid, ${orgId}::uuid, ${automationName}, '{"type":"manual"}'::jsonb,
            ${JSON.stringify({ type: 'groups', groupIds: [groupId] })}::jsonb, '[]'::jsonb)
  `);
  const flowName = unique('Flow');
  const { flowId } = await seedEnabledFlow({
    partnerId: f.env.partner.id, orgId, delegatorUserId: f.env.user.id, pins: [],
    definition: { name: flowName, target: { kind: 'groups', groupIds: [groupId] } },
  });
  return {
    groupId,
    policy: { kind: 'policy_assignment', id: policy!.id, name: policyName, orgId },
    automation: { kind: 'automation', id: automationId, name: automationName, orgId },
    flow: { kind: 'flow', id: flowId, name: flowName, orgId },
  };
}

type Seeded = Awaited<ReturnType<typeof reviewedGroupWithConsumers>>;

function effectOf(
  body: any,
  code: string = ERROR_CODES.GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED,
): { consumers: unknown[]; consumersTotal: number; consumersHidden?: Record<string, number> } {
  expect(body.code, JSON.stringify(body)).toBe(code);
  expect(body.changes).toHaveLength(1);
  // The consumer fields of the effect, as sent (an absent field stays absent).
  return Object.fromEntries(Object.entries(body.changes[0].effect).filter(([key]) => key.startsWith('consumers'))) as never;
}

function expectNotNamed(body: unknown, ...consumers: Array<{ id: string; name: string }>): void {
  const text = JSON.stringify(body);
  for (const consumer of consumers) {
    expect(text).not.toContain(consumer.id);
    expect(text).not.toContain(consumer.name);
  }
}

/** Leaves review: the 409 lists the group's consumers. */
const exitPatch = { filterConditions: WINDOWS_RULE };

describe('the consumers a review change lists follow the caller\'s read grants', () => {
  runDb('devices:write and devices:read without automations:read: the policy is named, automations and flows are only counted', async () => {
    const f = await setupWith([DEVICES_READ, DEVICES_WRITE]);
    const s = await reviewedGroupWithConsumers(f);
    // The legacy route takes no rule; a change to static leaves review the same way.
    for (const [path, patch] of [[`/groups/${s.groupId}`, exitPatch], [`/devices/groups/${s.groupId}`, { type: 'static' }]] as const) {
      const res = await call(f, 'PATCH', path, patch);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(effectOf(res.body)).toEqual({ consumers: [s.policy], consumersTotal: 3, consumersHidden: { automation: 1, flow: 1 } });
      expectNotNamed(res.body, s.automation, s.flow);
    }
  }, 60_000);

  runDb('devices:write alone: no consumer is named, each kind is counted', async () => {
    const f = await setupWith([DEVICES_WRITE]);
    const s = await reviewedGroupWithConsumers(f);
    const res = await call(f, 'PATCH', `/groups/${s.groupId}`, exitPatch);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(effectOf(res.body)).toEqual({ consumers: [], consumersTotal: 3, consumersHidden: { automation: 1, flow: 1, policy_assignment: 1 } });
    expectNotNamed(res.body, s.policy, s.automation, s.flow);
  }, 60_000);

  runDb('devices:write and automations:read without devices:read: automations and flows are named, the policy is counted', async () => {
    const f = await setupWith([DEVICES_WRITE, AUTOMATIONS_READ]);
    const s = await reviewedGroupWithConsumers(f);
    const res = await call(f, 'PATCH', `/groups/${s.groupId}`, exitPatch);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(effectOf(res.body)).toEqual({ consumers: [s.automation, s.flow], consumersTotal: 3, consumersHidden: { policy_assignment: 1 } });
    expectNotNamed(res.body, s.policy);
  }, 60_000);

  runDb('every read grant: every consumer is named and none is hidden', async () => {
    const f = await setupWith([DEVICES_READ, DEVICES_WRITE, AUTOMATIONS_READ]);
    const s = await reviewedGroupWithConsumers(f);
    const res = await call(f, 'PATCH', `/groups/${s.groupId}`, exitPatch);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(effectOf(res.body)).toEqual({ consumers: [s.automation, s.flow, s.policy], consumersTotal: 3 });

    // The confirmed save still goes through.
    const saved = await call(f, 'PATCH', `/groups/${s.groupId}`, { ...exitPatch, confirmReviewChange: await confirmReview([s.groupId], 'exit') });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }, 60_000);

  runDb('a site-restricted caller with every read grant: policies and flows are named, automations are only counted', async () => {
    const f = await setupWith([DEVICES_READ, DEVICES_WRITE, AUTOMATIONS_READ]);
    const s = await reviewedGroupWithConsumers(f);
    await getTestDb().update(organizationUsers).set({ siteIds: [f.env.site.id] }).where(and(
      eq(organizationUsers.userId, f.env.user.id),
      eq(organizationUsers.orgId, f.env.organization.id),
    ));
    await clearPermissionCache(f.env.user.id);

    const res = await call(f, 'PATCH', `/groups/${s.groupId}`, exitPatch);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(effectOf(res.body)).toEqual({ consumers: [s.flow, s.policy], consumersTotal: 3, consumersHidden: { automation: 1 } });
    expectNotNamed(res.body, s.automation);
  }, 60_000);

  // The assistant may not leave review (#13824 A5): it answers REVIEW_EXIT_REQUIRES_PERSON with the listed changes.
  runDb('the assistant\'s manage_groups update follows the same grants', async () => {
    const f = await setupWith([DEVICES_READ, DEVICES_WRITE]);
    const s = await reviewedGroupWithConsumers(f);
    const res = await runTool(f.auth, { action: 'update', groupId: s.groupId, filterConditions: WINDOWS_RULE });
    expect(effectOf(res, ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON)).toEqual({ consumers: [s.policy], consumersTotal: 3, consumersHidden: { automation: 1, flow: 1 } });
    expectNotNamed(res, s.automation, s.flow);

    const full = await setupWith([DEVICES_READ, DEVICES_WRITE, AUTOMATIONS_READ]);
    const t = await reviewedGroupWithConsumers(full);
    const named = await runTool(full.auth, { action: 'update', groupId: t.groupId, filterConditions: WINDOWS_RULE });
    expect(effectOf(named, ERROR_CODES.REVIEW_EXIT_REQUIRES_PERSON)).toEqual({ consumers: [t.automation, t.flow, t.policy], consumersTotal: 3 });
  }, 60_000);
});
