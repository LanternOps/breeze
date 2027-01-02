/**
 * What the default blocklist would take over (#15430, wave A8). Each case makes
 * the change that Deny makes (ensureDefaultConfigPolicyLink) and asks the
 * resolver that the workers use before and after it: the devices the facts call
 * gained are exactly the ones that the list decides afterwards and did not before.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ statements: null as string[] | null }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<{ default: (url: string, options?: { connection?: { application_name?: string } }) => unknown }>();
  const wrapped = (url: string, options?: { connection?: { application_name?: string } }) =>
    actual.default(url, options?.connection?.application_name === 'breeze-api'
      ? { ...options, debug: (_connection: number, query: string) => { recorder.statements?.push(query); } } as typeof options
      : options);
  return { ...actual, default: Object.assign(wrapped, actual.default) };
});

import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyAutomations, configPolicyFeatureLinks, configurationPolicies, deviceGroupMemberships, deviceGroups,
  devices, softwarePolicies, type SoftwarePolicyRulesDefinition,
} from '../../db/schema';
import { resolveSoftwarePolicyWinnersForDevices } from '../../services/featureConfigResolver';
import {
  DEFAULT_BLOCKLIST_CONFIG_NAME, DEFAULT_BLOCKLIST_NAME, type DefaultListRow,
} from '../../services/softwareInventoryDefaultLists';
import { ensureDefaultConfigPolicyLink } from '../../services/softwareInventoryPolicy';
import { readListTakeover, type ListTakeover } from '../../services/softwareListTakeover';
import { createDevice, createSite } from './db-utils';
import { getTestDb } from './setup';
import { insertListPolicy, seedListAnswersWorld, toolAuth, type ListAnswersWorld } from './softwareListAnswers.fixtures';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const DENY_OTHER = { software: [{ name: 'Other Tool' }] } as SoftwarePolicyRulesDefinition;
const TITLE = { name: 'Bad App', vendor: 'Bad Vendor' };
type Level = 'partner' | 'organization' | 'site' | 'device_group' | 'device';
type Assignment = { level: Level; targetId: string; priority?: number; role?: string[]; os?: string[]; createdAt?: Date };

let w: ListAnswersWorld;
let orgId: string;
beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  w = await seedListAnswersWorld();
  orgId = w.a.organization.id;
});

const device = async (siteId = w.siteA1.id, values: Record<string, unknown> = {}, owner = orgId) => {
  const { id } = await createDevice({ orgId: owner, siteId });
  if (Object.keys(values).length > 0) await getTestDb().update(devices).set(values).where(eq(devices.id, id));
  return id;
};

const assign = async (configPolicyId: string, assignment: Assignment) => {
  const { role, os, ...rest } = assignment;
  await getTestDb().insert(configPolicyAssignments).values({ configPolicyId, ...rest, roleFilter: role ?? null, osFilter: os ?? null });
};

/** A configuration policy with (unless `undefined`) a software_policy link, and its assignments. */
async function config(input: {
  name?: string; partner?: boolean; parent?: string; link?: string | null; assignments?: Assignment[]; status?: 'active' | 'inactive';
}): Promise<string> {
  const [row] = await getTestDb().insert(configurationPolicies).values({
    orgId: input.partner ? null : orgId,
    partnerId: input.partner ? w.a.partner.id : null,
    name: input.name ?? `Config ${randomUUID().slice(0, 8)}`,
    status: input.status ?? 'active',
    ...(input.parent ? { parentPolicyId: input.parent } : {}),
  }).returning({ id: configurationPolicies.id });
  if (input.link !== undefined) {
    await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: row!.id, featureType: 'software_policy', featurePolicyId: input.link });
  }
  for (const assignment of input.assignments ?? []) await assign(row!.id, assignment);
  return row!.id;
}

/** Another software policy in force: its id. */
async function other(assignments: Assignment[], options: { partner?: boolean } = {}): Promise<string> {
  const id = await insertListPolicy(options.partner ? { partnerId: w.a.partner.id } : { orgId }, { mode: 'allowlist', rules: DENY_OTHER });
  await config({ partner: options.partner, link: id, assignments });
  return id;
}

