/**
 * "Keep removing" beside an allowlist (#15444, spec
 * vuln-patch/2026-12-27-approve-and-deny-side-by-side), on real rows through the
 * production routes, the real compliance pass and the real uninstall job:
 *  - where the Default Allowlist decides the devices, the flag goes on the
 *    title's own rule in `denied`, and enforcement is turned on for that list;
 *  - it is refused when enforcement would also start anything else. Each refused
 *    list is then enforced by hand and given to the workers, which do start it;
 *  - with two lists the flag stays on the one that decides;
 *  - "Stop removing" takes the flag off every default list.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Readiness = import('../../services/serverFeatures').FeatureReadiness;
/** The answers of the checks of one request, in order; the last one repeats. */
const servers = vi.hoisted(() => ({ answers: [] as Array<Readiness | (() => Promise<Readiness>)>, asked: 0 }));
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: async () => {
    const next = servers.answers[Math.min(servers.asked, servers.answers.length - 1)]!;
    servers.asked += 1;
    return typeof next === 'function' ? next() : next;
  },
}));
vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));
const queued = vi.hoisted(() => ({ uninstalls: [] as Array<{ policyId: string; deviceId: string }>, installs: [] as string[] }));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (policyId: string, deviceIds: string[]) => {
    queued.uninstalls.push(...deviceIds.map((deviceId) => ({ policyId, deviceId })));
    return deviceIds.length;
  }),
  scheduleSoftwareInstallRemediation: vi.fn(async (_policyId: string, targets: Array<{ deviceId: string }>) => {
    queued.installs.push(...targets.map((target) => target.deviceId));
    return targets.length;
  }),
}));
const checks = vi.hoisted(() => ({ policies: [] as string[] }));
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async (policyId: string) => { checks.policies.push(policyId); return 'job-1'; }),
}));

import { softwareRemovalTitleKey, type SoftwareRemovalSummaryResponse } from '@breeze/shared';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, softwareComplianceStatus, softwareInventory,
  softwarePolicies, softwarePolicyAudit, softwareRemovalRuns, type SoftwarePolicyRuleDefinition, type SoftwarePolicyRulesDefinition,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { processRemediateDevice, processRemediateDeviceInstall } from '../../jobs/softwareRemediationWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { registerSoftwareInventoryTools } from '../../services/aiToolsSoftwareInventory';
import { buildApprovalCardDetail } from '../../services/approvalCardDetail';
import { describeSoftwareRemovalImpact } from '../../services/actionIntents/softwareRemovalImpact';
import { readDenialFacts } from '../../services/softwareInventoryDenial';
import { KeepRemovingHeldError, keepRemovingTitles, undoneWhenHeld } from '../../services/softwareKeepRemoving';
import { createDevice } from './db-utils';
import { waitForLockWaiter } from './helpers/lockWaiters';
import { getTestDb } from './setup';
import { inToolContext, LIST_EDITOR, seedListAnswersWorld, toolAuth, type ListAnswersWorld, type RolePermission } from './softwareListAnswers.fixtures';
import { afterPushes } from './softwareRemovalPushes.fixtures';

type Body = Record<string, any>;
type Kind = 'Blocklist' | 'Allowlist';
type Rule = Partial<SoftwarePolicyRuleDefinition>;
type Level = { level: 'organization' | 'site' | 'device'; targetId: string };
const APP = { name: 'Toolbar', vendor: 'Example Corp' };
const OTHER = { name: 'Miner', vendor: 'Example Corp' };
const UNNAMED = { name: 'Unnamed App', vendor: 'Someone' };
const READY: Readiness = { ok: true };
const OLD: Readiness = { ok: false, reason: 'old_process' };
const EXECUTE: RolePermission = { resource: 'devices', action: 'execute' };
const AUTO = { autoUninstall: true };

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
  queued.installs.length = 0;
  checks.policies.length = 0;
  await world();
});

