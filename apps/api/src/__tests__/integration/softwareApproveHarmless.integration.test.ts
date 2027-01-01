/**
 * Section 3 of the spec (vuln-patch/2026-12-27-approve-and-deny-side-by-side)
 * on real rows, through the production routes and the real compliance pass: an
 * inventory Approve, for one title or many, records its answer and does
 * nothing else. It creates no link or assignment, and a list only where there
 * is none, for the record. It changes no deciding policy, queues and removes
 * nothing, and no pass after it finds anything that the pass before it did not.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every running server knows `approved` and `denied`; softwareSideBySide has the other answers.
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: vi.fn(async () => ({ ok: true })),
}));

const queued = vi.hoisted(() => ({ uninstalls: [] as string[], installs: [] as string[] }));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (_policyId: string, deviceIds: string[]) => {
    queued.uninstalls.push(...deviceIds);
    return deviceIds.length;
  }),
  scheduleSoftwareInstallRemediation: vi.fn(async (_policyId: string, targets: Array<{ deviceId: string }>) => {
    queued.installs.push(...targets.map((target) => target.deviceId));
    return targets.map((target) => target.deviceId);
  }),
}));

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  softwareCatalog,
  softwareComplianceStatus,
  softwareInventory,
  softwarePolicies,
  type SoftwarePolicyRulesDefinition,
  type SoftwarePolicyViolation,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { resolveSoftwarePolicyWinnersForDevices } from '../../services/featureConfigResolver';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { createDevice, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { seedListAnswersWorld, type ListAnswersWorld } from './softwareListAnswers.fixtures';

const APP = { name: 'Example Toolbar', vendor: 'Example Corp' };
const SECOND = { name: 'Example Reader', vendor: 'Example Corp' };
const UNNAMED = { name: 'Unnamed App', vendor: 'Someone' };

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

type Mode = 'allowlist' | 'blocklist';
const DEFAULT_NAME = { allowlist: 'Default Allowlist', blocklist: 'Default Blocklist' } as const;

/** A software policy, with a configuration policy of its own where it is `assigned`. */
async function insertList(
  owner: { orgId: string } | { partnerId: string },
  mode: Mode,
  rules: SoftwarePolicyRulesDefinition,
  over: Partial<typeof softwarePolicies.$inferInsert> & { assigned?: { level: 'organization' | 'partner' | 'site' | 'device'; targetId: string } } = {},
): Promise<string> {
  const { assigned, ...values } = over;
  const testDb = getTestDb();
  const [policy] = await testDb.insert(softwarePolicies)
    .values({ ...owner, name: DEFAULT_NAME[mode], mode, rules, ...values }).returning({ id: softwarePolicies.id });
  if (assigned) {
    const [config] = await testDb.insert(configurationPolicies)
      .values({ ...owner, name: `Config ${randomUUID().slice(0, 8)}`, status: 'active' }).returning({ id: configurationPolicies.id });
    await testDb.insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
    await testDb.insert(configPolicyAssignments).values({ configPolicyId: config!.id, ...assigned, priority: 0 });
  }
  return policy!.id;
}

const app = new Hono();
app.route('/software-inventory', softwareInventoryRoutes);

