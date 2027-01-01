/**
 * A policy that holds both kinds of answer (approved beside a blocklist's
 * software, denied beside an allowlist's) comes back whole from each of the
 * three writers: PATCH /software-policies/:id, manage_software_policy and
 * manage_software_policies. On real Postgres as `breeze_app` under forced RLS;
 * the route goes through the production auth middleware (bearer tokens).
 */
import './setup';

import { asc, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// Every running server knows `approved` and `denied`; softwareSideBySide has the other answers.
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: vi.fn(async () => ({ ok: true })),
}));

// The compliance check the save queues is a BullMQ job; not under test.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import { softwarePolicies, type SoftwarePolicyRulesDefinition } from '../../db/schema';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { registerComplianceTools } from '../../services/aiToolsCompliance';
import { registerPolicyPrereqTools } from '../../services/aiToolsPolicyPrereqs';
import { serverFeatureReady } from '../../services/serverFeatures';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import type { TestEnvironment } from './db-utils';
import { inToolContext, insertListPolicy, seedListAnswersWorld, toolAuth } from './softwareListAnswers.fixtures';
import { getTestDb } from './setup';

type Person = TestEnvironment & { siteIds?: string[] };
type Lists = Record<string, unknown>;
type Outcome = { ok: boolean; body: Record<string, unknown> };
type ToolRegistry = Parameters<typeof registerComplianceTools>[0];

const SINCE = '2026-01-01T00:00:00.000Z';

const BLOCKLIST: SoftwarePolicyRulesDefinition = {
  software: [{ name: 'Example Toolbar', vendor: 'Example Corp', autoRemove: true, since: SINCE }],
  approved: [{ name: 'Example Notes', vendor: 'Example Corp', reason: 'asked for' }, { name: 'Example Reader' }],
};
const ALLOWLIST: SoftwarePolicyRulesDefinition = {
  software: [{ name: 'Example Notes' }],
  denied: [{ name: 'Example Toolbar', autoRemove: true, since: SINCE }, { name: 'Example Game', maxVersion: '4.0', since: SINCE }],
  allowUnknown: true,
};

function app(): Hono {
  const instance = new Hono();
  instance.route('/software-policies', softwarePoliciesRoutes);
  return instance;
}

async function runTool(person: Person, name: string, input: Record<string, unknown>): Promise<Outcome> {
  const registry: ToolRegistry = new Map();
  registerComplianceTools(registry);
  registerPolicyPrereqTools(registry);
  const text = await inToolContext(person, () => registry.get(name)!.handler({ action: 'update', ...input }, toolAuth(person)));
  const body = JSON.parse(text as string) as Record<string, unknown>;
  return { ok: body.success === true, body };
}

