import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { aiAgents, aiOperatorOperations, aiOperatorTasks, devices, organizationUsers } from '../../db/schema';
import { aiOperatorTasksRoutes } from '../../routes/aiOperatorTasks';
import { tabCountsRoutes } from '../../routes/devices/tabCounts';
import { deleteDeviceCascade } from '../../services/deviceDeletion';
import { clearPermissionCache } from '../../services/permissions';
import { createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * Real-Postgres proof for W07 (#5205, #5212) of two contracts a mocked
 * Drizzle client cannot evaluate:
 *  1. Cross-org task reads 404 as `breeze_app` — the RLS policy on
 *     `ai_operator_tasks` (2026-10-14-100000-ai-operator-thin-slice.sql) is
 *     the real boundary; the route's `auth.orgCondition` predicate is
 *     defence-in-depth.
 *  2. Site restriction is genuinely NEW app-layer behaviour (baseline §9.5 —
 *     `GET /ai/agents/runs` has no site gate at all): a task whose device
 *     sits outside the caller's `allowedSiteIds`, or that has no device, must
 *     404 on detail and be omitted from the list, same posture as
 *     `policyComplianceSiteScope.integration.test.ts`'s "site axis is
 *     app-layer only" proof for automation-policy compliance.
 */
const runDb = it.runIf(!!process.env.DATABASE_URL);

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
};

function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/ai/operator', aiOperatorTasksRoutes);
  return app;
}

async function get(env: TestEnvironment, path: string) {
  const response = await buildApp().request(`/api/v1/ai/operator${path}`, {
    headers: { Authorization: `Bearer ${env.token}` },
  });
  const text = await response.text();
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body: body as any };
}

async function restrictUserToSites(env: TestEnvironment, siteIds: string[]) {
  await withSystemDbAccessContext(async () => {
    await db
      .update(organizationUsers)
      .set({ siteIds })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  });
  await clearPermissionCache(env.user.id);
}

async function insertAgent(orgId: string, createdBy: string): Promise<string> {
  const [agent] = await withDbAccessContext(SYSTEM_CTX, () =>
    db.insert(aiAgents).values({ orgId, partnerId: null, kind: 'triage', name: 'Triage', createdBy }).returning(),
  );
  return agent!.id;
}

async function insertDevice(orgId: string, siteId: string): Promise<string> {
  const adminDb = getTestDb() as unknown as typeof db;
  const unique = randomUUID().slice(0, 8);
  const [device] = await adminDb
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `operator-read-agent-${unique}`,
      hostname: `operator-read-host-${unique}`,
      osType: 'linux',
      osVersion: '22.04',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'offline',
    })
    .returning();
  return (device as { id: string }).id;
}

async function insertTask(
  orgId: string,
  agentId: string,
  userId: string,
  overrides: Partial<typeof aiOperatorTasks.$inferInsert> = {},
): Promise<string> {
  const [row] = await withDbAccessContext(SYSTEM_CTX, () =>
    db
      .insert(aiOperatorTasks)
      .values({
        orgId,
        agentId,
        agentKind: 'triage',
        agentName: 'Triage',
        workflowKey: 'service_recovery',
        workflowVersion: 1,
        originKind: 'manual' as const,
        requesterUserId: userId,
        objective: 'Restart the print spooler',
        ...overrides,
      })
      .returning({ id: aiOperatorTasks.id }),
  );
  return row!.id;
}

