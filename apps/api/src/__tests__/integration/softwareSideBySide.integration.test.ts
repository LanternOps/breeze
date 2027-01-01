/**
 * Approved and denied titles side by side (#15443, spec
 * vuln-patch/2026-12-27-approve-and-deny-side-by-side), on real rows through the
 * production routes and the real compliance pass:
 *  - both answers stay stored whatever list the organization uses, in either order;
 *  - nothing is added to `approved` or `denied` while an older server may run,
 *    and no answer is made weaker by that, also on the devices of a second list;
 *  - a Deny on the Default Allowlist asks for the same rights as one on the blocklist;
 *  - "all matching" and the write agree, and "keep removing" stays off the allowlist.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Readiness = import('../../services/serverFeatures').FeatureReadiness;
/** The answers of the two checks of one request, in order; the last one repeats. 'real' asks the real check. */
const servers = vi.hoisted(() => ({ answers: ['real'] as Array<'real' | Readiness | (() => Promise<Readiness | 'real'>)>, asked: 0 }));
vi.mock('../../services/serverFeatures', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/serverFeatures')>();
  return {
    ...actual,
    serverFeatureReady: async (...args: Parameters<typeof actual.serverFeatureReady>) => {
      const next = servers.answers[Math.min(servers.asked, servers.answers.length - 1)]!;
      servers.asked += 1;
      const answer = typeof next === 'function' ? await next() : next;
      return answer === 'real' ? actual.serverFeatureReady(...args) : answer;
    },
  };
});
const queued = vi.hoisted(() => ({ uninstalls: [] as string[] }));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => { queued.uninstalls.push(...deviceIds); return deviceIds.length; }),
}));
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, softwareComplianceStatus, softwareInventory,
  softwarePolicies, softwarePolicyAudit, softwareRemovalRuns, type SoftwarePolicyRulesDefinition, type SoftwarePolicyViolation,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { registerSoftwareInventoryTools } from '../../services/aiToolsSoftwareInventory';
import { getRedis } from '../../services/redis';
import { denyInventorySoftware } from '../../services/softwareInventoryPolicy';
import { createDevice } from './db-utils';
import { getTestDb } from './setup';
import { inToolContext, LIST_EDITOR, seedListAnswersWorld, toolAuth, type ListAnswersWorld, type RolePermission } from './softwareListAnswers.fixtures';

type Body = Record<string, any>;
type Title = { name: string; vendor?: string | null };
type Kind = 'Blocklist' | 'Allowlist';
const CORP = 'Example Corp';
const APPROVED = ['Reader', 'Notes', 'Mail', 'Chat', 'Maps'].map((name) => ({ name, vendor: CORP }));
const DENIED = ['Toolbar', 'Miner', 'Game'].map((name) => ({ name, vendor: CORP }));
const UNNAMED = { name: 'Unnamed App', vendor: 'Someone' };
const APP = DENIED[0]!;
const READY: Readiness = { ok: true };
const OLD: Readiness = { ok: false, reason: 'old_process' };
const NOT_READY = { error: 'Some servers are still being updated. Try again in a few minutes.', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' };
const EXECUTE: RolePermission = { resource: 'devices', action: 'execute' };

const app = new Hono();
app.route('/software-inventory', softwareInventoryRemovalRoutes);
app.route('/software-inventory', softwareInventoryRoutes);

let w: ListAnswersWorld;
let orgId: string;
async function world(permissions: RolePermission[] = [...LIST_EDITOR, EXECUTE]) {
  w = await seedListAnswersWorld(permissions);
  orgId = w.a.organization.id;
}
const say = (...answers: typeof servers.answers) => { servers.answers = answers; servers.asked = 0; };
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  say(READY);
  queued.uninstalls.length = 0;
  await world();
});

