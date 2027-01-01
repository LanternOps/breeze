/**
 * Deny and "keep removing" as one unit that asks first (#15430, wave A9), on
 * real rows through the production routes:
 *  - the rule, its link, the assignment, the enforcement and the flag are
 *    stored together or not at all;
 *  - a write that would change which policy decides a device, or bring stored
 *    rules into force, stores nothing until a person said yes to exactly that;
 *  - the yes is no permission, and it opens nothing in another organization.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Every running server knows `approved` and `denied`; softwareSideBySide has the other answers.
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: vi.fn(async () => ({ ok: true })),
}));

// The compliance check keep removing queues is a BullMQ job.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));
// Runs `afterJudging` once, between the judgement and the write that follows it.
const h = vi.hoisted(() => ({ afterJudging: null as null | (() => Promise<void>) }));
vi.mock('../../services/softwareListTakeover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareListTakeover')>();
  return {
    ...actual,
    readListTakeover: async (...args: Parameters<typeof actual.readListTakeover>) => {
      const answer = await actual.readListTakeover(...args);
      const then = h.afterJudging;
      h.afterJudging = null;
      await then?.();
      return answer;
    },
  };
});

import {
  auditLogs, configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, devices, softwareCatalog, softwareComplianceStatus,
  softwareInventory, softwarePolicies, softwarePolicyAudit, softwareRemovalRuns, type SoftwarePolicyRulesDefinition,
} from '../../db/schema';
import type { SoftwareListConfirm, SoftwareListTakeover, SoftwareTitleKey } from '@breeze/shared';
import { scheduleSoftwareComplianceCheck } from '../../jobs/softwareComplianceWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createDevice, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { insertListPolicy, LIST_EDITOR, seedListAnswersWorld, type ListAnswersWorld, type RolePermission } from './softwareListAnswers.fixtures';

const EXECUTE: RolePermission = { resource: 'devices', action: 'execute' };
const APP = { name: 'Example Toolbar', vendor: 'Example Corp' };
const OTHER_RULE = { name: 'Old Tool', vendor: 'Old Corp' };
const SINCE = '2026-01-02T03:04:05.000Z';

const app = new Hono();
// Mounted as index.ts mounts them: the removal router first.
app.route('/software-inventory', softwareInventoryRemovalRoutes);
app.route('/software-inventory', softwareInventoryRoutes);

let w: ListAnswersWorld;
let orgId: string;
async function world(permissions: RolePermission[] = [...LIST_EDITOR, EXECUTE]) {
  w = await seedListAnswersWorld(permissions);
  orgId = w.a.organization.id;
}
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.afterJudging = null;
  vi.mocked(scheduleSoftwareComplianceCheck).mockClear();
  await world();
});
afterEach(async () => { await clearStatementFaults(); });

type Body = Record<string, any>;
async function post(path: string, body: unknown, env: Pick<TestEnvironment, 'token'> = w.a): Promise<{ status: number; body: Body }> {
  const res = await app.request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) as Body }; } catch { return { status: res.status, body: { text } }; }
}
const deny = (extra: Body = {}, env?: Pick<TestEnvironment, 'token'>) => post('/deny', { softwareName: APP.name, vendor: APP.vendor, ...extra }, env);
const bulk = (titles: Array<{ name: string; vendor?: string | null }> = [APP], extra: Body = {}) => post('/bulk', { action: 'deny', titles, ...extra });
const keepRemoving = (extra: Body = {}) => post('/keep-removing', { titles: [APP], ...extra });

/** Everything a Deny may write, in every organization. */
async function everything() {
  const pg = getTestDb();
  return {
    policies: await pg.select().from(softwarePolicies).orderBy(asc(softwarePolicies.id)),
    configs: await pg.select().from(configurationPolicies).orderBy(asc(configurationPolicies.id)),
    links: await pg.select().from(configPolicyFeatureLinks).orderBy(asc(configPolicyFeatureLinks.id)),
    assignments: await pg.select().from(configPolicyAssignments).orderBy(asc(configPolicyAssignments.id)),
    status: await pg.select().from(softwareComplianceStatus).orderBy(asc(softwareComplianceStatus.id)),
    commands: await pg.select().from(deviceCommands).orderBy(asc(deviceCommands.id)),
    runs: await pg.select().from(softwareRemovalRuns).orderBy(asc(softwareRemovalRuns.id)),
    audits: await pg.select().from(softwarePolicyAudit).orderBy(asc(softwarePolicyAudit.id)),
  };
}
/** Runs `act` and holds that it stored nothing. */
async function storesNothing<T>(act: () => Promise<T>): Promise<T> {
  const before = await everything();
  const answer = await act();
  expect(await everything()).toEqual(before);
  return answer;
}

const device = async (siteId = w.siteA1.id, org = orgId) => (await createDevice({ orgId: org, siteId })).id;
const installed = (deviceId: string, title: { name: string; vendor: string | null }, values: Body = {}, org = orgId) =>
  getTestDb().insert(softwareInventory).values({ deviceId, orgId: org, ...title, version: '1.0', lastSeen: new Date(), ...values });