/** The stored Default Blocklist; its configuration policy only when `assignments` is given. */
async function list(values: Partial<typeof softwarePolicies.$inferInsert> = {}, assignments?: Assignment[]): Promise<string> {
  const id = await insertListPolicy({ orgId }, { mode: 'blocklist', rules: DENY_OTHER });
  await getTestDb().update(softwarePolicies).set({ name: DEFAULT_BLOCKLIST_NAME, ...values }).where(eq(softwarePolicies.id, id));
  if (assignments) await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, link: id, assignments });
  return id;
}

const atOrg = (extra: Partial<Assignment> = {}): Assignment => ({ level: 'organization', targetId: orgId, ...extra });
const atPartner = (extra: Partial<Assignment> = {}): Assignment => ({ level: 'partner', targetId: w.a.partner.id, ...extra });
const atSite = (id: string, extra: Partial<Assignment> = {}): Assignment => ({ level: 'site', targetId: id, ...extra });

const nameOf = async (id: string) =>
  (await getTestDb().select({ name: softwarePolicies.name }).from(softwarePolicies).where(eq(softwarePolicies.id, id)))[0]!.name;

const partnerContext = (): DbAccessContext => ({
  scope: 'partner', orgId: null, accessibleOrgIds: [orgId, w.orgB.id], accessiblePartnerIds: [w.a.partner.id],
  userId: w.a.user.id, currentPartnerId: w.a.partner.id,
});
const orgContext = (): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: w.a.user.id, currentPartnerId: w.a.partner.id,
});

const listRow = async (): Promise<DefaultListRow | null> => ((await db.select({
  id: softwarePolicies.id, name: softwarePolicies.name, mode: softwarePolicies.mode, isActive: softwarePolicies.isActive,
  enforceMode: softwarePolicies.enforceMode, remediationOptions: softwarePolicies.remediationOptions, rules: softwarePolicies.rules,
}).from(softwarePolicies).where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME))))[0]
  ?? null) as DefaultListRow | null;

type Input = Partial<Parameters<typeof readListTakeover>[1]>;
async function ask(input: Input = {}, context: DbAccessContext = partnerContext()): Promise<ListTakeover> {
  return withDbAccessContext(context, async () => {
    const row = await listRow();
    return db.transaction((tx) => readListTakeover(tx, { orgId, action: 'deny', titles: [TITLE], list: row, ...input }));
  });
}
const code = async (input: Input = {}) => {
  const answer = await ask(input);
  if (!answer.ask) throw new Error('expected a question');
  return answer.confirmCode;
};

const winners = async () => withSystemDbAccessContext(async () => {
  const ids = (await db.select({ id: devices.id }).from(devices).where(inArray(devices.orgId, [orgId, w.orgB.id]))).map((row) => row.id);
  return resolveSoftwarePolicyWinnersForDevices(ids);
});

/** Asks, then writes what Deny writes, and compares with what the resolver says before and after. */
async function askAndProve(input: Input = {}): Promise<ListTakeover & { gainedInFact: string[] }> {
  const before = await winners();
  const answer = await ask(input);
  const listId = await withSystemDbAccessContext(async () => {
    const id = (await listRow())?.id
      ?? (await db.insert(softwarePolicies).values({
        orgId, name: DEFAULT_BLOCKLIST_NAME, mode: 'blocklist', rules: { software: [TITLE] }, isActive: true, enforceMode: false,
      }).returning({ id: softwarePolicies.id }))[0]!.id;
    await ensureDefaultConfigPolicyLink(orgId, id, DEFAULT_BLOCKLIST_CONFIG_NAME, null, { auth: toolAuth(w.a), viaAssistant: false });
    return id;
  });
  const after = await winners();
  const gained = [...after].flatMap(([id, winner]) =>
    (winner?.featurePolicyId === listId && before.get(id)?.featurePolicyId !== listId ? [id] : [])).sort();
  const displaced = new Map<string | null, number>();
  for (const id of gained) {
    const winner = before.get(id);
    if (winner) displaced.set(winner.featurePolicyId, (displaced.get(winner.featurePolicyId) ?? 0) + 1);
  }
  if (answer.ask) {
    expect([...answer.gainedDeviceIds].sort()).toEqual(gained);
    expect(answer.facts.gainedDeviceCount).toBe(gained.length);
    expect(answer.facts.displaced.map((entry) => entry.deviceCount).sort()).toEqual([...displaced.values()].sort());
  } else {
    expect([...displaced.values()]).toEqual([]);
  }
  return { ...answer, gainedInFact: gained };
}