describe('AI Operator task read routes (W07, #5205/#5212) — real Postgres', () => {
  describe('cross-org isolation (RLS as breeze_app)', () => {
    runDb('GET /tasks/:id 404s non-enumerating for another org\'s task', async () => {
      const envA = await setupTestEnvironment({ scope: 'organization' });
      const envB = await setupTestEnvironment({ scope: 'organization' });
      const agentB = await insertAgent(envB.organization.id, envB.user.id);
      const taskB = await insertTask(envB.organization.id, agentB, envB.user.id);

      const res = await get(envA, `/tasks/${taskB}`);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Task not found');
    });

    runDb('GET /tasks list never includes another org\'s task', async () => {
      const envA = await setupTestEnvironment({ scope: 'organization' });
      const envB = await setupTestEnvironment({ scope: 'organization' });
      const agentB = await insertAgent(envB.organization.id, envB.user.id);
      await insertTask(envB.organization.id, agentB, envB.user.id);

      const res = await get(envA, '/tasks');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    runDb('GET /tasks/:id returns 200 with the safe DTO for the caller\'s own org', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const agentId = await insertAgent(env.organization.id, env.user.id);
      const taskId = await insertTask(env.organization.id, agentId, env.user.id);

      const res = await get(env, `/tasks/${taskId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe(taskId);
      expect(res.body.data.orgId).toBe(env.organization.id);
      expect(res.body.data.agent).toEqual({ id: agentId, kind: 'triage', name: 'Triage' });
      expect(res.body.data.operations).toEqual([]);
      expect(res.body.data.runs).toEqual([]);
      // Never present regardless of column additions: proof the route only
      // ever selects the named TASK_ROW_COLUMNS.
      expect(res.body.data).not.toHaveProperty('checkpoint');
      expect(res.body.data).not.toHaveProperty('frozenScope');
    });

    // pr-test-analyzer review fix (PR #5254): every prior "leak tripwire"
    // assertion in this wave ran against fixtures whose TYPES have no
    // `result`/`checkpoint` field at all (structurally can't leak) or against
    // a mocked `db.select()` (checks the test's own fixture, not the real
    // query). This is the one place a genuine `ai_operator_operations.result`
    // payload — inserted for real, with a value distinctive enough to search
    // for verbatim — goes through the real query and the real HTTP response
    // body, proving the named-column SELECT in the route (not just the
    // mapper) never touches that column.
    runDb('a real ai_operator_operations.result payload never reaches the HTTP response body', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const agentId = await insertAgent(env.organization.id, env.user.id);
      const taskId = await insertTask(env.organization.id, agentId, env.user.id);

      const secretMarker = `zzz-operation-result-leak-marker-${randomUUID()}-zzz`;
      await withDbAccessContext(SYSTEM_CTX, () =>
        db.insert(aiOperatorOperations).values({
          orgId: env.organization.id,
          taskId,
          taskStepKey: 'restart',
          operationKey: 'restart:spooler:1',
          argumentDigest: 'a'.repeat(64),
          resultState: 'succeeded',
          result: { secret: secretMarker, exitCode: 0 },
        }),
      );

      const res = await get(env, `/tasks/${taskId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.operations).toHaveLength(1);
      expect(res.body.data.operations[0]).toMatchObject({
        operationKey: 'restart:spooler:1',
        resultState: 'succeeded',
      });
      expect(res.body.data.operations[0]).not.toHaveProperty('result');

      // Search the ENTIRE serialized response, not just the known field name —
      // this is what catches a leak surfacing under an unexpected key, which
      // a property-name-only assertion cannot.
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain(secretMarker);
      expect(raw).not.toContain('"result"');
    });
  });

  describe('site visibility (app-layer only, new behaviour per baseline §9.5)', () => {
    runDb('a site-restricted user cannot see a task whose device sits outside their sites — detail 404s', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const inSite = env.site;
      const outSite = await createSite({ orgId: env.organization.id, name: 'Out-of-scope site' });
      await restrictUserToSites(env, [inSite.id]);

      const agentId = await insertAgent(env.organization.id, env.user.id);
      const outDeviceId = await insertDevice(env.organization.id, outSite.id);
      const outTaskId = await insertTask(env.organization.id, agentId, env.user.id, {
        deviceId: outDeviceId,
        targetLabel: 'OUT-OF-SCOPE-HOST',
      });

      const res = await get(env, `/tasks/${outTaskId}`);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Task not found');
    });

    runDb('a site-restricted user\'s list omits a task whose device sits outside their sites', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const inSite = env.site;
      const outSite = await createSite({ orgId: env.organization.id, name: 'Out-of-scope site' });
      await restrictUserToSites(env, [inSite.id]);

      const agentId = await insertAgent(env.organization.id, env.user.id);
      const inDeviceId = await insertDevice(env.organization.id, inSite.id);
      const outDeviceId = await insertDevice(env.organization.id, outSite.id);
      const inTaskId = await insertTask(env.organization.id, agentId, env.user.id, {
        deviceId: inDeviceId,
        targetLabel: 'IN-SCOPE-HOST',
      });
      const outTaskId = await insertTask(env.organization.id, agentId, env.user.id, {
        deviceId: outDeviceId,
        targetLabel: 'OUT-OF-SCOPE-HOST',
      });

      const res = await get(env, '/tasks');
      expect(res.status).toBe(200);
      const ids = (res.body.data as Array<{ id: string }>).map((r) => r.id);
      expect(ids).toContain(inTaskId);
      expect(ids).not.toContain(outTaskId);
      expect(res.body.data).toHaveLength(1);
    });

    /**
     * One organization with every kind of task a site limit has to decide on.
     * The caller's own task is the OLDEST, so a page of one proves that the
     * limit is applied before the page is cut. The device of the "deleted" and
     * the "moved" task stood in the caller's own site: the loss of the device is
     * what hides the task.
     */
    async function seedEveryKindOfTask() {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const orgId = env.organization.id;
      const otherSite = await createSite({ orgId, name: 'Another site' });
      const agentId = await insertAgent(orgId, env.user.id);
      const ownDevice = await insertDevice(orgId, env.site.id);
      const otherDevice = await insertDevice(orgId, otherSite.id);
      const deletedDevice = await insertDevice(orgId, env.site.id);
      const movedDevice = await insertDevice(orgId, env.site.id);

      const task = (n: number, overrides: Partial<typeof aiOperatorTasks.$inferInsert>) =>
        insertTask(orgId, agentId, env.user.id, { createdAt: new Date(Date.UTC(2026, 8, 1, 0, 0, n)), ...overrides });
      const own = await task(1, { deviceId: ownDevice, targetLabel: 'OWN-SITE-HOST' });
      const other = await task(2, { deviceId: otherDevice, targetLabel: 'OTHER-SITE-HOST' });
      const onboarding = await task(3, {
        workflowKey: 'identity_onboarding', objective: 'Onboard Dana Example', targetLabel: 'Dana Example',
      });
      const deleted = await task(4, { deviceId: deletedDevice, targetLabel: 'DELETED-HOST' });
      const moved = await task(5, { deviceId: movedDevice, targetLabel: 'MOVED-HOST' });

      // The real paths that take a task's device away, not a hand-made row.
      const elsewhere = await createOrganization({ partnerId: env.partner.id });
      const elsewhereSite = await createSite({ orgId: elsewhere.id });
      await withSystemDbAccessContext(async () => {
        await db.transaction((tx) => deleteDeviceCascade(tx, deletedDevice));
        await db.update(devices).set({ orgId: elsewhere.id, siteId: elsewhereSite.id }).where(eq(devices.id, movedDevice));
      });
      const detached = await withSystemDbAccessContext(() => db
        .select({ id: aiOperatorTasks.id, deviceId: aiOperatorTasks.deviceId, reason: aiOperatorTasks.targetDetachedReason })
        .from(aiOperatorTasks).where(inArray(aiOperatorTasks.id, [deleted, moved])));
      expect(detached).toEqual(expect.arrayContaining([
        { id: deleted, deviceId: null, reason: 'device_deleted' },
        { id: moved, deviceId: null, reason: 'device_moved' },
      ]));

      return { env, ownDevice, otherDevice, tasks: { own, other, onboarding, deleted, moved } };
    }

    /** What the list and the detail each show the caller, by the name of the task. */
    async function visibleTasks(env: TestEnvironment, tasks: Record<string, string>) {
      const nameOf = new Map(Object.entries(tasks).map(([name, id]) => [id, name]));
      const list = await get(env, '/tasks');
      expect(list.status).toBe(200);
      const inDetail: string[] = [];
      let text = JSON.stringify(list.body);
      for (const [name, id] of Object.entries(tasks)) {
        const detail = await get(env, `/tasks/${id}`);
        expect([200, 404]).toContain(detail.status);
        if (detail.status === 200) inDetail.push(name);
        else expect(detail.body).toEqual({ error: 'Task not found' });
        text += JSON.stringify(detail.body);
      }
      const inList = (list.body.data as Array<{ id: string }>).map((row) => nameOf.get(row.id) ?? row.id);
      return { inList: inList.sort(), inDetail: inDetail.sort(), text };
    }

    runDb('a user limited to one site sees only the tasks of that site\'s devices, in the list and in the detail', async () => {
      const { env, tasks } = await seedEveryKindOfTask();
      await restrictUserToSites(env, [env.site.id]);

      const seen = await visibleTasks(env, tasks);
      expect(seen.inList).toEqual(['own']);
      expect(seen.inDetail).toEqual(seen.inList);
      for (const hidden of ['Dana Example', 'OTHER-SITE-HOST', 'DELETED-HOST', 'MOVED-HOST']) {
        expect(seen.text).not.toContain(hidden);
      }

      // Four newer tasks are hidden: they take no place on the page.
      const firstPage = await get(env, '/tasks?limit=1');
      expect((firstPage.body.data as Array<{ id: string }>).map((row) => row.id)).toEqual([tasks.own]);
      expect(firstPage.body.nextCursor).toBeNull();
    });

    runDb('a user limited to no site sees no task at all', async () => {
      const { env, tasks } = await seedEveryKindOfTask();
      await restrictUserToSites(env, []);

      const seen = await visibleTasks(env, tasks);
      expect(seen.inList).toEqual([]);
      expect(seen.inDetail).toEqual([]);
    });

    runDb('a user without a site limit sees every task, with and without a device', async () => {
      const { env, tasks } = await seedEveryKindOfTask();

      const seen = await visibleTasks(env, tasks);
      expect(seen.inList).toEqual(['deleted', 'moved', 'onboarding', 'other', 'own']);
      expect(seen.inDetail).toEqual(seen.inList);
    });

    runDb('the count on the device page agrees with the list for that device', async () => {
      const { env, ownDevice, otherDevice } = await seedEveryKindOfTask();
      const app = new Hono();
      app.route('/devices', tabCountsRoutes);
      const read = async (deviceId: string) => {
        const list = await get(env, `/tasks?deviceId=${deviceId}`);
        const counts = await app.request(`/devices/${deviceId}/tab-counts`, { headers: { Authorization: `Bearer ${env.token}` } });
        const body = await counts.json() as { data?: { operatorTasks: number } };
        return { listed: (list.body.data as unknown[]).length, status: counts.status, counted: body.data?.operatorTasks };
      };

      expect(await read(otherDevice)).toEqual({ listed: 1, status: 200, counted: 1 });
      await restrictUserToSites(env, [env.site.id]);
      expect(await read(ownDevice)).toEqual({ listed: 1, status: 200, counted: 1 });
      expect(await read(otherDevice)).toEqual({ listed: 0, status: 403, counted: undefined });
    });

    runDb('an org-scoped caller with no site restriction (siteIds unset) sees a task regardless of device site', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const agentId = await insertAgent(env.organization.id, env.user.id);
      const otherSite = await createSite({ orgId: env.organization.id, name: 'Another site, still unrestricted' });
      const deviceId = await insertDevice(env.organization.id, otherSite.id);
      const taskId = await insertTask(env.organization.id, agentId, env.user.id, { deviceId });

      const res = await get(env, `/tasks/${taskId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe(taskId);
    });
  });

  describe('wait reason and search, with the organization, the site limit and the pages', () => {
    /** Every id of the list, page by page. */
    async function walk(env: TestEnvironment, query: string, limit = 2): Promise<string[]> {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const res = await get(env, `/tasks?limit=${limit}&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.data.length).toBeLessThanOrEqual(limit);
        ids.push(...(res.body.data as Array<{ id: string }>).map((row) => row.id));
        cursor = res.body.nextCursor;
        if (!cursor) return ids;
      }
      throw new Error('the walk did not end');
    }

    runDb('every condition holds on every page, newest first', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const other = await setupTestEnvironment({ scope: 'organization' });
      const outSite = await createSite({ orgId: env.organization.id, name: 'Out-of-scope site' });
      await restrictUserToSites(env, [env.site.id]);
      const agent = await insertAgent(env.organization.id, env.user.id);
      const inDevice = await insertDevice(env.organization.id, env.site.id);
      const outDevice = await insertDevice(env.organization.id, outSite.id);
      let minute = 0;
      const add = (overrides: Partial<typeof aiOperatorTasks.$inferInsert>) => insertTask(env.organization.id, agent, env.user.id, {
        createdAt: new Date(Date.UTC(2026, 8, 1, 0, minute++)), state: 'waiting', waitReason: 'approval', deviceId: inDevice, ...overrides,
      });

      const byObjective = await add({ objective: 'Restart the Print SPOOLER' });
      const onDevice = await add({ objective: 'Check a service', deviceId: inDevice, targetLabel: 'spooler-host' });
      const forInformation = await add({ objective: 'spooler again', waitReason: 'information' });
      const paused = await add({ objective: 'spooler, paused', state: 'paused' });
      const forDevice = await add({ objective: 'spooler, device offline', waitReason: 'device' });
      const finished = await add({ objective: 'spooler, done', state: 'completed' });
      const elsewhere = await add({ objective: 'spooler, other site', deviceId: outDevice, targetLabel: 'spooler-out' });
      const running = await add({ objective: 'spooler, running', state: 'running', waitReason: null });
      const unrelated = await add({ objective: 'Offboard a person', targetLabel: 'Dana Example' });
      await insertTask(other.organization.id, await insertAgent(other.organization.id, other.user.id), other.user.id, {
        objective: 'spooler of another organization', state: 'waiting', waitReason: 'approval',
      });

      expect(await walk(env, 'waitReason=approval,information&search=spooler')).toEqual([paused, forInformation, onDevice, byObjective]);
      expect(await walk(env, 'waitReason=approval,information&search=spooler&state=waiting', 1)).toEqual([forInformation, onDevice, byObjective]);
      expect(await walk(env, 'waitReason=device')).toEqual([forDevice]);
      expect(await walk(env, 'waitReason=approval')).toEqual([unrelated, paused, onDevice, byObjective]);
      expect(await walk(env, 'waitReason=approval&state=completed')).toEqual([]);
      expect(await walk(env, 'search=spooler')).toEqual([running, finished, forDevice, paused, forInformation, onDevice, byObjective]);
      expect(await walk(env, 'search=dana%20EXAMPLE')).toEqual([unrelated]);
      // Without the parameters, the list is what it was.
      const all = await walk(env, '');
      expect(all).toEqual([unrelated, running, finished, forDevice, paused, forInformation, onDevice, byObjective]);
      expect(all).not.toContain(elsewhere);

      // Information the task's own agent run owes is not a question to a person.
      const asked = await add({ objective: 'spooler, asked', waitReason: 'information', waitDependencyKind: 'user_answer', waitDependencyId: randomUUID() });
      const ownRun = await add({ objective: 'spooler, agent at work', waitReason: 'information', waitDependencyKind: 'run', waitDependencyId: randomUUID() });
      expect(await walk(env, 'waitReason=information&search=spooler')).toEqual([ownRun, asked, forInformation]);
      expect(await walk(env, 'needsPerson=true&search=spooler')).toEqual([asked, paused, forInformation, onDevice, byObjective]);
    });

    runDb('%, _ and \\ in a search are characters to find, not wildcards', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const agent = await insertAgent(env.organization.id, env.user.id);
      const task = (objective: string) => insertTask(env.organization.id, agent, env.user.id, { objective });
      const percent = await task('Disk at 90% on the server');
      const underscore = await task('Restart my_service');
      const backslash = await task('Clean C:\\Temp');
      await task('Restart myXservice');

      expect(await walk(env, `search=${encodeURIComponent('%')}`)).toEqual([percent]);
      expect(await walk(env, `search=${encodeURIComponent('my_service')}`)).toEqual([underscore]);
      expect(await walk(env, `search=${encodeURIComponent('C:\\T')}`)).toEqual([backslash]);
    });
  });

  describe('keyset pagination (real Postgres) — cursor resumption, not just single-page trim', () => {
    // pr-test-analyzer review fix (PR #5254): the unit suite only proves a
    // single page trims its peeked row; it never decodes a real `nextCursor`
    // and walks a second page, so a bug that resumed from the peeked row
    // instead of the last-kept one, or that got the `(created_at, id)` tuple
    // comparison backwards, would pass every existing test. This walks the
    // full ordered id sequence at `limit=1` across N+1 requests and asserts
    // no duplicate/no omission — including the tie-break case the cursor
    // design exists for: two tasks sharing the exact same `created_at`,
    // resolved only by `id DESC` (`operatorTasksListCursor.ts`'s header).
    runDb('walks every task exactly once across pages, including two tasks sharing the same created_at', async () => {
      const env = await setupTestEnvironment({ scope: 'organization' });
      const agentId = await insertAgent(env.organization.id, env.user.id);

      const tiedAt = new Date('2026-09-01T00:00:00.123456Z');
      const ids: string[] = [];
      // Two tasks forced to the SAME created_at — only `id DESC` can order them.
      ids.push(await insertTask(env.organization.id, agentId, env.user.id, {
        objective: 'Tied task A', createdAt: tiedAt,
      }));
      ids.push(await insertTask(env.organization.id, agentId, env.user.id, {
        objective: 'Tied task B', createdAt: tiedAt,
      }));
      // Three more tasks each strictly later than the tied pair.
      for (let i = 0; i < 3; i++) {
        ids.push(await insertTask(env.organization.id, agentId, env.user.id, {
          objective: `Task ${i}`,
          createdAt: new Date(tiedAt.getTime() + (i + 1) * 1000),
        }));
      }

      const seen: string[] = [];
      let cursor: string | null | undefined;
      for (let page = 0; page < ids.length + 1; page++) {
        const path = cursor ? `/tasks?limit=1&cursor=${encodeURIComponent(cursor)}` : '/tasks?limit=1';
        const res = await get(env, path);
        expect(res.status).toBe(200);
        if (res.body.data.length === 0) break;
        expect(res.body.data).toHaveLength(1);
        seen.push(res.body.data[0].id);
        cursor = res.body.nextCursor;
        if (!cursor) break;
      }

      // No duplicates, no omissions — every inserted id appears exactly once.
      expect(seen).toHaveLength(ids.length);
      expect(new Set(seen).size).toBe(ids.length);
      expect(new Set(seen)).toEqual(new Set(ids));

      // The three untied tasks must walk strictly newest-first, and the
      // tied pair (whichever two ids they are) must be adjacent in the walk
      // and resolve id DESC between themselves.
      const tiedPair = [ids[0]!, ids[1]!].sort().reverse(); // id DESC
      const tiedPositions = tiedPair.map((id) => seen.indexOf(id));
      expect(tiedPositions[1]).toBe(tiedPositions[0]! + 1);
      expect(seen.slice(tiedPositions[0]!, tiedPositions[0]! + 2)).toEqual(tiedPair);
    });
  });
});