type Assignment = { level: 'partner' | 'organization' | 'site' | 'device'; targetId: string; priority?: number };
async function config(input: { name?: string; partner?: boolean; parent?: string; link?: string; assignments?: Assignment[] }): Promise<string> {
  const [row] = await getTestDb().insert(configurationPolicies).values({
    orgId: input.partner ? null : orgId, partnerId: input.partner ? w.a.partner.id : null,
    name: input.name ?? `Config ${randomUUID().slice(0, 8)}`, status: 'active',
    ...(input.parent ? { parentPolicyId: input.parent } : {}),
  }).returning({ id: configurationPolicies.id });
  if (input.link) {
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: row!.id, featureType: 'software_policy', featurePolicyId: input.link });
  }
  for (const assignment of input.assignments ?? []) await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: row!.id, ...assignment });
  return row!.id;
}
const atOrg = (): Assignment => ({ level: 'organization', targetId: orgId });
const atSite = (targetId: string): Assignment => ({ level: 'site', targetId });
const atPartner = (): Assignment => ({ level: 'partner', targetId: w.a.partner.id });

/** Another software policy that is in force. */
async function other(assignment: Assignment = atPartner()): Promise<string> {
  const partner = assignment.level === 'partner';
  const id = await insertListPolicy(partner ? { partnerId: w.a.partner.id } : { orgId }, { mode: 'blocklist', rules: { software: [] } });
  await config({ partner, link: id, assignments: [assignment] });
  return id;
}
/** A stored default list; its configuration policy only with `assignments`. */
async function list(
  values: Partial<typeof softwarePolicies.$inferInsert> = {}, assignments?: Assignment[], kind: 'Blocklist' | 'Allowlist' = 'Blocklist',
): Promise<string> {
  const id = await insertListPolicy({ orgId }, { mode: kind === 'Blocklist' ? 'blocklist' : 'allowlist', rules: { software: [OTHER_RULE] } });
  await getTestDb().update(softwarePolicies).set({ name: `Default ${kind}`, ...values }).where(eq(softwarePolicies.id, id));
  if (assignments) await config({ name: `Default ${kind} Config`, link: id, assignments });
  return id;
}
const rules = (software: Body[], extra: Body = {}) => ({ software, ...extra }) as unknown as SoftwarePolicyRulesDefinition;
const stored = async (name = 'Default Blocklist') => (await getTestDb().select().from(softwarePolicies)
  .where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, name))))[0];
const softwareOf = (row: { rules: unknown } | undefined) => ((row?.rules as { software?: Body[] } | undefined)?.software ?? []);
const linkOf = async (listId: string) => getTestDb().select({ level: configPolicyAssignments.level, targetId: configPolicyAssignments.targetId })
  .from(configPolicyFeatureLinks).innerJoin(configPolicyAssignments, eq(configPolicyAssignments.configPolicyId, configPolicyFeatureLinks.configPolicyId))
  .where(eq(configPolicyFeatureLinks.featurePolicyId, listId));

describe('an ordinary Deny', () => {
  it('on a list that decides the devices already: nothing is asked, the rule is stored', async () => {
    await device();
    const listId = await list({}, [atOrg()]);
    const { status, body } = await deny();
    expect({ status, body }).toEqual({ status: 200, body: { success: true, policyId: listId } });
    expect(softwareOf(await stored())).toEqual([OTHER_RULE, { ...APP, since: expect.any(String) }]);
  });

  it('the first one, where no policy decides a device: nothing is asked, the list is created, linked and assigned', async () => {
    await device();
    const { status, body } = await deny();
    expect({ status, body }).toEqual({ status: 201, body: { success: true, policyId: expect.any(String) } });
    expect(softwareOf(await stored())).toEqual([{ ...APP, since: expect.any(String) }]);
    expect(await linkOf(body.policyId)).toEqual([{ level: 'organization', targetId: orgId }]);
  });

  it('in bulk and with "keep removing", on a list that decides the devices already', async () => {
    const deviceId = await device();
    await installed(deviceId, APP);
    await list({}, [atOrg()]);
    expect(await bulk()).toMatchObject({ status: 200, body: { succeeded: 1, skipped: 0 } });
    expect(await keepRemoving()).toMatchObject({ status: 200, body: { enforcementTurnedOn: true } });
    expect(softwareOf(await stored())).toEqual([OTHER_RULE, { ...APP, since: expect.any(String), autoRemove: true }]);
  });
});

describe('the rule and its link are one unit', () => {
  const ways = [['deny', () => deny()], ['bulk', () => bulk()], ['keep removing, with enforcement and the flag', () => keepRemoving()]] as const;

  it.each(ways)('a refused link stores no rule (%s)', async (_way, act) => {
    await installed(await device(), APP);
    // An elevation setting in the default configuration policy: only a person with pam.manage_policy assigns it.
    const configId = await config({ name: 'Default Blocklist Config' });
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: configId, featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
    const { status, body } = await storesNothing(act);
    expect(status, JSON.stringify(body)).toBe(403);
    expect(body).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(body).not.toHaveProperty('defaultConfigPolicyLink');
  });

  describe.each([
    ['the configuration policy', () => failWritesOn('configuration_policies', { ops: 'INSERT', when: "NEW.name LIKE 'Default % Config'" })],
    ['the link', () => failWritesOn('config_policy_feature_links', { ops: 'INSERT' })],
    ['the assignment', () => failWritesOn('config_policy_assignments', { ops: 'INSERT' })],
  ])('%s cannot be written', (_what, fail) => {
    it.each(ways)('a failed link stores no rule (%s)', async (_way, act) => {
      await installed(await device(), APP);
      await fail();
      const { status, body } = await storesNothing(act);
      expect(status, JSON.stringify(body)).toBe(503);
      expect(body.error).toMatch(/nothing was saved/i);
      await clearStatementFaults();
      expect((await act()).status).toBeLessThan(300);
    });
  });
});