/** A device that came after the write is decided by the list, as `futureDevices` said. */
async function expectListDecides(deviceId: string) {
  const [stored] = await getTestDb().select({ id: softwarePolicies.id }).from(softwarePolicies)
    .where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, DEFAULT_BLOCKLIST_NAME)));
  expect((await winners()).get(deviceId)?.featurePolicyId).toBe(stored!.id);
}

describe('the cases that ask', () => {
  runDb('a partner-wide policy decides the devices now', async () => {
    const devicesOfA = [await device(), await device(w.siteA2.id)];
    const policy = await other([atPartner()], { partner: true });
    const answer = await askAndProve();
    expect(answer).toMatchObject({
      ask: true,
      facts: {
        displaced: [{ name: await nameOf(policy), partnerWide: true, deviceCount: 2 }],
        gainedDeviceCount: 2, storedRuleCount: 0, removing: { count: 0, rules: [] },
      },
    });
    expect(answer.gainedInFact).toEqual(devicesOfA.sort());
  });

  runDb('an organization policy with a lower rank decides them now', async () => {
    await device();
    const policy = await other([atOrg({ priority: 5 })]);
    expect(await askAndProve()).toMatchObject({
      ask: true, facts: { displaced: [{ name: await nameOf(policy), partnerWide: false, deviceCount: 1 }] },
    });
  });

  runDb('a stored list with rules that was assigned nowhere gains devices', async () => {
    await device();
    await list();
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { displaced: [], gainedDeviceCount: 1, storedRuleCount: 1 } });
  });

  runDb('a stored list with rules that was assigned to fewer devices gains the others', async () => {
    await device();
    await device(w.siteA2.id);
    await list({}, [atSite(w.siteA1.id)]);
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { displaced: [], gainedDeviceCount: 1 } });
  });

  runDb('the link of its configuration policy named another policy', async () => {
    await device();
    const policy = await insertListPolicy({ orgId }, { mode: 'blocklist', rules: DENY_OTHER });
    await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, link: policy, assignments: [atOrg()] });
    await list();
    expect(await askAndProve()).toMatchObject({
      ask: true, facts: { displaced: [{ name: await nameOf(policy), deviceCount: 1 }], gainedDeviceCount: 1, storedRuleCount: 1 },
    });
  });

  runDb('a winning link without a policy is displaced without a name', async () => {
    await device();
    await config({ link: null, assignments: [atPartner()], partner: true });
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { displaced: [{ name: null, deviceCount: 1 }] } });
  });

  runDb('an organization without devices, under a partner-wide policy', async () => {
    await other([atPartner()], { partner: true });
    expect(await askAndProve()).toMatchObject({
      ask: true, facts: { displaced: [], gainedDeviceCount: 0, futureDevices: true }, gainedDeviceIds: [],
    });
  });

  runDb('an organization without devices, and a stored list with rules', async () => {
    await list();
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { futureDevices: true, storedRuleCount: 1 } });
  });

  runDb('an empty site that another policy decides, where the list has the higher rank', async () => {
    await device();
    await other([atSite(w.siteA2.id, { priority: 5 })]);
    await list({}, [atOrg(), atSite(w.siteA2.id)]);
    // The list decides the empty site already: the same devices as before.
    expect(await askAndProve()).toMatchObject({ ask: false });
  });

  runDb('an empty site: the unlinked configuration policy of the list is assigned there', async () => {
    await device();
    await other([atSite(w.siteA2.id, { priority: 5 })]);
    await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, assignments: [atOrg(), atSite(w.siteA2.id)] });
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { displaced: [], gainedDeviceCount: 1, futureDevices: true } });
  });

  runDb('a site that is not there yet, where every site of today has a policy of its own', async () => {
    await other([atSite(w.siteA1.id), atSite(w.siteA2.id)]);
    await other([atPartner()], { partner: true });
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { gainedDeviceCount: 0, futureDevices: true } });
    const later = await createSite({ orgId });
    await expectListDecides(await device(later.id));
  });

  for (const [what, filter] of [['role', { role: ['printer'] }], ['system', { os: ['linux'] }]] as const) {
    runDb(`an assignment for a ${what} without a device asks`, async () => {
      await device();
      await other([atPartner({ role: undefined, os: undefined, ...(filter as object) })], { partner: true });
      expect(await askAndProve()).toMatchObject({ ask: true, facts: { displaced: [], gainedDeviceCount: 1, futureDevices: true } });
      await expectListDecides(await device(w.siteA1.id, what === 'role' ? { deviceRole: 'printer' } : { osType: 'linux' }));
    });
  }

  runDb('a group without a device, where only the group brings the list', async () => {
    await device();
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId, name: 'Empty', type: 'static' }).returning({ id: deviceGroups.id });
    await list({ rules: { software: [] } }, [atOrg()]);
    await other([atSite(w.siteA1.id), atSite(w.siteA2.id)]);
    expect(await askAndProve()).toMatchObject({ ask: false });
    const child = (await getTestDb().select({ id: configurationPolicies.id }).from(configurationPolicies)
      .where(eq(configurationPolicies.name, DEFAULT_BLOCKLIST_CONFIG_NAME)))[0]!.id;
    await getTestDb().delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, child));
    await assign(child, { level: 'device_group', targetId: group!.id });
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { gainedDeviceCount: 0, futureDevices: true } });
  });

  runDb('a child policy that inherits the link', async () => {
    await device();
    await device(w.siteA2.id);
    const parent = await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME });
    await config({ parent, assignments: [atSite(w.siteA2.id)] });
    await other([atSite(w.siteA2.id, { priority: 9 }), atSite(w.siteA1.id)]);
    expect(await askAndProve()).toMatchObject({ ask: true, facts: { displaced: [{ deviceCount: 1 }], gainedDeviceCount: 1 } });
  });

  runDb('a child policy with a link of its own keeps its devices', async () => {
    await device();
    const parent = await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME });
    const own = await insertListPolicy({ orgId }, { mode: 'blocklist', rules: DENY_OTHER });
    await config({ parent, link: own, assignments: [atSite(w.siteA1.id), atSite(w.siteA2.id)] });
    expect(await askAndProve()).toMatchObject({ ask: false, gainedInFact: [] });
  });

  runDb('a second assignment of the same configuration policy, at a site', async () => {
    await device();
    await device(w.siteA2.id);
    await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, assignments: [atSite(w.siteA2.id)] });
    const policy = await other([atSite(w.siteA2.id, { priority: 3 }), atOrg({ priority: -1 })]);
    expect(await askAndProve()).toMatchObject({
      ask: true, facts: { displaced: [{ name: await nameOf(policy), deviceCount: 1 }], gainedDeviceCount: 1 },
    });
  });

  runDb('an assignment of the configuration policy to one device, and to a group', async () => {
    const [one, two, three] = [await device(), await device(), await device()];
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId, name: 'Some', type: 'static' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(deviceGroupMemberships).values({ deviceId: two, groupId: group!.id, orgId });
    await other([atSite(w.siteA1.id)]);
    await config({
      name: DEFAULT_BLOCKLIST_CONFIG_NAME,
      assignments: [{ level: 'device', targetId: one }, { level: 'device_group', targetId: group!.id }],
    });
    const answer = await askAndProve();
    expect(answer.gainedInFact).toEqual([one, two].sort());
    expect(answer.gainedInFact).not.toContain(three);
  });

  runDb('an existing assignment keeps its role filter', async () => {
    await device(w.siteA1.id, { deviceRole: 'server' });
    const workstation = await device(w.siteA1.id, { deviceRole: 'workstation' });
    await other([atPartner()], { partner: true });
    await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, assignments: [atOrg({ role: ['workstation'] })] });
    expect((await askAndProve()).gainedInFact).toEqual([workstation]);
  });
});