function post(env: TestEnvironment, path: string, body: unknown) {
  return app.request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** One Approve of APP, by the row action or in bulk. */
const APPROVES = {
  single: (env: TestEnvironment) => post(env, '/approve', { softwareName: APP.name, vendor: APP.vendor }),
  bulk: (env: TestEnvironment) => post(env, '/bulk', { action: 'approve', titles: [APP] }),
};
const KINDS = ['single', 'bulk'] as const;

async function install(orgId: string, deviceId: string, titles: Array<{ name: string; vendor: string | null; catalogId?: string }>) {
  await getTestDb().insert(softwareInventory)
    .values(titles.map((title) => ({ orgId, deviceId, version: '1.0', lastSeen: new Date(), ...title })));
}

/** Every row an Approve could touch, as text, except the rules and the edit stamps of a policy. */
async function everythingElse() {
  const testDb = getTestDb();
  const rows = async (query: ReturnType<typeof sql>) =>
    (await testDb.execute(query) as unknown as Array<{ row: string }>).map((entry) => entry.row);
  return {
    policies: await rows(sql`SELECT (to_jsonb(p) - 'rules' - 'updated_at' - 'approval_generation')::text AS row FROM ${softwarePolicies} p ORDER BY id`),
    configs: await rows(sql`SELECT to_jsonb(c)::text AS row FROM ${configurationPolicies} c ORDER BY id`),
    links: await rows(sql`SELECT to_jsonb(l)::text AS row FROM ${configPolicyFeatureLinks} l ORDER BY id`),
    assignments: await rows(sql`SELECT to_jsonb(a)::text AS row FROM ${configPolicyAssignments} a ORDER BY id`),
    commands: await rows(sql`SELECT to_jsonb(c)::text AS row FROM ${deviceCommands} c ORDER BY id`),
    findings: await rows(sql`SELECT to_jsonb(s)::text AS row FROM ${softwareComplianceStatus} s ORDER BY id`),
  };
}

/** Every policy as its row's own text, by id. */
async function policyTexts(): Promise<Map<string, string>> {
  const rows = await getTestDb().select({ id: softwarePolicies.id, text: sql<string>`to_jsonb(${softwarePolicies})::text` })
    .from(softwarePolicies).orderBy(asc(softwarePolicies.id));
  return new Map(rows.map((row) => [row.id, row.text]));
}

const rulesOf = async (id: string) =>
  (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, id)))[0]!.rules;

async function winners(deviceIds: string[]) {
  const found = await asSystem(() => resolveSoftwarePolicyWinnersForDevices(deviceIds));
  return deviceIds.map((id) => found.get(id)?.featurePolicyId ?? null);
}

/** One compliance pass over every active policy: its findings, and what it queued. */
async function pass() {
  queued.uninstalls.length = 0;
  queued.installs.length = 0;
  const policies = await getTestDb().select({ id: softwarePolicies.id, generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.isActive, true));
  for (const { id, generation } of policies) {
    await asSystem(() => processCheckPolicy({ type: 'check-policy', policyId: id, generation }));
  }
  const rows = await getTestDb().select({
    deviceId: softwareComplianceStatus.deviceId, policyId: softwareComplianceStatus.policyId, violations: softwareComplianceStatus.violations,
  }).from(softwareComplianceStatus);
  const findings = rows.flatMap((row) => ((row.violations ?? []) as SoftwarePolicyViolation[]).map((finding) => JSON.stringify([
    row.deviceId, row.policyId, finding.type, finding.severity,
    finding.software?.name ?? finding.rule?.name, finding.software?.vendor ?? finding.rule?.vendor ?? null,
  ])));
  return { findings, uninstalls: [...queued.uninstalls], installs: [...queued.installs] };
}

interface Seeded {
  world: ListAnswersWorld;
  orgId: string;
  /** On site A1 and on site A2; each has APP and UNNAMED. */
  deviceIds: string[];
}

async function seed(followers = true): Promise<Seeded> {
  const world = await seedListAnswersWorld();
  const orgId = world.a.organization.id;
  const deviceIds: string[] = [];
  for (const site of followers ? [world.siteA1, world.siteA2] : []) {
    const { id } = await createDevice({ orgId, siteId: site.id });
    await install(orgId, id, [APP, UNNAMED]);
    deviceIds.push(id);
  }
  if (!followers) {
    // A bulk answer needs the title in the inventory of some device; the list is on the other site.
    const { id } = await createDevice({ orgId, siteId: world.siteA1.id });
    await install(orgId, id, [APP]);
  }
  return { world, orgId, deviceIds };
}