describe('the question', () => {
  it('nothing is written without the code; with it, everything', async () => {
    const ids = [await device(), await device(w.siteA2.id)];
    await installed(ids[0]!, APP);
    await other();
    const listId = await list({ rules: rules([{ ...OTHER_RULE, autoRemove: true }]), enforceMode: true, remediationOptions: { gracePeriod: 24 } });

    for (const ask of [() => deny(), () => bulk(), () => keepRemoving()]) {
      const { status, body } = await storesNothing(ask);
      expect(status).toBe(409);
      expect(body).toEqual({
        error: expect.stringMatching(/reload the page/i),
        code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED',
        confirmCode: expect.stringMatching(/^[0-9a-f]{64}$/),
        takeover: {
          displaced: [{ name: null, partnerWide: true, deviceCount: 2 }],
          gainedDeviceCount: 2, futureDevices: true, storedRuleCount: 1,
          removing: { count: 1, rules: [{ ...OTHER_RULE, waitHours: 24 }] },
        },
        titleCount: 1,
      });
    }

    const { body: question } = await deny();
    expect(await storesNothing(() => deny({ confirm: { takeover: 'f'.repeat(64) } }))).toMatchObject({ status: 409, body: { confirmCode: question.confirmCode } });
    const { status, body } = await deny({ confirm: { takeover: question.confirmCode } });
    expect({ status, body }).toMatchObject({ status: 200, body: { success: true, policyId: listId } });
    expect(softwareOf(await stored()).map((rule) => rule.name)).toEqual([OTHER_RULE.name, APP.name]);
    expect(await linkOf(listId)).toEqual([{ level: 'organization', targetId: orgId }]);
    // The list decides the devices now, so the next one asks nothing.
    expect((await post('/deny', { softwareName: 'Second Tool', vendor: 'Second Corp' })).status).toBe(200);
  });

  it('on a list that uninstalls everything on it, the titles of the request are removed too', async () => {
    await installed(await device(), APP);
    await other();
    await list({ enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 1 } });
    const own = { ...APP, waitHours: 1 };
    for (const ask of [() => deny(), () => bulk(), () => keepRemoving()]) {
      expect((await storesNothing(ask)).body.takeover).toMatchObject({ storedRuleCount: 1, removing: { count: 2, rules: [own, { ...OTHER_RULE, waitHours: 1 }] } });
    }
    // Denied for every version already: one rule, counted once.
    await getTestDb().update(softwarePolicies).set({ rules: rules([APP]) }).where(eq(softwarePolicies.name, 'Default Blocklist'));
    expect((await deny()).body.takeover.removing).toEqual({ count: 1, rules: [own] });
    // Without the option a plain Deny removes nothing by itself.
    await getTestDb().update(softwarePolicies).set({ remediationOptions: {} }).where(eq(softwarePolicies.name, 'Default Blocklist'));
    expect((await deny()).body.takeover.removing).toEqual({ count: 0, rules: [] });
  });

  // What the web page needs to show a question; with less it shows none and the person cannot go on.
  it('every route answers a question in the shape that the page reads', async () => {
    const id = await device();
    await installed(id, { name: APP.name, vendor: 'Vendor B' });
    await installed(id, { name: APP.name, vendor: null });
    await other();
    await list({ rules: rules([{ ...OTHER_RULE, autoRemove: true }]), enforceMode: true });
    const noVendor = { name: APP.name };
    const routes: Array<(confirm?: SoftwareListConfirm) => Promise<{ status: number; body: Body }>> = [
      (confirm) => post('/deny', { softwareName: APP.name, confirm }),
      (confirm) => bulk([noVendor], { confirm }),
      (confirm) => post('/keep-removing', { titles: [noVendor], confirm }),
      (confirm) => post('/remove', { ...noVendor, deviceIds: [id], keepRemoving: true, confirm }),
    ];
    const vendorRows: SoftwareTitleKey[] = [{ name: APP.name, vendor: 'Vendor B' }];
    const facts: SoftwareListTakeover = {
      displaced: [{ name: null, partnerWide: true, deviceCount: 1 }], gainedDeviceCount: 1, futureDevices: true, storedRuleCount: 1,
      removing: { count: 1, rules: [{ ...OTHER_RULE, waitHours: expect.any(Number) as unknown as number }] },
    };
    const question = { error: expect.any(String), confirmCode: expect.stringMatching(/^[0-9a-f]{64}$/) };
    for (const [n, route] of routes.entries()) {
      const first = await storesNothing(() => route());
      expect(first, `route ${n}`).toEqual({ status: 409, body: { ...question, code: 'SOFTWARE_DENY_OTHER_VENDORS', titles: vendorRows, titleCount: 1, policyName: 'Default Blocklist' } });
      const otherVendors = first.body.confirmCode as string;
      const second = await storesNothing(() => route({ otherVendors }));
      expect(second, `route ${n}`).toEqual({ status: 409, body: { ...question, code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED', takeover: facts, titleCount: 1 } });
    }
  });

  it('the same for bulk and for keep removing, each with its own code', async () => {
    await installed(await device(), APP);
    await other();
    const codes = [(await deny()).body.confirmCode, (await keepRemoving()).body.confirmCode];
    expect(new Set(codes).size).toBe(2);
    expect((await storesNothing(() => keepRemoving({ confirm: { takeover: codes[0] } }))).status).toBe(409);
    expect(await keepRemoving({ confirm: { takeover: codes[1] } })).toMatchObject({ status: 200, body: { created: true, enforcementTurnedOn: true } });
    expect(await stored()).toMatchObject({ enforceMode: true, rules: { software: [{ ...APP, autoRemove: true }] } });

    await world();
    await installed(await device(), APP);
    await other();
    const { body } = await bulk();
    expect(await bulk([APP], { confirm: { takeover: body.confirmCode } })).toMatchObject({ status: 200, body: { succeeded: 1 } });
  });

  it('a removal with keep removing asks before anything is queued, and runs with the code', async () => {
    const id = await device();
    await installed(id, APP);
    await other();
    const remove = (extra: Body = {}) => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true, ...extra });
    const { status, body } = await storesNothing(() => remove());
    expect({ status, code: body.code }).toEqual({ status: 409, code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED' });
    expect(await remove({ confirm: { takeover: body.confirmCode } })).toMatchObject({ status: 200, body: { runs: [{ queued: 1 }] } });
  });

  describe('a change in between brings a new question', () => {
    let listId: string;
    let otherId: string;
    beforeEach(async () => {
      await device();
      otherId = await other();
      listId = await list();
      await config({ name: 'Default Blocklist Config', link: otherId, assignments: [atSite(w.siteA1.id)] });
    });
    const set = (values: Partial<typeof softwarePolicies.$inferInsert>) =>
      getTestDb().update(softwarePolicies).set(values).where(eq(softwarePolicies.id, listId));

    it.each<[string, () => Promise<unknown>]>([
      ['a device', () => device()],
      ['a rule', () => set({ rules: rules([OTHER_RULE, { name: 'New' }]) })],
      ['a switch', () => set({ enforceMode: true })],
      ['a link', () => getTestDb().delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.featurePolicyId, otherId))],
      ['an assignment', () => getTestDb().update(configPolicyAssignments).set({ priority: 7 }).where(eq(configPolicyAssignments.level, 'site'))],
    ])('%s', async (_what, change) => {
      const first = await deny();
      expect(first.status).toBe(409);
      await change();
      const second = await storesNothing(() => deny({ confirm: { takeover: first.body.confirmCode } }));
      expect(second).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED' } });
      expect(second.body.confirmCode).not.toBe(first.body.confirmCode);
      expect((await deny({ confirm: { takeover: second.body.confirmCode } })).status).toBe(200);
    });
  });

  it('the state is judged again after the write and before the commit', async () => {
    await device();
    await device(w.siteA2.id);
    await other();
    const first = await deny();
    expect(first.body.takeover.gainedDeviceCount).toBe(2);
    // After the yes was checked and before the write, another policy takes one of the sites.
    h.afterJudging = async () => { await other(atSite(w.siteA2.id)); };
    const second = await deny({ confirm: { takeover: first.body.confirmCode } });
    expect(second).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED', takeover: { gainedDeviceCount: 1 } } });
    expect(await stored()).toBeUndefined();
    expect(await getTestDb().select().from(softwarePolicyAudit)).toEqual([]);
  });

  it('yes does not replace the permission for executable rules, removal or assignments', async () => {
    await world(LIST_EDITOR);
    await device();
    await other();
    const listId = await list({ enforceMode: true, rules: rules([{ ...OTHER_RULE, autoRemove: true }]) });
    const set = (values: Partial<typeof softwarePolicies.$inferInsert>) =>
      getTestDb().update(softwarePolicies).set(values).where(eq(softwarePolicies.id, listId));
    /** The refusal is the same with and without a yes. */
    const refused = async (code: string) => {
      for (const confirm of [undefined, { takeover: 'f'.repeat(64) }, { takeover: question }]) {
        expect(await storesNothing(() => deny(confirm ? { confirm } : {}))).toMatchObject({ status: 403, body: { code } });
      }
    };
    await set({ enforceMode: false });
    let question = (await deny()).body.confirmCode as string;
    expect(question).toMatch(/^[0-9a-f]{64}$/);

    await set({ enforceMode: true });
    await refused('ARM_REMOVE_EXECUTE_DENIED');
    await set({ enforceMode: false, rules: rules([OTHER_RULE], { executable: [{ path: 'C:\\x.exe', action: 'deny' }] }) });
    await refused('PAM_MANAGE_POLICY_REQUIRED');

    await set({ rules: rules([OTHER_RULE]) });
    const configId = await config({ name: 'Default Blocklist Config' });
    question = (await deny()).body.confirmCode as string;
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: configId, featureType: 'pam', inlineSettings: { uacInterceptionEnabled: true } });
    await refused('PAM_MANAGE_POLICY_REQUIRED');
  });

  it('more assignments to single devices than can be judged: refused in words, and only where something would change hands', async () => {
    const ids = (await getTestDb().insert(devices).values(Array.from({ length: 501 }, (_, i) => ({
      orgId, siteId: w.siteA1.id, agentId: `many-${randomUUID()}`, hostname: `many-${i}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online' as const,
    }))).returning({ id: devices.id })).map((row) => row.id);
    await device();
    const policyId = await insertListPolicy({ orgId }, { mode: 'blocklist', rules: { software: [] } });
    const configId = await config({ link: policyId });
    await getTestDb().insert(configPolicyAssignments).values(ids.map((targetId) => ({ configPolicyId: configId, level: 'device' as const, targetId })));
    const { status, body } = await storesNothing(() => deny());
    expect(status).toBe(409);
    expect(body).toEqual({ error: expect.stringMatching(/500 assignments to single devices/) });
    await list({}, [atOrg()]);
    expect((await deny()).status).toBe(200);
  }, 120_000);
});

describe('at the same time', () => {
  async function somethingWaits(count: number) {
    await vi.waitFor(async () => {
      const waiting = await getTestDb().execute(sql`
        SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
      expect(waiting.length).toBeGreaterThanOrEqual(count);
    }, { timeout: 15_000, interval: 20 });
  }
  const title = (n: number) => ({ softwareName: `Tool ${n}`, vendor: 'Tool Corp' });

  it.each([
    ['Deny, Approve, Deny', ['/deny', '/approve', '/deny']],
    ['Approve, Deny, Deny', ['/approve', '/deny', '/deny']],
  ])('two Denies and an Approve at the same time do not deadlock (%s)', async (_order, paths) => {
    await device();
    await list({}, [atOrg()], 'Allowlist');
    await getTestDb().update(configPolicyAssignments).set({ priority: 5 });
    await list({}, [atOrg()]);
    const answers: Array<Promise<{ status: number; body: Body }>> = [];
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM software_policies WHERE org_id = ${orgId}::uuid ORDER BY name DESC FOR UPDATE`);
      for (const [n, path] of paths.entries()) {
        answers.push(post(path, title(n)));
        await somethingWaits(n + 1);
      }
    });
    expect((await Promise.all(answers)).map((answer) => [answer.status, answer.body.code])).toEqual(paths.map(() => [200, undefined]));
    const denied = paths.flatMap((path, n) => (path === '/deny' ? [`Tool ${n}`] : []));
    expect(softwareOf(await stored()).map((rule) => rule.name)).toEqual([OTHER_RULE.name, ...denied]);
    expect(softwareOf(await stored('Default Allowlist')).map((rule) => rule.name)).toEqual([OTHER_RULE.name, `Tool ${paths.indexOf('/approve')}`]);
  });

  it('two first Denies at the same time share one list', async () => {
    await device();
    const answers = await Promise.all([post('/deny', title(1)), post('/deny', title(2))]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 201]);
    expect(softwareOf(await stored()).map((rule) => rule.name).sort()).toEqual(['Tool 1', 'Tool 2']);
  });

  it('a Deny waits for an edit of the configuration policy and judges what it left', async () => {
    await device();
    const otherId = await insertListPolicy({ orgId }, { mode: 'blocklist', rules: { software: [] } });
    await list({}, [atOrg()]);
    let answer!: Promise<{ status: number; body: Body }>;
    await getTestDb().transaction(async (tx) => {
      // As an edit of the policy's links: its row first, then the link.
      await tx.execute(sql`SELECT id FROM configuration_policies WHERE name = 'Default Blocklist Config' FOR NO KEY UPDATE`);
      answer = deny();
      await somethingWaits(1);
      await tx.update(configPolicyFeatureLinks).set({ featurePolicyId: otherId });
    });
    expect(await answer).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED', takeover: { gainedDeviceCount: 1 } } });
    expect(softwareOf(await stored())).toEqual([OTHER_RULE]);
  });
});

describe('"keep removing" while an edit holds a row of the configuration policy', () => {
  it.each(['configuration_policies', 'config_policy_feature_links', 'config_policy_assignments'])(
    'the edit, which then refers to the list, is stored, and nothing else is (%s)', async (table) => {
      await installed(await device(), APP);
      const listId = await list({}, [atOrg()]);
      let answer!: Promise<{ status: number; body: Body }>;
      await storesNothing(() => getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM ${sql.identifier(table)} FOR NO KEY UPDATE`);
        answer = keepRemoving();
        // It holds the list now.
        await vi.waitFor(async () => {
          const held = await getTestDb().execute(sql`SELECT id FROM software_policies WHERE id = ${listId}::uuid FOR KEY SHARE SKIP LOCKED`);
          expect(held).toHaveLength(0);
        }, { timeout: 5_000, interval: 5 });
        await tx.execute(sql`SELECT id FROM software_policies WHERE id = ${listId}::uuid FOR KEY SHARE`);
      }));
      expect(await answer).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } });
      expect((await keepRemoving()).status).toBe(200);
    },
  );
});