describe('the cases that do not ask', () => {
  runDb('a new list that takes over nothing does not ask', async () => {
    await device();
    expect(await askAndProve()).toMatchObject({ ask: false, gainedInFact: [expect.any(String)] });
  });

  runDb('a new list that every other policy outranks does not ask', async () => {
    await device();
    await other([atOrg()]);
    expect(await askAndProve()).toMatchObject({ ask: false, gainedInFact: [] });
  });

  runDb('a list that decides the same devices does not ask', async () => {
    await device();
    await list({}, [atOrg()]);
    await other([atPartner()], { partner: true });
    expect(await askAndProve()).toMatchObject({ ask: false, gainedInFact: [] });
  });

  runDb('a stored list without rules, or switched off, that takes no device from a policy does not ask', async () => {
    await device();
    const id = await list({ rules: { software: [], approved: [{ name: 'Kept' }] } as unknown as SoftwarePolicyRulesDefinition });
    expect(await ask()).toEqual({ ask: false });
    await getTestDb().update(softwarePolicies).set({ rules: DENY_OTHER, isActive: false }).where(eq(softwarePolicies.id, id));
    expect(await ask()).toEqual({ ask: false });
  });

  runDb('assignments of other organizations and inactive policies count for nothing', async () => {
    await device();
    const foreign = await insertListPolicy({ partnerId: w.a.partner.id }, { mode: 'blocklist', rules: DENY_OTHER });
    await config({ partner: true, link: foreign, assignments: [{ level: 'organization', targetId: w.orgB.id }, atSite(w.siteB.id)] });
    await config({ partner: true, link: foreign, assignments: [atPartner()], status: 'inactive' });
    expect(await askAndProve()).toMatchObject({ ask: false });
  });
});