const REMOVES = { enforceMode: true, remediationOptions: { autoUninstall: true } };
const DENIED: SoftwarePolicyRulesDefinition = { software: [APP, SECOND] };

/** The worlds of section 3: what is stored. */
const WORLDS: Array<{
  name: string;
  followers?: false;
  lists: (seeded: Seeded) => Promise<unknown>;
  /** The Approve makes the list that holds the answer. */
  creates?: true;
}> = [
  {
    name: 'only denied titles',
    lists: ({ orgId }) => insertList({ orgId }, 'blocklist', DENIED, { assigned: { level: 'organization', targetId: orgId } }),
  },
  {
    name: 'only denied titles, on a list that removes by itself',
    lists: ({ orgId }) => insertList({ orgId }, 'blocklist', DENIED, { ...REMOVES, assigned: { level: 'organization', targetId: orgId } }),
  },
  { name: 'no list at all', lists: async () => undefined, creates: true },
  {
    name: 'a blocklist on some devices only',
    lists: ({ orgId, world }) => insertList({ orgId }, 'blocklist', DENIED, { ...REMOVES, assigned: { level: 'site', targetId: world.siteA1.id } }),
  },
  {
    name: 'a blocklist that no device follows yet',
    followers: false,
    lists: ({ orgId, world }) => insertList({ orgId }, 'blocklist', DENIED, { ...REMOVES, assigned: { level: 'site', targetId: world.siteA2.id } }),
  },
  {
    name: 'a blocklist of the partner decides',
    lists: async ({ orgId, world }) => {
      const partnerId = world.a.partner.id;
      await insertList({ partnerId }, 'blocklist', DENIED, { name: 'Partner list', ...REMOVES, assigned: { level: 'partner', targetId: partnerId } });
      await insertList({ orgId }, 'blocklist', DENIED);
    },
  },
  {
    name: 'a stored strict allowlist that is not in force beside a blocklist that is',
    lists: async ({ orgId }) => {
      await insertList({ orgId }, 'blocklist', DENIED, { ...REMOVES, assigned: { level: 'organization', targetId: orgId } });
      await insertList({ orgId }, 'allowlist', { software: [SECOND] }, REMOVES);
    },
  },
  {
    name: 'a strict allowlist in force that removes by itself',
    lists: ({ orgId }) => insertList({ orgId }, 'allowlist', { software: [SECOND] }, { ...REMOVES, assigned: { level: 'organization', targetId: orgId } }),
  },
];

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe.each(KINDS)('Approve does nothing but record its answer: %s', (kind) => {
  it.each(WORLDS)('$name', async (world) => {
    const seeded = await seed(world.followers !== false);
    await world.lists(seeded);
    const before = await pass();
    const [rows, deciding] = [await everythingElse(), await winners(seeded.deviceIds)];

    const res = await APPROVES[kind](seeded.world.a);

    const body = await res.json() as Record<string, unknown>;
    expect(res.status, JSON.stringify(body)).toBe(world.creates && kind === 'single' ? 201 : 200);
    expect(body.approval).toEqual(kind === 'single' ? 'allowed' : { allowed: 1, takenOffBlocklist: 0 });
    const { policies, ...rest } = await everythingElse();
    const { policies: policiesBefore, ...restBefore } = rows;
    expect(rest).toEqual(restBefore);
    expect(policies.filter((row) => !policiesBefore.includes(row))).toHaveLength(world.creates ? 1 : 0);
    expect(policiesBefore.filter((row) => !policies.includes(row))).toEqual([]);
    expect(await winners(seeded.deviceIds)).toEqual(deciding);

    const after = await pass();
    expect(before.findings).toEqual(expect.arrayContaining(after.findings));
    for (const what of ['uninstalls', 'installs'] as const) expect(before[what]).toEqual(expect.arrayContaining(after[what]));
  });

  it('an enforced list that removed the approved title queues nothing after it, and the unnamed title stays', async () => {
    const seeded = await seed();
    await insertList({ orgId: seeded.orgId }, 'blocklist', DENIED, { ...REMOVES, assigned: { level: 'organization', targetId: seeded.orgId } });
    // The pass does see the title while it is denied.
    expect((await pass()).uninstalls.sort()).toEqual([...seeded.deviceIds].sort());

    expect((await APPROVES[kind](seeded.world.a)).status).toBe(200);

    expect(await pass()).toEqual({ findings: [], uninstalls: [], installs: [] });
  });

  it('two required rules for one catalog item with automatic install: both stay, nothing is missing or installed', async () => {
    const seeded = await seed();
    const [item] = await getTestDb().insert(softwareCatalog)
      .values({ orgId: seeded.orgId, name: 'Example Toolbar' }).returning({ id: softwareCatalog.id });
    const catalogId = item!.id;
    await getTestDb().update(softwareInventory).set({ catalogId }).where(eq(softwareInventory.name, APP.name));
    const required = [{ ...APP, catalogId }, { name: 'Example Toolbar Suite', catalogId }];
    const listId = await insertList({ orgId: seeded.orgId }, 'allowlist', { software: required, allowUnknown: true }, {
      enforceMode: true, remediationOptions: { autoInstall: true }, assigned: { level: 'organization', targetId: seeded.orgId },
    });
    const before = await pass();

    expect((await APPROVES[kind](seeded.world.a)).status).toBe(200);

    expect((await rulesOf(listId) as { software: unknown[] }).software).toEqual([...required, { ...APP, permittedOnly: true }]);
    const after = await pass();
    expect(before.findings).toEqual(expect.arrayContaining(after.findings));
    expect(before.installs).toEqual(expect.arrayContaining(after.installs));
  });

  it('an unnamed title approved on a strict allowlist: its waiting automatic uninstall ends, a person\'s goes on and is counted', async () => {
    const seeded = await seed();
    const { orgId, deviceIds, world } = seeded;
    const listId = await insertList({ orgId }, 'allowlist', { software: [SECOND] }, { ...REMOVES, assigned: { level: 'organization', targetId: orgId } });
    const queue = async (deviceId: string, name: string, over: Partial<typeof deviceCommands.$inferInsert> = {}, payload = {}) =>
      (await getTestDb().insert(deviceCommands).values({
        deviceId, submittedOrgId: orgId, type: 'software_uninstall', status: 'pending', targetRole: 'agent',
        payload: { name, policyId: listId, source: 'software_policy', ...payload }, ...over,
      }).returning({ id: deviceCommands.id }))[0]!.id;
    const automatic = await queue(deviceIds[0]!, APP.name);
    const otherTitle = await queue(deviceIds[0]!, UNNAMED.name);
    const ordered = await queue(deviceIds[1]!, APP.name, { createdBy: world.a.user.id }, { source: 'software_inventory' });

    const res = await APPROVES[kind](world.a);

    expect(await res.json()).toMatchObject({ uninstallsCancelled: 1, waitingRemovals: 1 });
    const status = new Map((await getTestDb().select({ id: deviceCommands.id, status: deviceCommands.status }).from(deviceCommands)).map((row) => [row.id, row.status]));
    expect([automatic, otherTitle, ordered].map((id) => status.get(id))).toEqual(['cancelled', 'pending', 'pending']);
  });
});