/** Each writer saves the lists it is given, or only a new name when it is given none. */
const WRITERS: Array<[string, (person: Person, policyId: string, lists: Lists | null) => Promise<Outcome>]> = [
  ['PATCH /software-policies/:id', async (person, policyId, lists) => {
    const res = await app().request(`/software-policies/${policyId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${person.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(lists ? { rules: lists } : { name: 'Renamed' }),
    });
    return { ok: res.status === 200, body: await res.json() as Record<string, unknown> };
  }],
  ['manage_software_policy', (person, policyId, lists) =>
    runTool(person, 'manage_software_policy', { policyId, ...(lists ?? { name: 'Renamed' }) })],
  ['manage_software_policies', (person, policyId, lists) =>
    runTool(person, 'manage_software_policies', { policyId, ...(lists ? { rules: lists } : { name: 'Renamed' }) })],
];

/** Every policy as its row's own text, so a comparison sees each byte. */
async function rowTexts(): Promise<Map<string, string>> {
  const rows = await getTestDb()
    .select({ id: softwarePolicies.id, text: sql<string>`to_jsonb(${softwarePolicies})::text` })
    .from(softwarePolicies)
    .orderBy(asc(softwarePolicies.id));
  return new Map(rows.map((row) => [row.id, row.text]));
}

async function storedRules(policyId: string): Promise<unknown> {
  return JSON.parse((await rowTexts()).get(policyId)!).rules;
}

describe.each(WRITERS)('%s and a policy with both kinds of entry', (_name, save) => {
  it('a save without the arrays keeps them', async () => {
    const { a } = await seedListAnswersWorld();
    const blocklist = await insertListPolicy({ orgId: a.organization.id }, { mode: 'blocklist', rules: BLOCKLIST });
    const allowlist = await insertListPolicy({ orgId: a.organization.id }, { mode: 'allowlist', rules: ALLOWLIST });

    for (const lists of [null, { software: [{ name: 'Example Editor' }], allowUnknown: true }]) {
      for (const policyId of [blocklist, allowlist]) {
        const outcome = await save(a, policyId, lists);
        expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
      }
      if (!lists) {
        expect(await storedRules(blocklist)).toEqual(BLOCKLIST);
        expect(await storedRules(allowlist)).toEqual(ALLOWLIST);
      }
    }

    expect(await storedRules(blocklist)).toEqual({
      software: [{ name: 'Example Editor', since: expect.any(String) }],
      approved: BLOCKLIST.approved,
      allowUnknown: true,
    });
    expect(await storedRules(allowlist)).toEqual({
      software: [{ name: 'Example Editor' }],
      denied: ALLOWLIST.denied,
      allowUnknown: true,
    });
  });

  it('one answer is taken out and the others stay as they were', async () => {
    const { a } = await seedListAnswersWorld();
    const policyId = await insertListPolicy({ orgId: a.organization.id }, { mode: 'allowlist', rules: ALLOWLIST });

    const outcome = await save(a, policyId, { denied: [ALLOWLIST.denied![0]] });

    expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
    expect(await storedRules(policyId)).toEqual({ ...ALLOWLIST, denied: [ALLOWLIST.denied![0]] });
  });

  it('a new answer is stored, and refused while an older server runs: the policy stays as it was', async () => {
    const { a } = await seedListAnswersWorld();
    const policyId = await insertListPolicy({ orgId: a.organization.id }, { mode: 'blocklist', rules: BLOCKLIST });
    const before = await rowTexts();
    const add = () => save(a, policyId, { approved: [...BLOCKLIST.approved!, { name: 'Example Editor' }] });
    const old = { ok: false as const, reason: 'old_process' as const };

    // At the first check, before the lock, and at the second, right before the write.
    for (const answers of [[old], [{ ok: true as const }, old]]) {
      for (const answer of answers) vi.mocked(serverFeatureReady).mockResolvedValueOnce(answer);
      const outcome = await add();
      expect(outcome.ok).toBe(false);
      expect(outcome.body).toMatchObject({ code: 'SOFTWARE_LIST_ANSWERS_NOT_READY' });
      expect(await rowTexts()).toEqual(before);
    }

    expect((await add()).ok).toBe(true);
    expect(await storedRules(policyId)).toEqual({ ...BLOCKLIST, allowUnknown: false, approved: [...BLOCKLIST.approved!, { name: 'Example Editor' }] });
  });
});

describe('a save stays with its own policy', () => {
  it('the three saves in one organization leave every other row byte for byte', async () => {
    const { a, orgB, other } = await seedListAnswersWorld();
    const mine = await insertListPolicy({ orgId: a.organization.id }, { mode: 'blocklist', rules: BLOCKLIST });
    const others = [
      await insertListPolicy({ orgId: a.organization.id }, { mode: 'allowlist', rules: ALLOWLIST }),
      await insertListPolicy({ orgId: orgB.id }, { mode: 'blocklist', rules: BLOCKLIST }),
      await insertListPolicy({ partnerId: a.partner.id }, { mode: 'blocklist', rules: BLOCKLIST }),
      await insertListPolicy({ orgId: other.organization.id }, { mode: 'blocklist', rules: BLOCKLIST }),
      await insertListPolicy({ partnerId: other.partner.id }, { mode: 'allowlist', rules: ALLOWLIST }),
    ];
    const before = await rowTexts();

    for (const [name, save] of WRITERS) {
      const outcome = await save(a, mine, { software: [{ name: `Title of ${name}` }] });
      expect(outcome.ok, JSON.stringify(outcome.body)).toBe(true);
    }

    const after = await rowTexts();
    expect(after.get(mine)).not.toBe(before.get(mine));
    for (const id of others) expect(after.get(id)).toBe(before.get(id));
  });

  it.each(WRITERS)('%s refuses a policy of another organization or of the partner and leaves it as it was', async (_name, save) => {
    const { a, orgB, other } = await seedListAnswersWorld();
    const targets = [
      await insertListPolicy({ orgId: orgB.id }, { mode: 'blocklist', rules: BLOCKLIST }),
      await insertListPolicy({ partnerId: a.partner.id }, { mode: 'blocklist', rules: BLOCKLIST }),
      await insertListPolicy({ orgId: other.organization.id }, { mode: 'blocklist', rules: BLOCKLIST }),
    ];
    const before = await rowTexts();

    for (const policyId of targets) {
      expect((await save(a, policyId, { approved: [] })).ok).toBe(false);
    }

    expect(await rowTexts()).toEqual(before);
  });

  it.each(WRITERS)('%s refuses a person who is limited to a site', async (_name, save) => {
    const { a, siteLimited } = await seedListAnswersWorld();
    const policyId = await insertListPolicy({ orgId: a.organization.id }, { mode: 'blocklist', rules: BLOCKLIST });
    const before = await rowTexts();

    const outcome = await save(siteLimited, policyId, { approved: [] });

    expect(outcome.ok).toBe(false);
    expect(outcome.body.error).toBe(SITE_CEILING_WRITE_DENIED_MESSAGE);
    expect(await rowTexts()).toEqual(before);
  });
});