describe('who sees what', () => {
  runDb('at organization level, under a partner-wide policy: the devices, without the name', async () => {
    await device();
    await device(w.siteB.id, {}, w.orgB.id);
    await other([atPartner()], { partner: true });
    expect(await ask({}, orgContext())).toMatchObject({
      ask: true, facts: { displaced: [{ name: null, partnerWide: true, deviceCount: 1 }], gainedDeviceCount: 1 },
    });
  });

  runDb('at organization level, the name of an organization policy', async () => {
    await device();
    const policy = await other([atOrg({ priority: 2 })]);
    expect(await ask({}, orgContext())).toMatchObject({ facts: { displaced: [{ name: await nameOf(policy), partnerWide: false }] } });
  });

  runDb('a policy of neither the organization nor its partner has no name', async () => {
    const foreign = await insertListPolicy({ orgId: w.orgB.id }, { mode: 'allowlist', rules: DENY_OTHER });
    const configId = await config({
      partner: true, link: await insertListPolicy({ partnerId: w.a.partner.id }, { mode: 'allowlist', rules: DENY_OTHER }), assignments: [atPartner()],
    });
    // The database refuses such a link, so it is written past its triggers.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.update(configPolicyFeatureLinks).set({ featurePolicyId: foreign }).where(eq(configPolicyFeatureLinks.configPolicyId, configId));
    });
    await device();
    for (const context of [partnerContext(), orgContext()]) {
      expect(await ask({}, context)).toMatchObject({ facts: { displaced: [{ name: null, deviceCount: 1 }] } });
    }
  });

  runDb('the code is the same for both', async () => {
    await device();
    await other([atPartner()], { partner: true });
    const [partner, organization] = [await ask(), await ask({}, orgContext())];
    expect(partner.ask && organization.ask && partner.confirmCode === organization.confirmCode).toBe(true);
  });

  runDb('counts hold only devices of the organization that are in use', async () => {
    const mine = await device();
    await device(w.siteA1.id, { isEphemeral: true });
    await device(w.siteB.id, {}, w.orgB.id);
    await other([atPartner()], { partner: true });
    expect(await ask()).toMatchObject({ gainedDeviceIds: [mine], facts: { displaced: [{ deviceCount: 1 }] } });
  });
});