describe('what an Approve says beside its answer', () => {
  it('the answer has the number of devices and the policy that decides them', async () => {
    const { world, orgId } = await seed();
    await insertList({ orgId }, 'allowlist', { software: [] });
    await insertList({ orgId }, 'blocklist', { software: [] }, { name: 'Site list', assigned: { level: 'site', targetId: world.siteA2.id } });
    for (const kind of KINDS) {
      const body = await (await APPROVES[kind](world.a)).json();
      expect(body).toMatchObject({ reach: { decidedElsewhere: 1, by: [{ name: 'Site list', deviceCount: 1 }] } });
    }
  });

  it('counts only the devices that another assignment reaches and wins, at every level', async () => {
    const { world, orgId, deviceIds } = await seed();
    await insertList({ orgId }, 'allowlist', { software: [] }, { assigned: { level: 'organization', targetId: orgId } });
    const reach = async () => (await (await APPROVES.single(world.a)).json()).reach;
    // Assigned to another organization or to nothing: no device of this one.
    await insertList({ partnerId: world.a.partner.id }, 'blocklist', { software: [] }, { name: 'For B', assigned: { level: 'organization', targetId: world.orgB.id } });
    await insertList({ orgId }, 'blocklist', { software: [] }, { name: 'Unassigned' });
    expect(await reach()).toBeUndefined();
    await insertList({ orgId }, 'blocklist', { software: [] }, { name: 'One device', assigned: { level: 'device', targetId: deviceIds[0]! } });
    expect(await reach()).toEqual({ decidedElsewhere: 1, by: [{ name: 'One device', deviceCount: 1 }] });
    await insertList({ orgId }, 'blocklist', { software: [] }, { name: 'One site', assigned: { level: 'site', targetId: world.siteA2.id } });
    expect(await reach()).toEqual({ decidedElsewhere: 2, by: [{ name: 'One device', deviceCount: 1 }, { name: 'One site', deviceCount: 1 }] });
  });

  it('a partner policy that decides every device is counted for all of them', async () => {
    const { world, orgId } = await seed();
    const partnerId = world.a.partner.id;
    await insertList({ orgId }, 'allowlist', { software: [] });
    await insertList({ partnerId }, 'blocklist', { software: [] }, { name: 'Partner list', assigned: { level: 'partner', targetId: partnerId } });
    expect((await (await APPROVES.single(world.a)).json()).reach).toMatchObject({ decidedElsewhere: 2, by: [{ deviceCount: 2 }] });
  });

  it('of many titles without a vendor, also names a match behind the first fifty', async () => {
    const { world, orgId, deviceIds } = await seed();
    await insertList({ orgId }, 'allowlist', { software: [] });
    const titles = Array.from({ length: 55 }, (_, i) => ({ name: `Tool ${String(i).padStart(2, '0')}`, vendor: null }));
    await getTestDb().insert(softwareInventory).values(titles.map((title) => ({ orgId, deviceId: deviceIds[0]!, version: '1.0', ...title })));
    await install(orgId, deviceIds[1]!, [{ name: 'Tool 54', vendor: 'Another Corp' }]);

    const body = await (await post(world.a, '/bulk', { action: 'approve', titles })).json();

    expect(body).toMatchObject({ succeeded: 55, alsoAllows: [{ title: { name: 'Tool 54', vendor: null }, vendors: ['Another Corp'] }] });
  });

  it('a rule without a vendor names the other vendors, in this organization only', async () => {
    const { world, orgId, deviceIds } = await seed();
    await insertList({ orgId }, 'allowlist', { software: [] });
    await install(orgId, deviceIds[1]!, [{ name: 'example toolbar', vendor: 'Another Corp' }]);
    const deviceB = await createDevice({ orgId: world.orgB.id, siteId: world.siteB.id });
    await install(world.orgB.id, deviceB.id, [{ name: APP.name, vendor: 'Vendor of B' }]);

    const body = await (await post(world.a, '/approve', { softwareName: APP.name })).json();

    expect(body).toMatchObject({ alsoAllows: [{ title: { name: APP.name, vendor: null }, vendors: ['Another Corp', 'Example Corp'] }] });
  });

  it.each([
    ['the blocklist', async (orgId: string, denial: object) => { await insertList({ orgId }, 'blocklist', { software: [denial] as never }); }],
    ['the allowlist', async (orgId: string, denial: object) => { await insertList({ orgId }, 'allowlist', { software: [], denied: [denial] } as never); }],
  ] as const)('a vendor that %s still denies is not among them, and the others are', async (_name, make) => {
    const { world, orgId, deviceIds } = await seed();
    await install(orgId, deviceIds[1]!, [{ name: APP.name, vendor: 'Another Corp' }]);
    // A bulk answer needs the title itself in the inventory.
    await install(orgId, deviceIds[0]!, [{ name: APP.name, vendor: null }]);
    await make(orgId, { name: APP.name.toUpperCase(), vendor: 'example corp' });
    const send = async (path: string, body: object) => (await post(world.a, path, body)).json();
    const others = { alsoAllows: [{ title: { name: APP.name, vendor: null }, vendors: ['Another Corp'] }] };
    expect(await send('/approve', { softwareName: APP.name })).toMatchObject(others);
    expect(await send('/bulk', { action: 'approve', titles: [{ name: APP.name, vendor: null }] })).toMatchObject(others);

    // None is left: the field is absent. A list that is switched off denies nothing.
    await insertList({ orgId }, 'blocklist', { software: [{ name: APP.name, vendor: 'Another Corp' }] as never });
    expect(await send('/approve', { softwareName: APP.name })).not.toHaveProperty('alsoAllows');
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.mode, 'blocklist')));
    await insertList({ orgId }, 'allowlist', { software: [] });
    expect((await send('/approve', { softwareName: APP.name })).alsoAllows[0].vendors).toContain('Another Corp');
  });

  it('a switched-off list that holds the title is named and not written', async () => {
    const { world, orgId } = await seed();
    await insertList({ orgId }, 'allowlist', { software: [] });
    const off = await insertList({ orgId }, 'blocklist', DENIED, { isActive: false });

    const body = await (await APPROVES.bulk(world.a)).json();

    expect(body).toMatchObject({ switchedOffLists: [{ name: 'Default Blocklist', answer: 'denied', titleCount: 1 }] });
    expect(await rulesOf(off)).toEqual(DENIED);
  });
});