async function post(path: string, body: unknown, token = w.a.token): Promise<{ status: number; body: Body }> {
  servers.asked = 0;
  const res = await app.request(`/software-inventory${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) as Body }; } catch { return { status: res.status, body: { text } }; }
}
const bulk = (action: string, titles: Title[], token?: string) => post('/bulk', { action, titles }, token);
const single = (action: 'approve' | 'deny' | 'clear', title: Title = APP, token?: string) => post(`/${action}`, { softwareName: title.name, vendor: title.vendor }, token);

async function device(titles: Title[] = [APP], siteId = w.siteA1.id): Promise<string> {
  const { id } = await createDevice({ orgId, siteId });
  if (titles.length) await getTestDb().insert(softwareInventory).values(titles.map((title) => ({ orgId, deviceId: id, version: '1.0', lastSeen: new Date(), ...title })));
  return id;
}

type Level = { level: 'organization' | 'site' | 'device'; targetId: string; priority?: number };
/** A default list of the organization, in force at `at`, or stored only. */
async function list(kind: Kind, rules: Partial<SoftwarePolicyRulesDefinition> = {}, at?: Level, over: Partial<typeof softwarePolicies.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(softwarePolicies).values({
    orgId, name: `Default ${kind}`, mode: kind === 'Blocklist' ? 'blocklist' : 'allowlist', rules: { software: [], ...rules } as SoftwarePolicyRulesDefinition, ...over,
  }).returning({ id: softwarePolicies.id });
  if (at) {
    const name = over.name ? `Config ${randomUUID().slice(0, 8)}` : `Default ${kind} Config`;
    const [config] = await getTestDb().insert(configurationPolicies).values({ orgId, name, status: 'active' }).returning({ id: configurationPolicies.id });
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: row!.id });
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: config!.id, ...at });
  }
  return row!.id;
}
const atOrg = (priority?: number): Level => ({ level: 'organization', targetId: orgId, ...(priority === undefined ? {} : { priority }) });
/** The allowlist wins every device, whatever the Deny links at the organization. */
const atSite = (): Level => ({ level: 'site', targetId: w.siteA1.id });

const rowOf = async (kind: Kind) => (await getTestDb().select().from(softwarePolicies)
  .where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, `Default ${kind}`))))[0];
/** The names in each array of a default list; null = there is no such list. An empty `approved` or `denied` is none. */
async function names(kind: Kind) {
  const rules = (await rowOf(kind))?.rules as Record<string, Array<{ name: string }>> | undefined;
  return rules ? Object.fromEntries(['software', 'approved', 'denied'].flatMap((key) => (rules[key] && (key === 'software' || rules[key].length > 0) ? [[key, rules[key].map((rule) => rule.name)]] : []))) : null;
}
const only = (titles: Title[]) => titles.map((title) => title.name);

async function everything() {
  const pg = getTestDb();
  return {
    policies: await pg.select().from(softwarePolicies).orderBy(asc(softwarePolicies.id)),
    configs: await pg.select().from(configurationPolicies).orderBy(asc(configurationPolicies.id)),
    links: await pg.select().from(configPolicyFeatureLinks).orderBy(asc(configPolicyFeatureLinks.id)),
    assignments: await pg.select().from(configPolicyAssignments).orderBy(asc(configPolicyAssignments.id)),
    commands: await pg.select().from(deviceCommands).orderBy(asc(deviceCommands.id)),
    runs: await pg.select().from(softwareRemovalRuns).orderBy(asc(softwareRemovalRuns.id)),
    audits: await pg.select().from(softwarePolicyAudit).orderBy(asc(softwarePolicyAudit.id)),
  };
}
async function storesNothing<T>(act: () => Promise<T>): Promise<T> {
  const before = await everything();
  const answer = await act();
  expect(await everything()).toEqual(before);
  return answer;
}

/** One compliance pass over every active policy: the titles it finds unauthorized, and the devices it uninstalls on. */
async function pass() {
  queued.uninstalls.length = 0;
  const active = await getTestDb().select({ id: softwarePolicies.id, generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.isActive, true));
  for (const { id, generation } of active) {
    await runOutsideDbContext(() => withSystemDbAccessContext(() => processCheckPolicy({ type: 'check-policy', policyId: id, generation })));
  }
  const rows = await getTestDb().select({ violations: softwareComplianceStatus.violations }).from(softwareComplianceStatus);
  const findings = rows.flatMap((row) => ((row.violations ?? []) as SoftwarePolicyViolation[]).map((found) => `${found.type} ${found.software?.name ?? found.rule?.name}`)).sort();
  return { findings, uninstalls: [...queued.uninstalls] };
}

/** What the organization uses before its first answer. */
const LISTS: Record<string, { make: () => Promise<unknown>; stored: { Blocklist: unknown; Allowlist: unknown }; unnamed: boolean }> = {
  none: { make: async () => undefined, stored: { Blocklist: { software: only(DENIED), approved: only(APPROVED) }, Allowlist: null }, unnamed: false },
  blocklist: { make: () => list('Blocklist', {}, atOrg()), stored: { Blocklist: { software: only(DENIED), approved: only(APPROVED) }, Allowlist: null }, unnamed: false },
  'strict allowlist': { make: () => list('Allowlist', {}, atSite()), stored: { Blocklist: null, Allowlist: { software: only(APPROVED), denied: only(DENIED) } }, unnamed: true },
  'open allowlist': { make: () => list('Allowlist', { allowUnknown: true }, atSite()), stored: { Blocklist: null, Allowlist: { software: only(APPROVED), denied: only(DENIED) } }, unnamed: false },
};

describe('five approved and three denied titles', () => {
  const orders = ['approve first', 'deny first'] as const;
  it.each(Object.keys(LISTS).flatMap((name) => orders.map((order) => [name, order] as const)))('%s, %s: both answers stay, and the pass finds the denied ones', async (name, order) => {
    const { make, stored, unnamed } = LISTS[name]!;
    await device([...APPROVED, ...DENIED, UNNAMED]);
    await make();
    const acts = [() => bulk('approve', APPROVED), () => bulk('deny', DENIED)];
    for (const act of order === 'approve first' ? acts : acts.reverse()) {
      const { status, body } = await act();
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ skipped: 0, failed: 0, unchanged: 0 });
    }
    expect({ Blocklist: await names('Blocklist'), Allowlist: await names('Allowlist') }).toEqual(stored);
    const expected = [...only(DENIED), ...(unnamed ? [UNNAMED.name] : [])].map((title) => `unauthorized ${title}`).sort();
    expect((await pass()).findings).toEqual(expected);

    // A server of the older version reads the same rows without the two arrays: nothing that is not found here.
    await getTestDb().update(softwarePolicies).set({
      rules: sql`${softwarePolicies.rules} - 'approved' - 'denied'`, approvalGeneration: sql`${softwarePolicies.approvalGeneration} + 1`,
    });
    expect(expected).toEqual(expect.arrayContaining((await pass()).findings));
  });

  it('a second answer takes the first one back on every list, and Clear removes both', async () => {
    await device();
    await list('Blocklist', {}, atOrg());
    await list('Allowlist');
    expect((await single('approve')).body).toMatchObject({ approval: 'allowed' });
    expect([await names('Blocklist'), await names('Allowlist')]).toEqual([{ software: [], approved: [APP.name] }, { software: [APP.name] }]);
    expect((await single('deny')).status).toBe(200);
    expect([await names('Blocklist'), await names('Allowlist')]).toEqual([{ software: [APP.name] }, { software: [], denied: [APP.name] }]);
    expect((await single('approve')).status).toBe(200);
    expect([await names('Blocklist'), await names('Allowlist')]).toEqual([{ software: [], approved: [APP.name] }, { software: [APP.name] }]);
    expect((await single('clear')).body.cleared).toBe(true);
    expect([await names('Blocklist'), await names('Allowlist')]).toEqual([{ software: [] }, { software: [] }]);
  });

  it('the first Approve makes a Default Blocklist for the record: it is linked to nothing and decides no device', async () => {
    await device();
    expect((await single('approve')).status).toBe(201);
    expect(await names('Blocklist')).toEqual({ software: [], approved: [APP.name] });
    const { configs, links, assignments } = await everything();
    expect({ configs, links, assignments }).toEqual({ configs: [], links: [], assignments: [] });
    expect(await pass()).toEqual({ findings: [], uninstalls: [] });
  });
});

describe('while an older server may run', () => {
  const blocklist = (rules?: Partial<SoftwarePolicyRulesDefinition>) => () => list('Blocklist', rules, atOrg());
  const allowlist = (rules?: Partial<SoftwarePolicyRulesDefinition>) => () => list('Allowlist', rules, atSite());
  const both = (block?: Partial<SoftwarePolicyRulesDefinition>, allow?: Partial<SoftwarePolicyRulesDefinition>) => async () => {
    await list('Allowlist', allow);
    await list('Blocklist', block, atOrg());
  };
  /** The allowlist at `site` with a device of its own there, the blocklist at the organization. */
  const twoSites = (allow: Partial<SoftwarePolicyRulesDefinition>, ownDevice = true) => async () => {
    if (ownDevice) await device([APP], w.siteA2.id);
    await list('Allowlist', { allowUnknown: true, ...allow }, { level: 'site', targetId: w.siteA2.id });
    await list('Blocklist', {}, atOrg());
  };
  const PERMITS = { software: [{ ...APP, permittedOnly: true }] };
  type Lists = [blocklist: unknown, allowlist: unknown];
  const [T, ON] = [APP.name, { software: [APP] }];
  const refused = 'refused' as const;

  /**
   * answer, list state, the lists after it with every server ready, with an older
   * one, and with an older one that only the check before the write sees, if that
   * is not the same ('refused' = nothing stored).
   */
  const TABLE: Array<['approve' | 'deny' | 'clear', string, () => Promise<unknown>, Lists, Lists | typeof refused, (typeof refused)?]> = [
    ['approve', 'no list', async () => undefined, [{ software: [], approved: [T] }, null], refused],
    ['approve', 'a blocklist', blocklist(), [{ software: [], approved: [T] }, null], refused],
    ['approve', 'a blocklist that denies it', blocklist(ON), [{ software: [], approved: [T] }, null], refused],
    ['approve', 'an allowlist', allowlist(), [null, { software: [T] }], [null, { software: [T] }]],
    ['approve', 'an allowlist that denies it', allowlist({ denied: [APP] }), [null, { software: [T] }], [null, { software: [T] }]],
    ['approve', 'both, denied on the blocklist', both(ON), [{ software: [], approved: [T] }, { software: [T] }], refused],
    ['deny', 'no list', async () => undefined, [{ software: [T] }, null], [{ software: [T] }, null]],
    ['deny', 'a blocklist', blocklist(), [{ software: [T] }, null], [{ software: [T] }, null]],
    ['deny', 'a blocklist that approves it', blocklist({ approved: [APP] }), [{ software: [T] }, null], [{ software: [T] }, null]],
    ['deny', 'an allowlist that decides', allowlist(), [null, { software: [], denied: [T] }], refused],
    ['deny', 'an allowlist that decides and permits it', allowlist({ software: [{ ...APP, permittedOnly: true }] }), [null, { software: [], denied: [T] }], refused],
    ['deny', 'both, the blocklist decides', both({}, PERMITS), [{ software: [T] }, { software: [], denied: [T] }], [{ software: [T] }, { software: [] }], refused],
    ['deny', 'both, each decides a site, and the allowlist permits it', twoSites(PERMITS), [{ software: [T] }, { software: [], denied: [T] }], refused],
    ['deny', 'both, each decides a site, and the allowlist denies it already', twoSites({ denied: [APP] }), [{ software: [T] }, { software: [], denied: [T] }], [{ software: [T] }, { software: [], denied: [T] }]],
    ['deny', 'both, the allowlist is assigned to a site without a device', twoSites(PERMITS, false), [{ software: [T] }, { software: [], denied: [T] }], [{ software: [T] }, { software: [] }], refused],
    ['clear', 'both, in both arrays', both({ approved: [APP] }, { denied: [APP] }), [{ software: [] }, { software: [] }], [{ software: [] }, { software: [] }]],
  ];
  const cases = TABLE.flatMap(([answer, state, make, ready, old, late]) => [
    [answer, state, 'ready', make, ready, [READY]] as const,
    [answer, state, 'not ready', make, old, [OLD]] as const,
    [answer, state, 'not ready at the second check', make, late ?? old, [READY, OLD]] as const,
  ]);

  it.each(cases)('%s with %s, %s', async (answer, _state, _when, make, expected, answers) => {
    await device();
    await make();
    say(...answers);
    const act = () => single(answer);
    if (expected === refused) {
      expect(await storesNothing(act)).toEqual({ status: 409, body: NOT_READY });
      return;
    }
    const { status, body } = await act();
    expect(status, JSON.stringify(body)).toBeLessThan(300);
    expect([await names('Blocklist'), await names('Allowlist')]).toEqual(expected);
  });

  // "Keep removing" refuses a permitted title by another code, so its title is one that the allowlist does not name.
  const [, ALREADY, NAMED_NOWHERE] = DENIED as [Title, Title, Title];
  it.each([
    ['a bulk Deny of which one title is denied there already', () => bulk('deny', [ALREADY, APP])],
    ['"keep removing"', () => post('/keep-removing', { titles: [NAMED_NOWHERE] })],
    ['a removal with "keep removing"', (id: string) => post('/remove', { ...NAMED_NOWHERE, deviceIds: [id], keepRemoving: true })],
  ] as Array<[string, (id: string) => ReturnType<typeof post>]>)('each list decides a site: %s is refused whole', async (_name, act) => {
    const id = await device([APP, ALREADY, NAMED_NOWHERE]);
    await twoSites({ ...PERMITS, denied: [ALREADY] } as never)();
    say(OLD);
    const { status, body } = await storesNothing(() => act(id));
    expect({ status, body }).toMatchObject({ status: 409, body: { code: NOT_READY.code } });
  });

  it.each([
    ['the blocklist', () => both({}, PERMITS)(), 'Blocklist'],
    ['the allowlist', () => list('Allowlist', {}, atSite()), 'Allowlist'],
  ] as const)('an older server that starts while a Deny on %s waits for a configuration policy is seen: refused, nothing stored', async (_name, make, kind) => {
    await device();
    await make();
    let older = false;
    say(async () => (older ? OLD : READY));
    const before = await everything();
    let answer!: ReturnType<typeof single>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM configuration_policies WHERE name = ${`Default ${kind} Config`} FOR UPDATE`);
      answer = single('deny');
      await vi.waitFor(async () => {
        const waiting = await getTestDb().execute(sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 15_000, interval: 20 });
      older = true;
    });
    expect(await answer).toEqual({ status: 409, body: NOT_READY });
    expect(servers.asked).toBe(2);
    expect(await everything()).toEqual(before);
  });

  it.each(['old_process', 'no_process', 'no_worker', 'unreadable', 'too_soon'] as const)('every reason is the same refusal, and names no server: %s', async (reason) => {
    await device();
    await list('Blocklist', { software: [APP] }, atOrg());
    say({ ok: false, reason });
    for (const act of [() => single('approve'), () => bulk('approve', [APP])]) {
      expect(await storesNothing(act)).toEqual({ status: 409, body: NOT_READY });
    }
  });

  it('the real check, without a worker of this version: refused', async () => {
    await device();
    say('real');
    expect(await storesNothing(() => single('approve'))).toEqual({ status: 409, body: NOT_READY });
  });

  it.each([
    ['approve', () => list('Blocklist', { software: [APP] }, atOrg())],
    ['deny', () => list('Allowlist', {}, atSite())],
  ] as const)('a Redis that stops answering inside the transaction (%s): refused after about a second, nothing stored, no lock left', async (answer, make) => {
    await device();
    await make();
    let pausedAt = 0;
    say(READY, async () => {
      // Every command of every client waits from here on, as with a Redis that hangs.
      await getRedis()!.call('CLIENT', 'PAUSE', '2500', 'ALL');
      pausedAt = Date.now();
      return 'real';
    });
    const before = await everything();
    const response = await single(answer);
    const waited = Date.now() - pausedAt;
    expect(response).toEqual({ status: 409, body: NOT_READY });
    expect(pausedAt).toBeGreaterThan(0);
    expect(waited).toBeGreaterThanOrEqual(950);
    expect(waited).toBeLessThan(2_000);
    await getTestDb().transaction(async (tx) => {
      const [lock] = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`software-default-lists:${orgId}`}, 0)) AS free`) as unknown as Array<{ free: boolean }>;
      expect(lock!.free).toBe(true);
      await tx.execute(sql`SELECT id FROM software_policies FOR UPDATE NOWAIT`);
      await tx.execute(sql`SELECT id FROM configuration_policies FOR UPDATE NOWAIT`);
    });
    expect(await everything()).toEqual(before);
    // Redis answers again before the next test.
    await getRedis()!.ping();
  }, 30_000);
});

describe('a Deny on the Default Allowlist', () => {
  const armed = { enforceMode: true, remediationOptions: { autoUninstall: true } };
  /** The service without the routes: each route asks for MFA itself, before the service runs. */
  const withoutMfa = (actor: 'user' | 'ai') => inToolContext(w.a, () => denyInventorySoftware({
    auth: { ...toolAuth(w.a), token: { mfa: false } } as never, orgId, softwareName: APP.name, vendor: CORP, actorUserId: w.a.user.id, actor, audit: () => {},
  }));
  async function assistant(action: string): Promise<Body> {
    const registry: Parameters<typeof registerSoftwareInventoryTools>[0] = new Map();
    registerSoftwareInventoryTools(registry);
    servers.asked = 0;
    return JSON.parse(await inToolContext(w.a, () => registry.get('manage_software_inventory')!
      .handler({ action, orgId, softwareName: APP.name, vendor: APP.vendor }, toolAuth(w.a))) as string) as Body;
  }

  it('on a list that uninstalls by itself it needs devices.execute and MFA: single, bulk, and the assistant', async () => {
    await world(LIST_EDITOR);
    await device();
    await list('Allowlist', { software: [{ name: 'Kept', permittedOnly: true }], allowUnknown: true }, atSite(), armed);
    for (const act of [() => single('deny'), () => bulk('deny', [APP])]) {
      expect(await storesNothing(act)).toMatchObject({ status: 403, body: { code: 'ARM_REMOVE_EXECUTE_DENIED' } });
    }
    expect(await storesNothing(() => assistant('deny'))).toMatchObject({ error: expect.stringContaining('devices.execute') });

    await world();
    await device();
    await list('Allowlist', { software: [{ name: 'Kept', permittedOnly: true }], allowUnknown: true }, atSite(), armed);
    expect((await pass()).uninstalls).toEqual([]);
    for (const actor of ['user', 'ai'] as const) {
      expect(await storesNothing(() => withoutMfa(actor))).toMatchObject({ status: 403, body: { code: 'MFA_REQUIRED' } });
    }
    expect((await single('deny')).status).toBe(200);
    expect(await names('Allowlist')).toEqual({ software: ['Kept'], denied: [APP.name] });
    expect((await pass()).uninstalls).toHaveLength(1);
    // The assistant of the same person, once the title is off the list again.
    expect((await single('clear')).status).toBe(200);
    expect(await assistant('deny')).toMatchObject({ success: true });
    expect(await names('Allowlist')).toEqual({ software: ['Kept'], denied: [APP.name] });
  });

  it('links nothing and creates no blocklist, and a blocklist that is stored holds the denial too', async () => {
    await device();
    const allowId = await list('Allowlist', {}, atSite());
    const { configs, links, assignments } = await everything();
    expect((await single('deny')).body).toEqual({ success: true, policyId: allowId });
    expect(await names('Blocklist')).toBeNull();
    await list('Blocklist');
    expect((await single('deny', DENIED[1]!)).status).toBe(200);
    expect(await names('Blocklist')).toEqual({ software: [DENIED[1]!.name] });
    const after = await everything();
    expect({ configs: after.configs, links: after.links, assignments: after.assignments }).toEqual({ configs, links, assignments });
  });

  it('asks for the other vendors of a title without one, and names the allowlist', async () => {
    await device([{ name: APP.name, vendor: null }, { name: APP.name, vendor: 'Vendor B' }]);
    await list('Allowlist', {}, atSite());
    const question = await storesNothing(() => single('deny', { name: APP.name }));
    expect(question).toEqual({
      status: 409,
      body: {
        error: expect.any(String), code: 'SOFTWARE_DENY_OTHER_VENDORS', confirmCode: expect.stringMatching(/^[0-9a-f]{64}$/),
        titles: [{ name: APP.name, vendor: 'Vendor B' }], titleCount: 1, policyName: 'Default Allowlist',
      },
    });
    const { status } = await post('/deny', { softwareName: APP.name, confirm: { otherVendors: question.body.confirmCode } });
    expect(status).toBe(200);
  });

  it('another policy takes the device after the Deny was placed: judged again, and nothing is stored', async () => {
    const id = await device();
    await list('Allowlist', {}, atSite());
    let other = '';
    say(READY, async () => {
      other ||= await list('Blocklist', {}, { level: 'device', targetId: id }, { name: 'Other policy' });
      return READY;
    });
    const { status, body } = await single('deny');
    expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' } });
    expect(other).not.toBe('');
    expect([await names('Blocklist'), await names('Allowlist')]).toEqual([null, { software: [] }]);
  });

  it('an allowlist that is switched off is named, and nothing is stored', async () => {
    await device();
    await list('Allowlist', {}, atSite(), { isActive: false });
    expect(await storesNothing(() => single('deny'))).toMatchObject({
      status: 409, body: { code: 'SOFTWARE_DEFAULT_LIST_OFF', lists: ['Default Allowlist'] },
    });
  });

  // Where the allowlist decides, "keep removing" goes on it: softwareKeepRemovingAllowlist.integration.test.ts.
  it('"keep removing" is refused where neither list decides, before anything is written', async () => {
    const id = await device();
    await list('Allowlist', {}, atSite());
    await list('Blocklist', {}, { level: 'device', targetId: id }, { name: 'Other policy' });
    for (const act of [
      () => post('/keep-removing', { titles: [APP] }),
      () => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true }),
    ]) {
      const { status, body } = await storesNothing(act);
      expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' } });
    }
  });
});

describe('an Approve and a Deny of one title at the same time', () => {
  const worlds: Array<[string, () => Promise<unknown>]> = [
    ['a blocklist', () => list('Blocklist', {}, atOrg())],
    ['an allowlist that decides', () => list('Allowlist', {}, atSite())],
    ['both lists', async () => { await list('Allowlist'); await list('Blocklist', {}, atOrg()); }],
  ];
  it.each(worlds.flatMap(([name, make]) => [[name, 'approve', make], [name, 'deny', make]] as const))('%s, %s arrives first: the later answer holds, in no list both', async (_name, first, make) => {
    await device();
    await make();
    const later = first === 'approve' ? 'deny' : 'approve';
    const answers: Array<Promise<{ status: number; body: Body }>> = [];
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`software-default-lists:${orgId}`}, 0))`);
      for (const [n, action] of ([first, later] as const).entries()) {
        answers.push(single(action));
        await vi.waitFor(async () => {
          const waiting = await getTestDb().execute(sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
          expect(waiting.length).toBeGreaterThanOrEqual(n + 1);
        }, { timeout: 15_000, interval: 20 });
      }
    });
    for (const { status, body } of await Promise.all(answers)) expect(status, JSON.stringify(body)).toBe(200);
    for (const [kind, yes, no] of [['Blocklist', 'approved', 'software'], ['Allowlist', 'software', 'denied']] as const) {
      const stored = await names(kind);
      if (stored) expect({ yes: stored[yes] ?? [], no: stored[no] ?? [] }, kind).toEqual(later === 'approve' ? { yes: [APP.name], no: [] } : { yes: [], no: [APP.name] });
    }
  });
});