describe('the rules that come into force', () => {
  const RULES = { software: [
    { name: 'Remote Tool', vendor: 'Tool Vendor', autoRemove: true }, { name: 'Toolbar*' }, { name: 'Breeze Agent', autoRemove: true },
  ] } as SoftwarePolicyRulesDefinition;

  runDb('the rules that would remove by themselves are named with their wait', async () => {
    await device();
    await list({ rules: RULES, enforceMode: true, remediationOptions: { gracePeriod: 48 } });
    expect(await ask()).toMatchObject({
      facts: { storedRuleCount: 3, removing: { count: 1, rules: [{ name: 'Remote Tool', vendor: 'Tool Vendor', waitHours: 48 }] } },
    });
  });

  runDb('with the list-wide option every rule removes, the one that the request adds too', async () => {
    await device();
    await list({ rules: RULES, enforceMode: true, remediationOptions: { autoUninstall: true, gracePeriod: 1 } });
    expect(await ask()).toMatchObject({ facts: { removing: { count: 3 } } });
    // One that the list holds already is counted once.
    expect(await ask({ titles: [{ name: 'Remote Tool', vendor: 'Tool Vendor' }] })).toMatchObject({ facts: { removing: { count: 2 } } });
  });

  runDb('"keep removing" switches enforcement on, so the flagged rules of a list without it are named', async () => {
    await device();
    await list({ rules: RULES, enforceMode: false });
    expect(await ask()).toMatchObject({ facts: { removing: { count: 0, rules: [] } } });
    expect(await ask({ action: 'keep_removing' })).toMatchObject({ facts: { removing: { count: 1 } } });
  });

  runDb('at most 50 are named', async () => {
    await device();
    const software = Array.from({ length: 60 }, (_, i) => ({ name: `Tool ${i}`, autoRemove: true }));
    await list({ rules: { software }, enforceMode: true });
    const answer = await ask();
    expect(answer).toMatchObject({ facts: { removing: { count: 60 } } });
    expect(answer.ask && answer.facts.removing.rules).toHaveLength(50);
  });
});