async function post(path: string, body: unknown, token = w.a.token): Promise<{ status: number; body: Body }> {
  servers.asked = 0;
  const res = await afterPushes(app.request(`/software-inventory${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) as Body }; } catch { return { status: res.status, body: { text } }; }
}
const keep = (over: Body = {}) => post('/keep-removing', { titles: [APP], ...over });
const stop = () => post('/stop-removing', { titles: [APP] });

async function device(titles: Array<{ name: string; vendor: string | null }> = [APP, OTHER, UNNAMED], siteId = w.siteA1.id, org = orgId): Promise<string> {
  const { id } = await createDevice({ orgId: org, siteId });
  await getTestDb().insert(softwareInventory).values(titles.map((title) => ({ orgId: org, deviceId: id, version: '1.0', lastSeen: new Date(), ...title })));
  return id;
}

/** A default list, in force at `at`, or stored only. */
async function list(kind: Kind, rules: Partial<SoftwarePolicyRulesDefinition> = {}, at?: Level, over: Partial<typeof softwarePolicies.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(softwarePolicies).values({
    orgId, name: `Default ${kind}`, mode: kind === 'Blocklist' ? 'blocklist' : 'allowlist', rules: { software: [], ...rules } as SoftwarePolicyRulesDefinition, ...over,
  }).returning({ id: softwarePolicies.id });
  if (at) {
    const name = over.name ? `Config ${randomUUID().slice(0, 8)}` : `Default ${kind} Config`;
    const [config] = await getTestDb().insert(configurationPolicies).values({ orgId: over.orgId ?? orgId, name, status: 'active' }).returning({ id: configurationPolicies.id });
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: row!.id });
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: config!.id, ...at });
  }
  return row!.id;
}
const atOrg = (): Level => ({ level: 'organization', targetId: orgId });
/** The allowlist decides every device of the site, whatever is linked at the organization. */
const atSite = (site = w.siteA1.id): Level => ({ level: 'site', targetId: site });
const OPEN = { allowUnknown: true };

const row = async (id: string) => (await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, id)))[0]!;
const listed = async (id: string, key: 'software' | 'denied' | 'approved') =>
  (((await row(id)).rules as unknown as Record<string, Rule[]>)[key] ?? []).map(({ name, autoRemove }) => (autoRemove ? `${name} (kept removed)` : name));
const setList = (id: string, set: Partial<typeof softwarePolicies.$inferInsert>) => getTestDb().update(softwarePolicies)
  .set({ ...set, approvalGeneration: sql`${softwarePolicies.approvalGeneration} + 1` }).where(eq(softwarePolicies.id, id));

async function everything() {
  const pg = getTestDb();
  return {
    policies: await pg.select().from(softwarePolicies).orderBy(asc(softwarePolicies.id)),
    links: await pg.select().from(configPolicyFeatureLinks).orderBy(asc(configPolicyFeatureLinks.id)),
    assignments: await pg.select().from(configPolicyAssignments).orderBy(asc(configPolicyAssignments.id)),
    commands: await pg.select().from(deviceCommands).orderBy(asc(deviceCommands.id)),
    runs: await pg.select().from(softwareRemovalRuns).orderBy(asc(softwareRemovalRuns.id)),
    audits: await pg.select().from(softwarePolicyAudit).orderBy(asc(softwarePolicyAudit.id)),
    compliance: await pg.select().from(softwareComplianceStatus).orderBy(asc(softwareComplianceStatus.id)),
  };
}
async function storesNothing<T>(act: () => Promise<T>): Promise<T> {
  const before = await everything();
  const answer = await act();
  expect(await everything()).toEqual(before);
  return answer;
}

/** One pass over every active policy, and the uninstall jobs that it queues: what was removed, where, and the installs it queued. */
async function work() {
  queued.uninstalls.length = 0;
  queued.installs.length = 0;
  const seen = new Set((await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)).map(({ id }) => id));
  const active = await getTestDb().select({ id: softwarePolicies.id, generation: softwarePolicies.approvalGeneration }).from(softwarePolicies).where(eq(softwarePolicies.isActive, true));
  const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));
  for (const { id, generation } of active) await asSystem(() => processCheckPolicy({ type: 'check-policy', policyId: id, generation }));
  for (const job of [...queued.uninstalls]) await asSystem(() => processRemediateDevice({ type: 'remediate-device', trigger: 'auto', ...job }));
  const commands = (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'software_uninstall'))).filter(({ id }) => !seen.has(id));
  return {
    removed: commands.map((command) => (command.payload as { name: string }).name).sort(),
    on: [...new Set(commands.map((command) => command.deviceId))],
    installs: [...queued.installs],
  };
}

describe('"keep removing" where the Default Allowlist decides', () => {
  it('on an open allowlist the title is removed and an unnamed one stays', async () => {
    const id = await device();
    const allow = await list('Allowlist', { ...OPEN, denied: [OTHER] }, atSite());
    const { status, body } = await keep();
    expect({ status, body }).toEqual({
      status: 200,
      body: {
        policyId: allow, lists: ['Default Allowlist'], created: false, titles: [{ ...APP, outcome: 'changed' }],
        enforcementTurnedOn: true, autoUninstallAlreadyOn: false,
      },
    });
    expect(await row(allow)).toMatchObject({ enforceMode: true, remediationOptions: null });
    expect([await listed(allow, 'denied'), await listed(allow, 'software')]).toEqual([['Miner', 'Toolbar (kept removed)'], []]);
    expect(((await row(allow)).rules as Body).denied[1]).toMatchObject({ since: expect.any(String) });
    expect(await getTestDb().select().from(softwarePolicies)).toHaveLength(1);
    expect(checks.policies).toEqual([allow]);
    expect(await work()).toEqual({ removed: ['Toolbar'], on: [id], installs: [] });
    await expect.poll(async () => (await getTestDb().select().from(softwarePolicyAudit).where(eq(softwarePolicyAudit.policyId, allow))).map(({ action }) => action))
      .toEqual(expect.arrayContaining(['inventory_deny', 'inventory_keep_removing_on']));
  });

  it('on a strict allowlist without automatic uninstall the title alone is removed too', async () => {
    await device();
    const allow = await list('Allowlist', { software: [{ name: 'Required', vendor: 'V' }] }, atSite());
    expect((await keep()).status).toBe(200);
    expect(await work()).toMatchObject({ removed: ['Toolbar'], installs: [] });
    expect(await listed(allow, 'software')).toEqual(['Required']);
  });

  it('no command for a device outside the organization, and the lists of another organization stay', async () => {
    const mine = await device();
    const foreign = [await device([APP], w.siteB.id, w.orgB.id), await device([APP], w.other.site.id, w.other.organization.id)];
    const foreignList = await list('Allowlist', OPEN, { level: 'site', targetId: w.siteB.id }, { orgId: w.orgB.id });
    await list('Allowlist', OPEN, atSite());
    const before = await row(foreignList);
    expect((await keep()).status).toBe(200);
    expect(await work()).toEqual({ removed: ['Toolbar'], on: [mine], installs: [] });
    expect(await row(foreignList)).toEqual(before);
    expect(await getTestDb().select().from(deviceCommands).where(inArray(deviceCommands.deviceId, foreign))).toEqual([]);
    for (const org of [w.orgB.id, w.other.organization.id]) {
      expect((await storesNothing(() => keep({ orgId: org }))).status).toBe(403);
    }
  });

  it('a code of another organization opens nothing here', async () => {
    const ask = async (token?: string) => post('/keep-removing', { titles: [{ name: APP.name }] }, token);
    await device([{ ...APP, vendor: 'Vendor B' }]);
    await device([{ ...APP, vendor: 'Vendor B' }], w.other.site.id, w.other.organization.id);
    await list('Allowlist', OPEN, atSite());
    await list('Allowlist', OPEN, { level: 'site', targetId: w.other.site.id }, { orgId: w.other.organization.id });
    const [own, theirs] = [await ask(), await ask(w.other.token)];
    for (const { status, body } of [own, theirs]) expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DENY_OTHER_VENDORS', policyName: 'Default Allowlist' } });
    const answer = (code: string) => post('/keep-removing', { titles: [{ name: APP.name }], confirm: { otherVendors: code } });
    expect(await storesNothing(() => answer(theirs.body.confirmCode))).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DENY_OTHER_VENDORS' } });
    expect((await answer(own.body.confirmCode)).status).toBe(200);
  });

  it('a denial that is there without the flag still asks for the other vendors, and one that is removed already does not', async () => {
    await device([{ ...APP, vendor: 'Vendor B' }]);
    await list('Allowlist', { ...OPEN, denied: [{ name: APP.name }] }, atSite());
    const ask = (over: Body = {}) => post('/keep-removing', { titles: [{ name: APP.name }], ...over });
    const question = await storesNothing(() => ask());
    expect(question).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DENY_OTHER_VENDORS', policyName: 'Default Allowlist' } });
    expect((await ask({ confirm: { otherVendors: question.body.confirmCode } })).status).toBe(200);
    expect((await ask()).body).toMatchObject({ titles: [{ name: APP.name, outcome: 'unchanged' }] });
  });

  it('a device that gave up starts again', async () => {
    const id = await device();
    const allow = await list('Allowlist', { ...OPEN, denied: [{ ...OTHER, autoRemove: true }] }, atSite(), { enforceMode: true });
    await getTestDb().insert(softwareComplianceStatus).values({
      deviceId: id, policyId: allow, status: 'violation', lastChecked: new Date(), remediationStatus: 'gave_up', uninstallRemediationAttempts: 5,
      violations: [{ type: 'unauthorized', software: { name: OTHER.name, version: '1.0' } }] as never,
    });
    expect((await keep()).body).toMatchObject({ devicesRestarted: 1, enforcementTurnedOn: false });
    expect((await getTestDb().select().from(softwareComplianceStatus))[0]).toMatchObject({ remediationStatus: 'none', uninstallRemediationAttempts: 0 });
    // Armed already: nothing starts again.
    await getTestDb().update(softwareComplianceStatus).set({ remediationStatus: 'gave_up', uninstallRemediationAttempts: 5 });
    expect((await keep()).body.devicesRestarted).toBeUndefined();
  });

  it('an enforced list needs no such refusal, and does by itself what it did before', async () => {
    await device();
    await list('Allowlist', { software: [{ name: 'Required', catalogId: randomUUID() }], denied: [{ ...OTHER, autoRemove: true }] }, atSite(), {
      enforceMode: true, remediationOptions: { ...AUTO, autoInstall: true },
    });
    expect((await keep()).body).toMatchObject({ enforcementTurnedOn: false, autoUninstallAlreadyOn: true });
    expect(await work()).toMatchObject({ removed: ['Miner', 'Toolbar', 'Unnamed App'], installs: [expect.any(String)] });
  });
});

describe('"keep removing" is refused when enforcement would also start something else', () => {
  const REQUIRED = { name: 'Required', vendor: 'V' };
  const catalogId = randomUUID();
  /** The list, what the workers start beside Toolbar once it is enforced, and the titles that the refusal names. */
  const refused: Array<[string, Partial<SoftwarePolicyRulesDefinition>, Body | null, { removed?: string[]; installs?: number }, string[] | undefined, RegExp]> = [
    ['installs what the list requires', { ...OPEN, software: [{ ...REQUIRED, catalogId }] }, { autoInstall: true }, { installs: 1 }, ['Required'], /install/],
    ['uninstalls an unnamed title', { software: [REQUIRED] }, AUTO, { removed: ['Miner', 'Unnamed App'] }, undefined, /does not name/],
    ['uninstalls another title with the flag', { ...OPEN, denied: [{ ...OTHER, autoRemove: true }] }, null, { removed: ['Miner'] }, ['Miner'], /other applications/],
    ['uninstalls what a flagged pattern covers', { ...OPEN, denied: [{ name: 'Mine*', autoRemove: true }] }, null, { removed: ['Miner'] }, ['Mine*'], /other applications/],
    ['uninstalls every denied title', { ...OPEN, denied: [OTHER] }, AUTO, { removed: ['Miner'] }, ['Miner'], /other applications/],
  ];
  it.each(refused)('%s', async (_name, rules, remediationOptions, starts, titles, says) => {
    await device();
    const allow = await list('Allowlist', rules, atSite(), { remediationOptions: remediationOptions as never });
    for (const act of [
      () => keep(),
      async () => post('/remove', { ...APP, deviceIds: [(await getTestDb().select({ id: softwareInventory.deviceId }).from(softwareInventory).limit(1))[0]!.id], keepRemoving: true }),
    ]) {
      const { status, body } = await storesNothing(act);
      expect({ status, code: body.code, titles: body.titles?.map((title: Body) => title.name) }).toEqual({ status: 409, code: 'KEEP_REMOVING_WOULD_ARM_LIST', titles });
      expect(body.error).toMatch(says);
      expect(body.error).toContain('Default Allowlist');
    }
    expect(checks.policies).toEqual([]);

    // The workers' own judgement of that list with the denial, once it is enforced.
    const stored = (await row(allow)).rules;
    await setList(allow, { enforceMode: true, rules: { ...stored, denied: [...(stored.denied ?? []), { ...APP, autoRemove: true }] } });
    const worked = await work();
    expect(worked.removed).toEqual(['Toolbar', ...(starts.removed ?? [])].sort());
    expect(worked.installs).toHaveLength(starts.installs ?? 0);
  });

  const allowed: Array<[string, Partial<SoftwarePolicyRulesDefinition>, Body | null]> = [
    ['a required title while automatic install is off', { ...OPEN, software: [{ ...REQUIRED, catalogId }] }, null],
    ['a required title that no catalog item installs', { ...OPEN, software: [REQUIRED] }, { autoInstall: true }],
    ['automatic uninstall on an open list that denies nothing else', OPEN, AUTO],
    ['another denial without the flag', { ...OPEN, denied: [OTHER] }, null],
    ['a flag on a rule that allows, which removes nothing', { ...OPEN, software: [{ ...OTHER, permittedOnly: true, autoRemove: true }] }, null],
  ];
  it.each(allowed)('not refused: %s', async (_name, rules, remediationOptions) => {
    await device();
    await list('Allowlist', rules, atSite(), { remediationOptions: remediationOptions as never });
    const { status, body } = await keep();
    expect({ status, body }).toMatchObject({ status: 200, body: { enforcementTurnedOn: true } });
    expect(await work()).toMatchObject({ removed: ['Toolbar'], installs: [] });
  });
});

describe('who may, and when', () => {
  it('the same permission and MFA as on a blocklist', async () => {
    const service = (actor: 'user' | 'ai') => inToolContext(w.a, () => keepRemovingTitles({
      auth: toolAuth(w.a), orgId, titles: [APP], actorUserId: w.a.user.id, actor, audit: () => {},
    }));
    const answers: Record<string, unknown> = {};
    for (const kind of ['Blocklist', 'Allowlist'] as const) {
      await world(LIST_EDITOR);
      const id = await device();
      await list(kind, OPEN, atSite());
      const remove = { ...APP, deviceIds: [id], keepRemoving: true };
      const [kept, stopped, removed] = [await storesNothing(() => keep()), await storesNothing(stop), await storesNothing(() => post('/remove', remove))];
      expect([kept.status, stopped.status, removed.status]).toEqual([403, 403, 403]);
      const limited = await storesNothing(() => post('/keep-removing', { titles: [APP] }, w.siteLimited.token));
      expect(limited.status).toBe(403);
      answers[kind] = [kept.body, stopped.body, removed.body, limited.body];

      await world();
      await device();
      await list(kind, OPEN, atSite());
      const registry: Parameters<typeof registerSoftwareInventoryTools>[0] = new Map();
      registerSoftwareInventoryTools(registry);
      const ids = (await getTestDb().select({ id: softwareInventory.deviceId }).from(softwareInventory).where(eq(softwareInventory.orgId, orgId)).limit(1)).map(({ id: deviceId }) => deviceId);
      const tool = (auth: ReturnType<typeof toolAuth>) => inToolContext(w.a, () => registry.get('manage_software_inventory')!
        .handler({ action: 'remove', orgId, softwareName: APP.name, vendor: APP.vendor, deviceIds: ids, keepRemoving: true }, auth));
      const noFactor = await storesNothing(() => tool({ ...toolAuth(w.a), token: { mfa: false } } as never));
      expect(noFactor).toMatch(/MFA/);
      const siteLimited = await storesNothing(() => tool({ ...toolAuth(w.a), allowedSiteIds: [w.siteA1.id] } as never));
      answers[kind] = [...answers[kind] as unknown[], noFactor, siteLimited];
      for (const actor of ['user', 'ai'] as const) expect(await service(actor)).toMatchObject({ ok: true });
    }
    expect(answers.Allowlist).toEqual(answers.Blocklist);
  });

  it('not ready: nothing stored, enforcement unchanged, no removal run', async () => {
    const id = await device();
    const allow = await list('Allowlist', OPEN, atSite());
    const acts = [() => keep(), () => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true })];
    for (const answers of [[OLD], [READY, OLD]]) {
      say(...answers);
      for (const act of acts) {
        expect(await storesNothing(act)).toEqual({
          status: 409, body: { error: 'Some servers are still being updated. Try again in a few minutes.', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' },
        });
      }
    }
    expect((await row(allow)).enforceMode).toBe(false);
  });

  describe('a title that the Default Allowlist denies already', () => {
    const DENIED = { ...OPEN, denied: [APP] };
    const FLAGGED = { ...OPEN, denied: [{ ...APP, autoRemove: true }] };
    const states = [
      ['gets the flag and enforcement', DENIED, false], ['gets the flag', DENIED, true], ['gets enforcement', FLAGGED, false],
    ] as const;
    it.each(states)('%s: refused while an older server runs, at either check, and nothing is stored', async (_name, rules, enforceMode) => {
      const id = await device();
      await list('Allowlist', rules, atSite(), { enforceMode });
      for (const act of [() => keep(), () => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true })]) {
        for (const [answers, asked] of [[[OLD], 1], [[READY, OLD], 2]] as const) {
          say(...answers);
          expect(await storesNothing(act)).toEqual({
            status: 409, body: { error: 'Some servers are still being updated. Try again in a few minutes.', code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' },
          });
          expect(servers.asked).toBe(asked);
        }
      }
      expect(checks.policies).toEqual([]);
      say(READY);
      expect((await keep()).status).toBe(200);
      expect(servers.asked).toBe(2);
    });

    it('with an active blocklist beside it that would get the denial: nothing of that is stored either', async () => {
      await device();
      await list('Allowlist', DENIED, atSite());
      await list('Blocklist', {}, atOrg());
      for (const answers of [[OLD], [READY, OLD]]) {
        say(...answers);
        expect(await storesNothing(() => keep())).toMatchObject({ status: 409, body: { code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' } });
      }
    });

    it('with the flag on a list that is enforced: nothing is written, and no server is asked', async () => {
      await device();
      const allow = await list('Allowlist', FLAGGED, atSite(), { enforceMode: true });
      say(OLD);
      const before = await row(allow);
      expect(await keep()).toMatchObject({ status: 200, body: { enforcementTurnedOn: false, titles: [{ outcome: 'unchanged' }] } });
      expect(servers.asked).toBe(0);
      expect(await row(allow)).toEqual(before);
    });

    it('the second check is the last step before the write: a server that starts late is seen with both lists locked', async () => {
      await device();
      const allow = await list('Allowlist', DENIED, atSite());
      let locked: unknown;
      say(READY, async () => {
        locked = await getTestDb().execute(sql`SELECT id FROM software_policies WHERE id = ${allow}::uuid FOR KEY SHARE SKIP LOCKED`);
        return OLD;
      });
      expect(await storesNothing(() => keep())).toMatchObject({ status: 409, body: { code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' } });
      expect(locked).toHaveLength(0);
    });
  });

  it('a flag on the Default Blocklist asks no server', async () => {
    await device();
    const block = await list('Blocklist', { software: [APP] }, atOrg());
    say(OLD);
    expect(await keep()).toMatchObject({ status: 200, body: { policyId: block } });
    expect(servers.asked).toBe(0);
  });

  it('not ready on the blocklist path: kept as today, and denied stays as it is', async () => {
    await device();
    const [allow, block] = [await list('Allowlist', OPEN), await list('Blocklist', {}, atOrg())];
    say(OLD);
    expect(await keep()).toMatchObject({ status: 200, body: { policyId: block } });
    expect([await listed(block, 'software'), await listed(allow, 'denied')]).toEqual([['Toolbar (kept removed)'], []]);
  });

  it('another policy takes the device after the list was chosen: judged again, and nothing is stored', async () => {
    const id = await device();
    await list('Allowlist', OPEN, atSite());
    let other = '';
    say(READY, async () => {
      other ||= await list('Blocklist', {}, { level: 'device', targetId: id }, { name: 'Other policy' });
      return READY;
    });
    expect(await keep()).toMatchObject({ status: 409, body: { code: 'SOFTWARE_POLICY_WOULD_NOT_APPLY' } });
    expect(other).not.toBe('');
    expect((await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.name, 'Default Allowlist')))[0])
      .toMatchObject({ enforceMode: false, rules: { software: [], ...OPEN } });
  });
});

/** What another writer would do in the moment in which the flag is stored, which the locks keep out otherwise. */
async function whenEnforced(body: string, act: () => Promise<void>) {
  const pg = getTestDb();
  await pg.execute(sql.raw(`CREATE FUNCTION test_when_enforced() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`));
  await pg.execute(sql`CREATE TRIGGER test_when_enforced BEFORE UPDATE ON software_policies FOR EACH ROW WHEN (NEW.enforce_mode AND NEW.rules::text LIKE '%autoRemove%' AND OLD.rules::text NOT LIKE '%autoRemove%') EXECUTE FUNCTION test_when_enforced()`);
  try { await act(); } finally {
    await pg.execute(sql`DROP TRIGGER test_when_enforced ON software_policies`);
    await pg.execute(sql`DROP FUNCTION test_when_enforced()`);
  }
}

describe('judged again after the write: when it differs, nothing is stored', () => {
  const CHANGED = { status: 409, body: { code: 'SOFTWARE_POLICY_CHANGED' } };
  it.each([
    ['the list would remove another title', `NEW.rules := jsonb_set(NEW.rules, '{denied}', (NEW.rules -> 'denied') || '[{"name": "Miner", "autoRemove": true}]');`],
    ['the list would install', `NEW.rules := jsonb_set(NEW.rules, '{software}', '[{"name": "Required", "catalogId": "c1"}]'); NEW.remediation_options := '{"autoInstall": true}';`],
    ['the list is not enforced', 'NEW.enforce_mode := false;'],
    ['the title does not carry the flag', 'NEW.rules := OLD.rules;'],
    ['the title is not denied', "NEW.rules := jsonb_set(NEW.rules, '{denied}', '[]');"],
    ['the list does not decide the device any more', 'DELETE FROM config_policy_assignments;'],
  ].flatMap(([name, body]) => [[name, 'off', body], [name, 'on', body]] as Array<[string, string, string]>))('%s, with enforcement %s before', async (_name, enforcement, body) => {
    const id = await device();
    await list('Allowlist', OPEN, atSite(), { enforceMode: enforcement === 'on' });
    await whenEnforced(body, async () => {
      expect(await storesNothing(() => keep())).toMatchObject(CHANGED);
      expect(await storesNothing(() => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true }))).toMatchObject(CHANGED);
    });
    expect(checks.policies).toEqual([]);
    expect((await keep()).status).toBe(200);
  });

  it('an install job takes the list before the device, as a removal run does', async () => {
    const id = await device();
    const allow = await list('Allowlist', { ...OPEN, software: [{ name: 'Required', catalogId: randomUUID() }] }, atSite(), {
      enforceMode: true, remediationOptions: { autoInstall: true },
    });
    let job: Promise<unknown> = Promise.resolve();
    const stopWaiting = new AbortController();
    await getTestDb().transaction(async (tx) => {
      await tx.select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.id, allow)).for('update');
      const { approvalGeneration } = await row(allow);
      job = runOutsideDbContext(() => processRemediateDeviceInstall({
        type: 'install-remediate-device', policyId: allow, deviceId: id, catalogIds: [randomUUID()], attempt: 1, generation: approvalGeneration,
      }));
      expect(await Promise.race([job.then(() => 'ended'), waitForLockWaiter('the install job', stopWaiting.signal).then(() => 'waits')])).toBe('waits');
      // The run's next lock: nobody holds the device.
      await tx.execute(sql`SELECT id FROM devices WHERE id = ${id}::uuid FOR KEY SHARE NOWAIT`);
    }).finally(() => stopWaiting.abort());
    await job;
  });

  it.each([['is not enforced', 'NEW.enforce_mode := false;'], ['does not carry the flag', 'NEW.rules := OLD.rules;']])('the written Default Blocklist %s', async (_name, body) => {
    await device();
    await list('Blocklist', { software: [APP] }, atOrg());
    await whenEnforced(body, async () => { expect(await storesNothing(() => keep())).toMatchObject(CHANGED); });
    expect((await keep()).status).toBe(200);
  });

  it('a configuration policy that an edit holds is not waited for', async () => {
    const id = await device();
    await list('Allowlist', OPEN, atSite());
    await getTestDb().transaction(async (tx) => {
      await tx.select({ id: configurationPolicies.id }).from(configurationPolicies).for('update');
      for (const act of [() => keep(), () => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true })]) {
        expect(await storesNothing(act)).toMatchObject(CHANGED);
      }
    });
    expect((await keep()).status).toBe(200);
  });
});

describe('a removal run that turns "keep removing" on', () => {
  it('with deferFinish a list that is held later undoes the denial, the flag and the enforcement', async () => {
    await device();
    await list('Allowlist', OPEN, atSite());
    const audits: unknown[] = [];
    const undone = await storesNothing(() => inToolContext(w.a, () => undoneWhenHeld(async () => {
      const outcome = await keepRemovingTitles({
        auth: toolAuth(w.a), orgId, titles: [APP], actorUserId: w.a.user.id, actor: 'user', audit: (event) => { audits.push(event); }, deferFinish: true,
      });
      expect(outcome).toMatchObject({ ok: true, result: { enforcementTurnedOn: true }, finish: expect.any(Function) });
      throw new KeepRemovingHeldError();
    })));
    expect(undone).toMatchObject({ ok: false, reason: 'keep_removing_refused', refusal: { status: 409 } });
    expect([audits, checks.policies]).toEqual([[], []]);
  });

  it('stamps the allowlist on the commands and on the run, and the answer names it', async () => {
    const id = await device();
    const allow = await list('Allowlist', OPEN, atSite());
    const { status, body } = await post('/remove', { ...APP, deviceIds: [id], keepRemoving: true });
    expect({ status, body }).toMatchObject({ status: 200, body: { keepRemoving: { policyId: allow, lists: ['Default Allowlist'], enforcementTurnedOn: true } } });
    const commands = await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.type, 'software_uninstall'));
    expect(commands.map(({ payload }) => payload)).toEqual([expect.objectContaining({ name: APP.name, policyId: allow, source: 'software_inventory' })]);
    expect(await getTestDb().select().from(softwareRemovalRuns)).toEqual([expect.objectContaining({ keepRemoving: true, policyId: allow })]);
  });
});

describe('two default lists', () => {
  /** The blocklist decides the devices of the organization, the allowlist those of one site. */
  async function both(allowRules: Partial<SoftwarePolicyRulesDefinition> = OPEN, blockRules: Partial<SoftwarePolicyRulesDefinition> = {}) {
    const [onBlock, onAllow] = [await device(undefined, w.siteA2.id), await device()];
    return { onBlock, onAllow, block: await list('Blocklist', blockRules, atOrg()), allow: await list('Allowlist', allowRules, atSite()) };
  }

  it('the flag stays on the blocklist, and the preview counts its devices and names the allowlist for the others', async () => {
    const f = await both();
    const preview = await post('/remove/preview', { orgId, ...APP });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const org = (preview.body.data ?? preview.body).orgs[0] as Body;
    expect(org.keepRemovingCoverage).toEqual({
      governedByDefaultBlocklist: 1, otherPolicies: [{ id: f.allow, name: 'Default Allowlist', devices: 1 }], autoUninstallAlreadyOn: false,
    });
    const { body } = await keep();
    expect(body).toMatchObject({ policyId: f.block, enforcementTurnedOn: true });
    expect(body).not.toHaveProperty('lists');
    expect([await listed(f.block, 'software'), await listed(f.allow, 'denied')]).toEqual([['Toolbar (kept removed)'], ['Toolbar']]);
    expect((await row(f.allow)).enforceMode).toBe(false);
    expect(await work()).toEqual({ removed: ['Toolbar'], on: [f.onBlock], installs: [] });
  });

  describe('one site follows an open Default Allowlist, the other the Default Blocklist', () => {
    const states: Array<[string, typeof servers.answers]> = [['not ready', [OLD]], ['not ready at the second check', [READY, OLD]]];
    const routes = (id: string) => [() => keep(), () => post('/remove', { ...APP, deviceIds: [id], keepRemoving: true })];

    it('ready: the flag on the blocklist, denied on the allowlist, and removed at the one site only', async () => {
      const f = await both();
      expect(await keep()).toMatchObject({ status: 200, body: { policyId: f.block } });
      expect([await listed(f.block, 'software'), await listed(f.allow, 'denied')]).toEqual([['Toolbar (kept removed)'], ['Toolbar']]);
      expect(await work()).toEqual({ removed: ['Toolbar'], on: [f.onBlock], installs: [] });
    });

    it.each(states)('%s: refused whole, nothing stored', async (_name, answers) => {
      const f = await both();
      for (const act of routes(f.onBlock)) {
        say(...answers);
        expect(await storesNothing(act)).toMatchObject({ status: 409, body: { code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' } });
      }
      expect(checks.policies).toEqual([]);
    });

    it.each([['ready', [READY]], ...states] as typeof states)('the allowlist permits the title, %s: refused as approved, nothing stored', async (_name, answers) => {
      const f = await both({ ...OPEN, software: [{ ...APP, permittedOnly: true }] });
      for (const act of routes(f.onBlock)) {
        say(...answers);
        expect(await storesNothing(act)).toMatchObject({ status: 409, body: { code: 'KEEP_REMOVING_APPROVED' } });
      }
    });

    it('the question about other vendors names the list that gets the flag', async () => {
      await both();
      await device([{ ...APP, vendor: 'Vendor B' }]);
      const { status, body } = await storesNothing(() => post('/keep-removing', { titles: [{ name: APP.name }] }));
      expect({ status, body }).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DENY_OTHER_VENDORS', policyName: 'Default Blocklist' } });
    });
  });

  it('an active blocklist that decides nothing: the allowlist gets the flag, and the question names it', async () => {
    await device([{ ...APP, vendor: 'Vendor B' }]);
    const [allow, block] = [await list('Allowlist', OPEN, atSite()), await list('Blocklist', {}, atOrg())];
    const ask = (over: Body = {}) => post('/keep-removing', { titles: [{ name: APP.name }], ...over });
    const question = await storesNothing(() => ask());
    expect(question).toMatchObject({ status: 409, body: { code: 'SOFTWARE_DENY_OTHER_VENDORS', policyName: 'Default Allowlist' } });
    expect(await ask({ confirm: { otherVendors: question.body.confirmCode } })).toMatchObject({ status: 200, body: { policyId: allow, lists: ['Default Allowlist'] } });
    expect([await listed(allow, 'denied'), await listed(block, 'software')]).toEqual([['Toolbar (kept removed)'], ['Toolbar']]);
    expect([(await row(allow)).enforceMode, (await row(block)).enforceMode]).toEqual([true, false]);
  });

  it('where only the allowlist decides, its devices are counted and it is named', async () => {
    await device();
    await list('Allowlist', OPEN, atSite());
    const { body } = await post('/remove/preview', { orgId, ...APP });
    expect((body.data ?? body).orgs[0].keepRemovingCoverage).toEqual({
      governedByDefaultBlocklist: 1, otherPolicies: [], autoUninstallAlreadyOn: false, lists: ['Default Allowlist'],
    });
  });

  it('Stop removing takes the flag off both and cancels for each', async () => {
    const flagged = [{ ...APP, autoRemove: true }];
    const f = await both({ ...OPEN, denied: flagged }, { software: flagged });
    await setList(f.block, { enforceMode: true });
    await setList(f.allow, { enforceMode: true });
    expect((await work()).on.sort()).toEqual([f.onBlock, f.onAllow].sort());

    const { status, body } = await stop();
    expect({ status, body }).toMatchObject({
      status: 200, body: { policyId: f.block, lists: ['Default Allowlist', 'Default Blocklist'], cancelled: 2, titles: [{ ...APP, outcome: 'changed' }] },
    });
    expect([await listed(f.block, 'software'), await listed(f.allow, 'denied')]).toEqual([['Toolbar'], ['Toolbar']]);
    expect((await getTestDb().select().from(deviceCommands)).map((command) => command.status)).toEqual(['cancelled', 'cancelled']);
    expect(checks.policies.sort()).toEqual([f.block, f.allow].sort());
    await expect.poll(async () => (await getTestDb().select().from(softwarePolicyAudit).where(eq(softwarePolicyAudit.action, 'inventory_keep_removing_off')))
      .map(({ policyId, details }) => ({ policyId, cancelled: (details as Body).cancelled })).sort((a, b) => a.policyId!.localeCompare(b.policyId!)))
      .toEqual([f.block, f.allow].sort().map((policyId) => ({ policyId, cancelled: 1 })));
    await getTestDb().delete(deviceCommands);
    expect((await work()).removed).toEqual([]);
  });

  it('Stop removing finds the rule on the allowlist alone', async () => {
    await device();
    const allow = await list('Allowlist', OPEN, atSite());
    await keep();
    await work();
    expect(await stop()).toMatchObject({ status: 200, body: { policyId: allow, lists: ['Default Allowlist'], cancelled: 1 } });
    expect(await listed(allow, 'denied')).toEqual(['Toolbar']);
  });
});

describe('what reads the flag', () => {
  const summaryOf = async () => ((await post('/removals/summary', { orgId, titles: [APP] })).body as unknown as SoftwareRemovalSummaryResponse)
    .data[softwareRemovalTitleKey(APP.name, APP.vendor)];

  it('the status line reads it from either list and names the allowlist', async () => {
    const id = await device();
    const allow = await list('Allowlist', { ...OPEN, software: [{ ...APP, autoRemove: true, permittedOnly: true }] }, atSite());
    expect(await summaryOf()).toMatchObject({ keepRemoving: false });
    await setList(allow, { rules: { software: [], ...OPEN } });
    await keep();
    await getTestDb().insert(softwareComplianceStatus).values({
      deviceId: id, policyId: allow, status: 'violation', lastChecked: new Date(), remediationStatus: 'gave_up', uninstallRemediationAttempts: 5,
    });
    expect(await summaryOf()).toMatchObject({
      keepRemoving: true, keepRemovingInactive: false, keepRemovingEnforced: true, keepRemovingGaveUp: 1, keepRemovingLists: ['Default Allowlist'],
    });
    await setList(allow, { isActive: false });
    expect(await summaryOf()).toMatchObject({ keepRemoving: true, keepRemovingInactive: true, keepRemovingEnforced: false, keepRemovingGaveUp: 0 });
  });

  it('a flag on the blocklist is answered as before, without a name', async () => {
    await device();
    await list('Blocklist', { software: [{ ...APP, autoRemove: true }], denied: [{ ...APP, autoRemove: true }] } as never, atOrg(), { enforceMode: true });
    const summary = await summaryOf();
    expect(summary).toMatchObject({ keepRemoving: true, keepRemovingEnforced: true });
    expect(summary).not.toHaveProperty('keepRemovingLists');
  });

  it('Clear, all matching, counts a flag in denied of an active Default Allowlist', async () => {
    await device();
    const allow = await list('Allowlist', { ...OPEN, denied: [{ ...APP, autoRemove: true }, OTHER], software: [{ ...UNNAMED, permittedOnly: true, autoRemove: true }] }, atSite());
    const targets = async () => (await post('/query/targets', { action: 'clear', query: { orgId } })).body;
    expect(await targets()).toMatchObject({ eligibleCount: 3, keepRemovingCount: 1 });
    await setList(allow, { isActive: false });
    expect(await targets()).toMatchObject({ eligibleCount: 0, keepRemovingCount: 0 });
  });

  it('the approval card names the list that will hold the flag, and what enforcement does there', async () => {
    await device();
    const allow = await list('Allowlist', OPEN, atSite());
    const card = async () => describeSoftwareRemovalImpact(
      { action: 'remove', softwareName: APP.name, vendor: APP.vendor, deviceIds: ['d1'], keepRemoving: true },
      await runOutsideDbContext(() => withSystemDbAccessContext(() => readDenialFacts(orgId, 'keep_removing', APP))),
    );
    expect(await storesNothing(card)).toMatch(/added to the organization's Default Allowlist as denied.*Enforcement is turned on for that list/);
    expect(await card()).not.toContain('Default Blocklist');
    await setList(allow, { enforceMode: true });
    expect(await card()).not.toContain('Enforcement is turned on');
  });

  describe('the approval names the second list that gets a denial', () => {
    const inputs = {
      keep_removing: { action: 'remove', softwareName: APP.name, vendor: APP.vendor, deviceIds: ['d1'], keepRemoving: true },
      deny: { action: 'deny', softwareName: APP.name, vendor: APP.vendor },
    };
    const read = (action: keyof typeof inputs) => runOutsideDbContext(() => withSystemDbAccessContext(() => readDenialFacts(orgId, action, APP)));
    const text = async (action: keyof typeof inputs) => buildApprovalCardDetail('manage_software_inventory', inputs[action].action, inputs[action], { orgName: 'Org', denial: await read(action) })!;
    const UNINSTALLS = { enforceMode: true, remediationOptions: AUTO };
    const worlds: Array<[string, string, Kind, () => Promise<unknown>]> = [
      ['the blocklist decides', 'Default Allowlist', 'Allowlist', () => list('Blocklist', {}, atOrg())],
      ['the allowlist decides', 'Default Blocklist', 'Blocklist', () => list('Allowlist', OPEN, atSite())],
    ];
    it.each(worlds.flatMap((world) => (['keep_removing', 'deny'] as const).map((action) => [...world, action] as const)))('%s, %s is the second (%#)', async (_name, second, kind, makeFirst, action) => {
      await device();
      await makeFirst();
      const other = await list(kind, kind === 'Allowlist' ? OPEN : {});
      expect(await storesNothing(() => text(action))).toContain(`The application is also denied on the ${second}.`);
      // Each half of "uninstalls by itself" alone is not enough.
      for (const half of [{ enforceMode: true, remediationOptions: null }, { enforceMode: false, remediationOptions: AUTO }]) {
        await setList(other, half);
        expect(await text(action)).toContain(`The application is also denied on the ${second}.`);
      }
      await setList(other, UNINSTALLS);
      expect(await text(action)).toContain(`The application is also denied on the ${second}, which is enforced with automatic uninstall on, so it is uninstalled from the devices that list decides as well.`);
      // Denied there already, or the list is switched off: nothing changes there.
      const held = { software: [], ...OPEN, [kind === 'Allowlist' ? 'denied' : 'software']: [APP] };
      await setList(other, { rules: held as never });
      expect(await text(action)).not.toContain('is also denied');
      await setList(other, { rules: { software: [] }, isActive: false });
      expect(await read(action)).not.toHaveProperty('alsoDeniedOn');
    });

    it('what the card says is what the write does', async () => {
      await device();
      const [allow, block] = [await list('Allowlist', OPEN, atSite()), await list('Blocklist', {}, atOrg())];
      expect(await read('keep_removing')).toMatchObject({ deniedOn: 'Default Allowlist', alsoDeniedOn: { name: 'Default Blocklist' } });
      expect((await keep()).status).toBe(200);
      expect([await listed(allow, 'denied'), await listed(block, 'software')]).toEqual([['Toolbar (kept removed)'], ['Toolbar']]);
      expect(await read('keep_removing')).not.toHaveProperty('alsoDeniedOn');
    });
  });

  it('the assistant turns it off on the allowlist, and names a rule there that still removes the title', async () => {
    await device();
    const allow = await list('Allowlist', { ...OPEN, denied: [{ ...APP, autoRemove: true }, { name: 'Tool*', autoRemove: true }] }, atSite(), { enforceMode: true });
    const registry: Parameters<typeof registerSoftwareInventoryTools>[0] = new Map();
    registerSoftwareInventoryTools(registry);
    const off = async () => JSON.parse(await inToolContext(w.a, () => registry.get('manage_software_inventory')!
      .handler({ action: 'keep_removing_off', orgId, softwareName: APP.name, vendor: APP.vendor }, toolAuth(w.a))) as string) as Body;
    expect(await off()).toMatchObject({
      policyId: allow, turnedOff: true, lists: ['Default Allowlist'],
      stillKeepsRemoving: [{ name: 'Tool*', vendor: null, wildcard: true, policyName: 'Default Allowlist' }],
    });
    expect(await listed(allow, 'denied')).toEqual(['Toolbar', 'Tool* (kept removed)']);
    await setList(allow, { rules: { software: [], ...OPEN, denied: [{ ...APP, autoRemove: true }] } });
    const { message } = await off();
    expect(message).toMatch(/stays denied on the Default Allowlist/);
    expect(message).not.toContain('Default Blocklist');
    // Automatic uninstall removes it still, and a second time there is no flag to turn off.
    await setList(allow, { remediationOptions: AUTO });
    const again = await off();
    expect(again.message).toMatch(/had no keep removing on a default list of this organization.*Auto-uninstall is on for the Default Allowlist, so while it is enforced every application it denies is still uninstalled when found, and if it allows only listed applications, every one it does not name/);
    expect(again.message).not.toContain('Default Blocklist');
    expect((await stop()).body).toMatchObject({ autoUninstallAlreadyOn: true, autoUninstallLists: ['Default Allowlist'] });
  });
});