describe('"all matching" and the write agree', () => {
  const ALL = [...APPROVED, ...DENIED, UNNAMED];
  const [onBoth, onBlocklist, onAllowlist, deniedOnBoth, required, other] = ALL as [Title, Title, Title, Title, Title, Title];
  const states: Array<[string, () => Promise<unknown>]> = [
    ['no list', async () => undefined],
    ['a blocklist', () => list('Blocklist', { software: [deniedOnBoth], approved: [onBlocklist] } as never, atOrg())],
    ['an allowlist that decides', () => list('Allowlist', { software: [{ ...onAllowlist, permittedOnly: true }, required], denied: [deniedOnBoth] } as never, atSite())],
    ['both lists, with answers on one and on both', async () => {
      await list('Allowlist', { software: [{ ...onBoth, permittedOnly: true }, { ...onAllowlist, permittedOnly: true }, required], denied: [deniedOnBoth] } as never);
      await list('Blocklist', { software: [deniedOnBoth, other], approved: [onBoth, onBlocklist] } as never, atOrg());
    }],
    ['two lists of one name, which hold different answers', async () => {
      await list('Blocklist', { software: [deniedOnBoth, other], approved: [onBoth] } as never, atOrg());
      await list('Blocklist', { software: [deniedOnBoth], approved: [onBoth, onBlocklist] } as never);
    }],
    ['a list that is switched off beside an active one', async () => {
      await list('Allowlist', { software: [{ ...onBoth, permittedOnly: true }], denied: [deniedOnBoth] } as never, undefined, { isActive: false });
      await list('Blocklist', { software: [deniedOnBoth], approved: [onBoth] } as never, atOrg());
    }],
    ['rules for some versions only, and rules without a vendor', async () => {
      await list('Allowlist', { software: [{ ...onBoth, permittedOnly: true, maxVersion: '3' }], denied: [{ ...deniedOnBoth, minVersion: '2' }, { name: other.name }] } as never);
      await list('Blocklist', { software: [deniedOnBoth, other], approved: [onBoth, { name: onBlocklist.name }] } as never, atOrg());
    }],
  ];
  it.each(states.flatMap(([name, make]) => (['approve', 'deny', 'clear'] as const).map((action) => [action, name, make] as const)))('%s with %s', async (action, _name, make) => {
    await device(ALL);
    await make();
    const { status, body: offered } = await post('/query/targets', { action, query: { orgId } });
    expect(status, JSON.stringify(offered)).toBe(200);
    const eligible = (offered.eligibleIds as Title[]).map((title) => title.name).sort();
    const skipped = (offered.skipped as Body).alreadyApplied ?? 0;
    expect(eligible.length + skipped).toBe(ALL.length);

    // The write over every title: what was not offered is what it leaves unchanged.
    const { body } = await bulk(action, ALL);
    const by = (outcome: string) => (body.results as Body[]).filter((result) => result.outcome === outcome).map((result) => result.id.name as string).sort();
    expect([...by('succeeded'), ...by('skipped')].sort(), JSON.stringify(body)).toEqual(eligible);
    expect(by('unchanged')).toHaveLength(skipped);
    expect(Object.values(body.skippedReasons as Record<string, number>).reduce((sum, n) => sum + n, 0)).toBe(body.skipped);
    if (action === 'deny' && by('skipped').length) expect(body.skippedReasons).toEqual({ SOFTWARE_TITLE_REQUIRED: 1 });
  });
});