describe('the confirm code', () => {
  let listId: string;
  let otherConfig: string;
  let defaultConfig: string;
  beforeEach(async () => {
    if (!process.env.DATABASE_URL) return;
    await device();
    listId = await list();
    const policy = await insertListPolicy({ partnerId: w.a.partner.id }, { mode: 'allowlist', rules: DENY_OTHER });
    otherConfig = await config({ partner: true, link: policy, assignments: [atPartner()] });
    defaultConfig = await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, link: listId, assignments: [atSite(w.siteA2.id)] });
  });

  const changes = (what: string, change: () => Promise<unknown>) => runDb(`${what} changes it`, async () => {
    const before = await code();
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(await code()).toBe(before);
    await change();
    expect(await code()).not.toBe(before);
  });
  const setList = (values: Partial<typeof softwarePolicies.$inferInsert>) =>
    getTestDb().update(softwarePolicies).set(values).where(eq(softwarePolicies.id, listId));
  const setAssignments = (configPolicyId: string, values: Partial<typeof configPolicyAssignments.$inferInsert>) =>
    getTestDb().update(configPolicyAssignments).set(values).where(eq(configPolicyAssignments.configPolicyId, configPolicyId));

  changes('another device that would change hands', () => device());
  changes('another deciding policy of a device', async () => {
    const policy = await insertListPolicy({ partnerId: w.a.partner.id }, { mode: 'allowlist', rules: DENY_OTHER });
    await getTestDb().update(configPolicyFeatureLinks).set({ featurePolicyId: policy }).where(eq(configPolicyFeatureLinks.configPolicyId, otherConfig));
  });
  changes('a rule of the list', () => setList({ rules: { software: [{ name: 'Other Tool' }, { name: 'One More' }] } }));
  changes('the enforcement switch', () => setList({ enforceMode: true }));
  changes('the wait', () => setList({ remediationOptions: { gracePeriod: 5 } }));
  changes('the approval generation', () => setList({ approvalGeneration: 77 }));
  changes('a new assignment of the list\'s configuration policy', () => assign(defaultConfig, atSite(w.siteA1.id, { role: ['printer'] })));
  changes('the priority of an assignment for future devices', () => setAssignments(otherConfig, { priority: 4 }));
  changes('the role of an assignment for future devices', () => setAssignments(otherConfig, { roleFilter: ['unknown'] }));
  changes('the link of the list\'s configuration policy', () => getTestDb().delete(configPolicyFeatureLinks)
    .where(eq(configPolicyFeatureLinks.configPolicyId, defaultConfig)));
  changes('a child policy', () => config({ parent: defaultConfig }));

  // The assignment to the organization is new here, so all that the policy carries takes effect with it.
  const link = (configPolicyId: string, inlineSettings: unknown, featureType = 'helper') => getTestDb().insert(configPolicyFeatureLinks)
    .values({ configPolicyId, featureType, inlineSettings } as never).returning({ id: configPolicyFeatureLinks.id }).then((rows) => rows[0]!.id);
  const setLink = (id: string, values: Partial<typeof configPolicyFeatureLinks.$inferInsert>) =>
    getTestDb().update(configPolicyFeatureLinks).set(values).where(eq(configPolicyFeatureLinks.id, id));
  const child = async () => {
    const parent = await config({ partner: true });
    await getTestDb().delete(configurationPolicies).where(eq(configurationPolicies.id, defaultConfig));
    defaultConfig = await config({ name: DEFAULT_BLOCKLIST_CONFIG_NAME, parent, link: listId, assignments: [atSite(w.siteA2.id)] });
    return parent;
  };
  changes('another feature that the list\'s configuration policy carries', () => link(defaultConfig, { enabled: true }));
  runDb('another feature that it inherits changes it', async () => {
    const parent = await child();
    const before = await code();
    await link(parent, { enabled: true });
    expect(await code()).not.toBe(before);
  });

  runDb('the content of a link changes it, own or inherited, and its time does not', async () => {
    const parent = await child();
    for (const [owner, featureType] of [[defaultConfig, 'helper'], [parent, 'warranty']] as const) {
      const id = await link(owner, { enabled: true }, featureType);
      const before = await code();
      await setLink(id, { updatedAt: new Date(Date.now() + 60_000) });
      expect(await code()).toBe(before);
      await setLink(id, { inlineSettings: { enabled: false } });
      expect(await code()).not.toBe(before);
    }
  });

  runDb('what an automation does, and in which order, changes it', async () => {
    const id = await link(defaultConfig, null, 'automation');
    const [item] = await getTestDb().insert(configPolicyAutomations).values({
      featureLinkId: id, name: 'Clean', triggerType: 'schedule', actions: [{ type: 'a' }, { type: 'b' }],
    } as never).returning({ id: configPolicyAutomations.id });
    const before = await code();
    await getTestDb().update(configPolicyAutomations).set({ actions: [{ type: 'b' }, { type: 'a' }] } as never).where(eq(configPolicyAutomations.id, item!.id));
    expect(await code()).not.toBe(before);
  });

  runDb('a parent\'s link that the policy overrides does not, nor any where the assignment is there already', async () => {
    const parent = await child();
    await link(defaultConfig, { enabled: true });
    const overridden = await link(parent, { enabled: true });
    const before = await code();
    await setLink(overridden, { inlineSettings: { enabled: false } });
    expect(await code()).toBe(before);
    // Assigned to the organization already, for printers: its links are in effect. The software link names no list, so it still asks.
    await getTestDb().update(configPolicyFeatureLinks).set({ featurePolicyId: null })
      .where(and(eq(configPolicyFeatureLinks.configPolicyId, defaultConfig), eq(configPolicyFeatureLinks.featureType, 'software_policy')));
    await assign(defaultConfig, atOrg({ role: ['printer'] }));
    const assigned = await code();
    await link(defaultConfig, { enabled: true }, 'warranty');
    expect(await code()).toBe(assigned);
  });

  runDb('a new device that changes nothing does not', async () => {
    const before = await code();
    await device(w.siteA2.id);
    expect(await code()).toBe(before);
  });

  runDb('an assignment of another policy to one device that the list does not take does not', async () => {
    const before = await code();
    const policy = await insertListPolicy({ orgId }, { mode: 'blocklist', rules: DENY_OTHER });
    await config({ link: policy, assignments: [{ level: 'device', targetId: await device() }] });
    expect(await code()).toBe(before);
  });

  runDb('another organization, other titles or another action change it', async () => {
    const before = await code();
    expect(await code({ titles: [{ name: 'Bad App', vendor: null }] })).not.toBe(before);
    expect(await code({ titles: [TITLE, { name: 'Second', vendor: null }] })).not.toBe(before);
    expect(await code({ action: 'keep_removing' })).not.toBe(before);
    const orgB = await ask({ orgId: w.orgB.id, list: null });
    expect(orgB.ask && orgB.confirmCode).not.toBe(before);
  });

  runDb('the order of rows does not, nor the case of a title', async () => {
    await device();
    const second = { name: 'Second', vendor: null };
    const before = await code({ titles: [TITLE, second] });
    // Rewritten rows move to the end of the table.
    const rows = await getTestDb().select({ id: devices.id }).from(devices).where(eq(devices.orgId, orgId));
    await getTestDb().update(devices).set({ hostname: 'moved' }).where(eq(devices.id, rows[0]!.id));
    await setAssignments(otherConfig, { assignedBy: null });
    expect(await code({ titles: [second, { name: 'BAD APP', vendor: 'bad vendor' }] })).toBe(before);
  });
});