/**
 * W06 R1b (#6171, G2): `GET /tasks/:id` now carries the task's plan revisions.
 * The read runs on the request's RLS-scoped connection with explicit task + org
 * predicates; these prove the owner sees the rows and another org sees none.
 */
describe('AI Operator task read — plan (W06 R1b) — real Postgres', () => {
  const DIGEST = 'a'.repeat(64);

  async function seedPlan(orgId: string, taskId: string) {
    const { aiOperatorPlanApprovals, aiOperatorPlanApprovalEffects } = await import('../../db/schema');
    await withDbAccessContext(SYSTEM_CTX, async () => {
      const [approval] = await db.insert(aiOperatorPlanApprovals).values({
        orgId, taskId, stepKey: 'effects', planRevision: 1, effectSetDigest: DIGEST, effectCount: 1, state: 'pending',
      }).returning({ id: aiOperatorPlanApprovals.id });
      await db.insert(aiOperatorPlanApprovalEffects).values({
        orgId, approvalId: approval!.id, taskId, planRevision: 1, ordinal: 0, toolName: 'google_suspend_user',
        provider: 'google', targetId: null, accountExternalId: '101', argumentDigest: DIGEST,
        targetLabel: 'Dana Example', principalLabel: 'dana@example.com', rendering: 'Suspend dana@example.com',
        idempotencyClass: 'idempotent',
      });
    });
  }

  runDb('the owning org reads its plan, frozen labels as stored and no operation yet', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const agentId = await insertAgent(env.organization.id, env.user.id);
    const taskId = await insertTask(env.organization.id, agentId, env.user.id);
    await seedPlan(env.organization.id, taskId);

    const res = await get(env, `/tasks/${taskId}`);
    expect(res.status).toBe(200);
    expect(res.body.data.plan).toHaveLength(1);
    expect(res.body.data.plan[0]).toMatchObject({ planRevision: 1, state: 'pending', intentId: null, effectCount: 1 });
    expect(res.body.data.plan[0].effects).toEqual([{
      ordinal: 0, toolName: 'google_suspend_user', provider: 'google', targetLabel: 'Dana Example',
      principalLabel: 'dana@example.com', rendering: 'Suspend dana@example.com', idempotencyClass: 'idempotent',
      operationState: null, noop: false,
    }]);
  });

  runDb('another org\'s caller gets no plan row: the task 404s and nothing of the plan is disclosed', async () => {
    const envA = await setupTestEnvironment({ scope: 'organization' });
    const envB = await setupTestEnvironment({ scope: 'organization' });
    const agentB = await insertAgent(envB.organization.id, envB.user.id);
    const taskB = await insertTask(envB.organization.id, agentB, envB.user.id);
    await seedPlan(envB.organization.id, taskB);

    const res = await get(envA, `/tasks/${taskB}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('google_suspend_user');
    expect(JSON.stringify(res.body)).not.toContain('Dana Example');

    // And B's plan rows are invisible to A's request context at the table level too.
    const { aiOperatorPlanApprovals, aiOperatorPlanApprovalEffects } = await import('../../db/schema');
    const ctxA: DbAccessContext = {
      scope: 'organization', orgId: envA.organization.id, accessibleOrgIds: [envA.organization.id], accessiblePartnerIds: null,
    };
    const [approvals, effects] = await withDbAccessContext(ctxA, () => Promise.all([
      db.select({ id: aiOperatorPlanApprovals.id }).from(aiOperatorPlanApprovals).where(eq(aiOperatorPlanApprovals.taskId, taskB)),
      db.select({ ordinal: aiOperatorPlanApprovalEffects.ordinal }).from(aiOperatorPlanApprovalEffects).where(eq(aiOperatorPlanApprovalEffects.taskId, taskB)),
    ]));
    expect(approvals).toEqual([]);
    expect(effects).toEqual([]);
  });

  runDb('links an effect to the operation the walk keyed to it, reading noop out of the real result jsonb', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const agentId = await insertAgent(env.organization.id, env.user.id);
    const taskId = await insertTask(env.organization.id, agentId, env.user.id);
    await seedPlan(env.organization.id, taskId);
    const { planEffectOperationKey } = await import('../../services/aiOperator/planApproval');
    const operationKey = planEffectOperationKey({
      stepKey: 'effects', planRevision: 1, toolName: 'google_suspend_user', targetId: null, ordinal: 0,
    });
    await withDbAccessContext(SYSTEM_CTX, () => db.insert(aiOperatorOperations).values({
      orgId: env.organization.id, taskId, taskStepKey: 'effects', operationKey, argumentDigest: DIGEST,
      planRevision: 1, resultState: 'succeeded', result: { noop: true, detail: 'already suspended' },
    }));

    const res = await get(env, `/tasks/${taskId}`);
    expect(res.status).toBe(200);
    expect(res.body.data.plan[0].effects[0]).toMatchObject({ operationState: 'succeeded', noop: true });
    // The raw result never reaches the wire.
    expect(JSON.stringify(res.body)).not.toContain('already suspended');
  });
});