describe('Approve and Deny at the same time', () => {
  const answers = async (blocklist: string, allowlist: string) => {
    const names = async (id: string) => (await rulesOf(id) as { software: Array<{ name: string }> }).software.map((rule) => rule.name);
    return { denied: await names(blocklist), allowed: await names(allowlist) };
  };
  async function bothLists() {
    const seeded = await seed();
    const { orgId, world, deviceIds } = seeded;
    await install(orgId, deviceIds[0]!, [SECOND]);
    const allowlist = await insertList({ orgId }, 'allowlist', { software: [] }, { assigned: { level: 'site', targetId: world.siteA1.id } });
    // Named as the Deny names it, so its own link is already in place.
    const blocklist = await insertList({ orgId }, 'blocklist', { software: [] }, { assigned: { level: 'organization', targetId: orgId } });
    return { ...seeded, allowlist, blocklist };
  }

  it.each(KINDS)('of the same title, %s: it ends on exactly one list', async (kind) => {
    const { world, allowlist, blocklist } = await bothLists();
    for (let round = 0; round < 3; round += 1) {
      const [approved, denied] = await Promise.all([
        APPROVES[kind](world.a),
        kind === 'single'
          ? post(world.a, '/deny', { softwareName: APP.name, vendor: APP.vendor })
          : post(world.a, '/bulk', { action: 'deny', titles: [APP] }),
      ]);
      expect([approved.status, denied.status]).toEqual([200, 200]);
      const { denied: onBlocklist, allowed } = await answers(blocklist, allowlist);
      expect([...onBlocklist, ...allowed]).toEqual([APP.name]);
    }
  });

  it('of the same title where the Deny makes its list: it never ends on both', async () => {
    const { world, orgId } = await seed();
    const allowlist = await insertList({ orgId }, 'allowlist', { software: [] });
    for (let round = 0; round < 4; round += 1) {
      const deny = () => post(world.a, '/deny', { softwareName: APP.name, vendor: APP.vendor });
      const [approved, denied] = await Promise.all(round % 2 === 0 ? [APPROVES.single(world.a), deny()] : [deny(), APPROVES.single(world.a)]);
      expect([approved!.status, denied!.status].sort()).toEqual([200, 201]);
      const [blocklist] = await getTestDb().select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.name, DEFAULT_NAME.blocklist));
      const { denied: onBlocklist, allowed } = await answers(blocklist!.id, allowlist);
      expect([...onBlocklist, ...allowed]).toEqual([APP.name]);
      await getTestDb().delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.featurePolicyId, blocklist!.id));
      await getTestDb().execute(sql`DELETE FROM software_policy_audit WHERE policy_id = ${blocklist!.id}::uuid`);
      await getTestDb().delete(softwarePolicies).where(eq(softwarePolicies.id, blocklist!.id));
      await getTestDb().update(softwarePolicies).set({ rules: { software: [] } }).where(eq(softwarePolicies.id, allowlist));
    }
  });

  it('of different titles: each ends on its own list', async () => {
    const { world, allowlist, blocklist } = await bothLists();
    const [approved, denied] = await Promise.all([
      APPROVES.single(world.a),
      post(world.a, '/deny', { softwareName: SECOND.name, vendor: SECOND.vendor }),
    ]);
    expect([approved.status, denied.status]).toEqual([200, 200]);
    expect(await answers(blocklist, allowlist)).toEqual({ denied: [SECOND.name], allowed: [APP.name] });
  });
});