describe('what it costs', () => {
  runDb('reads as many statements for 300 devices as for 10, and only reads', async () => {
    await other([atPartner()], { partner: true });
    await other([atSite(w.siteA2.id)]);
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId, name: 'Some', type: 'static' }).returning({ id: deviceGroups.id });
    await list({}, [{ level: 'device_group', targetId: group!.id }]);
    const add = async (count: number) => {
      const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, (_, i) => ({
        orgId, siteId: i % 2 ? w.siteA1.id : w.siteA2.id, agentId: randomUUID(), hostname: `many-${i}`,
        osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0',
      }))).returning({ id: devices.id });
      await getTestDb().insert(deviceGroupMemberships)
        .values(rows.filter((_, i) => i % 5 === 0).map((row) => ({ deviceId: row.id, groupId: group!.id, orgId })));
    };
    const measure = async () => {
      recorder.statements = [];
      try {
        const answer = await withDbAccessContext(partnerContext(), async () => {
          const row = await listRow();
          return db.transaction(async (tx) => {
            recorder.statements = [];
            const result = await readListTakeover(tx, { orgId, action: 'deny', titles: [TITLE], list: row });
            return { result, statements: recorder.statements! };
          });
        });
        return answer;
      } finally {
        recorder.statements = null;
      }
    };
    await add(10);
    const ten = await measure();
    await add(290);
    const many = await measure();
    expect(ten.result).toMatchObject({ ask: true });
    expect(many.result.ask && many.result.facts.gainedDeviceCount).toBeGreaterThan(100);
    // Four classes of devices (two sites, in the group or not), about four statements each, and what is read once.
    expect(many.statements.length).toBeLessThanOrEqual(32);
    expect(many.statements.length).toBe(ten.statements.length);
    for (const statement of many.statements) {
      expect(statement).not.toMatch(/\bfor (no key )?(update|share)\b|advisory|savepoint|^\s*(insert|update|delete)\b/i);
    }
  });
});