describe('refusals', () => {
  it('a switched-off list is refused before anything is asked: the whole request', async () => {
    await installed(await device(), APP);
    await other();
    await list({ isActive: false });
    for (const act of [() => deny(), () => bulk(), () => keepRemoving()]) {
      const { status, body } = await storesNothing(act);
      expect({ status, body }).toEqual({
        status: 409, body: { error: expect.stringContaining('"Default Blocklist" is switched off'), code: 'SOFTWARE_DEFAULT_LIST_OFF', lists: ['Default Blocklist'] },
      });
    }
  });

  it('no list would decide a device: refused as before', async () => {
    await device();
    await other(atSite(w.siteA1.id));
    expect(await storesNothing(() => deny())).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' } });
  });

  const CATALOG = '11111111-1111-4111-8111-111111111111';
  beforeEach(async () => {
    await getTestDb().insert(softwareCatalog).values({ id: CATALOG, orgId, name: 'Example Suite' }).onConflictDoNothing();
  });
  it.each<[string, Body, Body]>([
    ['a wildcard', { name: 'Example*' }, {}],
    ['a rule without a vendor', { name: APP.name }, {}],
    ['a shared catalog item', { name: 'Example Suite', catalogId: CATALOG }, { catalogId: CATALOG }],
  ])('another required rule covers the title (%s): SOFTWARE_TITLE_REQUIRED', async (_what, rule, row) => {
    const id = await device();
    await installed(id, APP, row);
    await installed(id, { name: 'Free Tool', vendor: 'Free Corp' });
    await list({}, [atOrg()]);
    await list({ rules: rules([rule]) }, undefined, 'Allowlist');
    for (const act of [() => deny(), () => keepRemoving()]) {
      const { status, body } = await storesNothing(act);
      expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_TITLE_REQUIRED', error: expect.stringContaining(`"${rule.name}"`), titles: [APP] } });
    }
    const many = await bulk([APP, { name: 'Free Tool', vendor: 'Free Corp' }]);
    expect(many).toMatchObject({ status: 200, body: { succeeded: 1, skipped: 1, skippedReasons: { SOFTWARE_TITLE_REQUIRED: 1 } } });
    expect(softwareOf(await stored()).map((entry) => entry.name)).toEqual([OTHER_RULE.name, 'Free Tool']);
    // The same rule as a permission does not require the title.
    await getTestDb().update(softwarePolicies).set({ rules: rules([{ ...rule, permittedOnly: true }]) }).where(eq(softwarePolicies.name, 'Default Allowlist'));
    expect((await deny()).status).toBe(200);
  });

  it('software that Breeze manages: SOFTWARE_MANAGED_BY_POLICY, and in bulk the others are written', async () => {
    const id = await device();
    await installed(id, APP);
    await installed(id, { name: 'Free Tool', vendor: 'Free Corp' });
    await list({}, [atOrg()]);
    const securityId = await config({ name: 'Security baseline', assignments: [atOrg()] });
    const [link] = await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: securityId, featureType: 'security_agents', inlineSettings: {} }).returning({ id: configPolicyFeatureLinks.id });
    await getTestDb().insert(softwarePolicies).values({
      orgId, name: 'Managed', mode: 'allowlist', rules: rules([APP]), isActive: true, enforceMode: true, managedByLinkId: link!.id,
    });
    for (const act of [() => deny(), () => keepRemoving()]) {
      const { status, body } = await storesNothing(act);
      expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_MANAGED_BY_POLICY', error: expect.stringContaining('"Security baseline"'), configPolicyName: 'Security baseline', titles: [APP] } });
    }
    expect(await bulk([APP, { name: 'Free Tool', vendor: 'Free Corp' }])).toMatchObject({
      status: 200, body: { succeeded: 1, skipped: 1, skippedReasons: { SOFTWARE_MANAGED_BY_POLICY: 1 } },
    });
    // Nothing left to write: no question, and nothing stored.
    expect(await storesNothing(() => bulk())).toMatchObject({ status: 200, body: { succeeded: 0, skipped: 1 } });
  });

  describe('the write itself brings a title under the management of Breeze', () => {
    const FREE = { name: 'Free Tool', vendor: 'Free Corp' };
    /** The default configuration policy holds a security agents setting for `title`, and is assigned nowhere. */
    async function unassignedSetting(title = APP) {
      const id = await device();
      await installed(id, APP);
      await installed(id, FREE);
      const configId = await config({ name: 'Default Blocklist Config' });
      const [link] = await getTestDb().insert(configPolicyFeatureLinks)
        .values({ configPolicyId: configId, featureType: 'security_agents', inlineSettings: {} }).returning({ id: configPolicyFeatureLinks.id });
      await getTestDb().insert(softwarePolicies).values({
        orgId, name: 'Managed', mode: 'allowlist', rules: rules([title]), isActive: true, enforceMode: true, managedByLinkId: link!.id,
      });
      return id;
    }
    const refused = { status: 409, body: { code: 'SOFTWARE_MANAGED_BY_POLICY', configPolicyName: 'Default Blocklist Config', titles: [APP] } };

    it('one title is refused, and nothing is stored', async () => {
      const id = await unassignedSetting();
      const remove = () => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true });
      for (const act of [() => deny(), () => keepRemoving(), remove]) expect(await storesNothing(act)).toMatchObject(refused);
      // Another title is denied, and only then the setting is in force.
      expect((await post('/deny', { softwareName: FREE.name, vendor: FREE.vendor })).status).toBe(201);
      expect(await storesNothing(() => deny())).toMatchObject(refused);
    });

    it('in bulk it is skipped, and the others are written', async () => {
      await unassignedSetting();
      expect(await storesNothing(() => bulk())).toMatchObject({ status: 200, body: { succeeded: 0, skipped: 1, skippedReasons: { SOFTWARE_MANAGED_BY_POLICY: 1 } } });
      expect(await bulk([APP, FREE])).toMatchObject({ status: 200, body: { succeeded: 1, skipped: 1, skippedReasons: { SOFTWARE_MANAGED_BY_POLICY: 1 } } });
      expect(softwareOf(await stored())).toEqual([{ ...FREE, since: expect.any(String) }]);
      const audited = await getTestDb().select({ action: softwarePolicyAudit.action, details: softwarePolicyAudit.details }).from(softwarePolicyAudit);
      expect(audited.map((row) => (row.details as Body).softwareName)).toEqual([FREE.name]);
    });

    it('a title that is refused is not asked about, and the question of the others takes one yes', async () => {
      await unassignedSetting();
      await other();
      expect(await storesNothing(() => deny())).toMatchObject(refused);
      const question = await storesNothing(() => bulk([APP, FREE]));
      expect(question).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED', titleCount: 1 } });
      expect(await bulk([APP, FREE], { confirm: { takeover: question.body.confirmCode } }))
        .toMatchObject({ status: 200, body: { succeeded: 1, skipped: 1, skippedReasons: { SOFTWARE_MANAGED_BY_POLICY: 1 } } });
      expect(softwareOf(await stored()).map((rule) => rule.name)).toEqual([FREE.name]);
    });
  });

  it('the takeover question counts the titles that will be written, not the ones it skips', async () => {
    const id = await device();
    const required = { name: 'Zoom Rooms', vendor: 'Zoom' };
    const second = { name: 'Second Tool', vendor: 'Second Corp' };
    for (const title of [APP, required, second]) await installed(id, title);
    await other();
    await list({ rules: rules([{ name: 'Zoom*', vendor: null }]) }, undefined, 'Allowlist');
    const { status, body } = await storesNothing(() => bulk([APP, required, second]));
    expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED', titleCount: 2 } });
  });
});