describe('an Approve stays in its organization', () => {
  it.each(KINDS)('%s: every other list, link, assignment, command and finding is the same before and after', async (kind) => {
    const { world, orgId } = await seed();
    const { orgB, siteB, other } = world;
    const mine = await insertList({ orgId }, 'blocklist', DENIED, { ...REMOVES, assigned: { level: 'organization', targetId: orgId } });
    const lists: SoftwarePolicyRulesDefinition = { software: [APP] };
    await insertList({ orgId: orgB.id }, 'blocklist', lists, { ...REMOVES, assigned: { level: 'organization', targetId: orgB.id } });
    await insertList({ orgId: orgB.id }, 'allowlist', { software: [] });
    await insertList({ orgId: other.organization.id }, 'blocklist', lists);
    await insertList({ partnerId: world.a.partner.id }, 'blocklist', lists);
    // A managed policy of the same organization, under the same name.
    const [managed] = await getTestDb().insert(configurationPolicies).values({ orgId, name: 'Managed', status: 'active' }).returning({ id: configurationPolicies.id });
    const [link] = await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: managed!.id, featureType: 'security_agents', inlineSettings: {} }).returning({ id: configPolicyFeatureLinks.id });
    await insertList({ orgId }, 'blocklist', lists, { managedByLinkId: link!.id });
    const deviceB = await createDevice({ orgId: orgB.id, siteId: siteB.id });
    await install(orgB.id, deviceB.id, [APP]);
    await getTestDb().insert(deviceCommands).values({
      deviceId: deviceB.id, submittedOrgId: orgB.id, type: 'software_uninstall', status: 'pending', targetRole: 'agent',
      payload: { name: APP.name, policyId: mine, source: 'software_policy' },
    });
    await pass();
    const [rows, texts] = [await everythingElse(), await policyTexts()];

    expect((await APPROVES[kind](world.a)).status).toBe(200);

    expect(await everythingElse()).toEqual(rows);
    const after = await policyTexts();
    expect([...after].filter(([id, text]) => texts.get(id) !== text).map(([id]) => id)).toEqual([mine]);
  });

  it.each(KINDS)('%s: a person who is limited to a site is refused and nothing is written', async (kind) => {
    const { world, orgId } = await seed();
    await insertList({ orgId }, 'blocklist', DENIED);
    const [rows, texts] = [await everythingElse(), await policyTexts()];

    const res = await APPROVES[kind](world.siteLimited);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(await everythingElse()).toEqual(rows);
    expect(await policyTexts()).toEqual(texts);
  });
});