describe('what the rule covers', () => {
  it('every allow rule of the title goes, required ones too, from each active list', async () => {
    await device();
    const other = { name: 'Other Tool' };
    await list({ rules: rules([other], { approved: [APP, other] }) }, [atOrg()]);
    await list({ rules: rules([APP, { ...APP, minVersion: '2' }, { ...APP, permittedOnly: true }, other]) }, undefined, 'Allowlist');
    expect((await deny()).status).toBe(200);
    expect(softwareOf(await stored('Default Allowlist'))).toEqual([other]);
    expect((await stored())!.rules).toMatchObject({ software: [other, APP], approved: [other] });
  });

  it('a denial with a version limit stays with its flag, and a new rule covers the rest, with a since of its own', async () => {
    await device();
    const limited = { ...APP, maxVersion: '3', autoRemove: true, since: SINCE };
    await list({ rules: rules([limited]) }, [atOrg()]);
    const before = Date.now();
    expect((await deny()).status).toBe(200);
    const [first, added, ...more] = softwareOf(await stored());
    expect([first, more]).toEqual([limited, []]);
    expect(added).toEqual({ ...APP, since: expect.any(String) });
    expect(Date.parse(added!.since)).toBeGreaterThanOrEqual(before);
    // The title is denied in every version now.
    await storesNothing(async () => expect((await deny()).status).toBe(200));
  });

  it('a row without a vendor, and the name with a vendor in the inventory: asked with those rows', async () => {
    const id = await device();
    for (const vendor of [null, 'Zeta', 'Alpha']) await installed(id, { name: APP.name, vendor });
    await installed(await device(w.siteB.id, w.orgB.id), { name: APP.name, vendor: 'Elsewhere' }, {}, w.orgB.id);
    await list({}, [atOrg()]);
    const without = { vendor: undefined };
    const first = await storesNothing(() => deny(without));
    expect(first).toEqual({
      status: 409,
      body: {
        error: expect.stringContaining('This also denies'), code: 'SOFTWARE_DENY_OTHER_VENDORS',
        titles: [{ name: APP.name, vendor: 'Alpha' }, { name: APP.name, vendor: 'Zeta' }], titleCount: 2, policyName: 'Default Blocklist',
        confirmCode: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    });
    expect((await storesNothing(() => bulk([{ name: APP.name }]))).body.code).toBe('SOFTWARE_DENY_OTHER_VENDORS');
    // Another vendor appears: a new question.
    await installed(id, { name: APP.name, vendor: 'Beta' });
    const second = await storesNothing(() => deny({ ...without, confirm: { otherVendors: first.body.confirmCode } }));
    expect(second.body.titles).toHaveLength(3);
    expect((await deny({ ...without, confirm: { otherVendors: second.body.confirmCode } })).status).toBe(200);
    // Denied from every vendor already: nothing to ask, but keep removing starts something new.
    expect((await deny(without)).status).toBe(200);
    const keep = await storesNothing(() => keepRemoving({ titles: [{ name: APP.name }] }));
    expect(keep.body.code).toBe('SOFTWARE_DENY_OTHER_VENDORS');
    expect(keep.body.confirmCode).not.toBe(second.body.confirmCode);
  });

  it('both questions, one after the other, and one request answers both', async () => {
    await installed(await device(), { name: APP.name, vendor: 'Alpha' });
    await other();
    const ask = (confirm?: Body) => deny({ vendor: undefined, ...(confirm ? { confirm } : {}) });
    const vendors = (await ask()).body;
    expect(vendors.code).toBe('SOFTWARE_DENY_OTHER_VENDORS');
    const takeover = (await ask({ otherVendors: vendors.confirmCode })).body;
    expect(takeover.code).toBe('SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED');
    expect((await storesNothing(() => ask({ takeover: takeover.confirmCode }))).body.code).toBe('SOFTWARE_DENY_OTHER_VENDORS');
    expect((await ask({ otherVendors: vendors.confirmCode, takeover: takeover.confirmCode })).status).toBe(201);
  });
});

describe('in force', () => {
  it.each([['deny', deny], ['keep removing', keepRemoving]] as const)('the devices the list gained start their wait now (%s)', async (_way, act) => {
    const [gained, kept] = [await device(), await device(w.siteA2.id)];
    await other();
    const listId = await list({}, undefined);
    await config({ name: 'Second', link: listId, assignments: [atSite(w.siteA2.id)] });
    const old = new Date('2026-01-01T00:00:00Z');
    await getTestDb().insert(softwareComplianceStatus).values([gained, kept].map((deviceId) => ({
      deviceId, policyId: listId, status: 'violation' as const, lastChecked: old, inForceSince: old, outOfForceAt: deviceId === gained ? old : null,
    })));
    const before = new Date();
    const { body } = await act();
    expect(body.takeover).toMatchObject({ gainedDeviceCount: 1 });
    expect((await act({ confirm: { takeover: body.confirmCode } })).status).toBe(200);
    const rows = new Map((await getTestDb().select().from(softwareComplianceStatus)).map((row) => [row.deviceId, row]));
    expect(rows.get(gained)!.outOfForceAt).toBeNull();
    expect(rows.get(gained)!.inForceSince!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(rows.get(kept)!.inForceSince).toEqual(old);
  });
});

describe('a device that the list takes over is held by another writer', () => {
  it.each([
    ['keep removing', (_id: string, confirm?: Body) => keepRemoving(confirm ? { confirm } : {})],
    ['a removal with keep removing', (id: string, confirm?: Body) => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true, ...(confirm ? { confirm } : {}) })],
  ] as const)('its wait cannot be started, so nothing is stored and nothing is queued (%s)', async (_way, act) => {
    const id = await device();
    await installed(id, APP);
    await other();
    const listId = await list();
    const old = new Date('2026-01-01T00:00:00Z');
    await getTestDb().insert(softwareComplianceStatus).values({ deviceId: id, policyId: listId, status: 'violation', lastChecked: old, inForceSince: old });
    const { body } = await act(id);
    const held = await storesNothing(() => getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM software_compliance_status WHERE device_id = ${id}::uuid FOR UPDATE`);
      return act(id, { takeover: body.confirmCode });
    }));
    expect(held).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } });
    expect(scheduleSoftwareComplianceCheck).not.toHaveBeenCalled();
    expect((await act(id, { takeover: body.confirmCode })).status).toBe(200);
    expect(scheduleSoftwareComplianceCheck).toHaveBeenCalledTimes(1);
    // The command of the undone removal has no audit either; that of the stored one has.
    const commands = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands);
    const audited = async () => (await getTestDb().select({ details: auditLogs.details }).from(auditLogs)
      .where(eq(auditLogs.action, 'agent.command.software_uninstall'))).map((row) => (row.details as Body).commandId);
    const stillThere = commands.map((command) => command.id);
    await vi.waitFor(async () => { expect(await audited()).toEqual(expect.arrayContaining(stillThere)); }, { timeout: 5_000 });
    expect(await audited()).toHaveLength(stillThere.length);
    expect((await getTestDb().select().from(softwareComplianceStatus))[0]!.inForceSince!.getTime()).toBeGreaterThan(old.getTime());
  });
});

describe('rows stay inside the organization', () => {
  it('a Deny in A, with yes and without, leaves the rows of every other owner as they are', async () => {
    await device();
    await device(w.siteB.id, w.orgB.id);
    await other();
    const inB = await insertListPolicy({ orgId: w.orgB.id }, { mode: 'blocklist', rules: { software: [OTHER_RULE] } });
    await getTestDb().update(softwarePolicies).set({ name: 'Default Blocklist' }).where(eq(softwarePolicies.id, inB));
    const before = await everything();
    const { body } = await storesNothing(() => deny());
    expect((await deny({ confirm: { takeover: body.confirmCode } })).status).toBe(201);
    const after = await everything();
    for (const key of Object.keys(before) as Array<keyof typeof before>) {
      const added = (after[key] as Array<{ id: string; orgId?: string | null }>).filter((row) => !before[key].some((known) => known.id === row.id));
      expect((after[key] as Array<{ id: string }>).filter((row) => before[key].some((known) => known.id === row.id))).toEqual(before[key]);
      for (const row of added) if ('orgId' in row) expect(row.orgId).toBe(orgId);
    }
    expect(after.policies.length).toBe(before.policies.length + 1);
  });

  it('a code from organization B does not open a write in A', async () => {
    await world();
    const first = w;
    await device();
    await other();
    const codeOfA = (await deny()).body.confirmCode as string;
    await world();
    await device();
    await other();
    expect(w.a.organization.id).not.toBe(first.a.organization.id);
    const answer = await storesNothing(() => deny({ confirm: { takeover: codeOfA } }));
    expect(answer).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED' } });
    expect(answer.body.confirmCode).not.toBe(codeOfA);
  });

  it('a site-limited person is refused, with a code and without', async () => {
    await device();
    await other();
    const { body } = await deny();
    for (const confirm of [undefined, { takeover: body.confirmCode }]) {
      const answer = await storesNothing(() => deny(confirm ? { confirm } : {}, w.siteLimited));
      expect(answer.status).toBe(403);
      expect(answer.body).not.toHaveProperty('takeover');
    }
  });
});
