/**
 * Which reader each configuration-policy service read uses (#12462 W03a, D13).
 *
 * The two readers are replaced with sentinels, and every `.where()` argument
 * the service passes is rendered through PgDialect, so a test fails when a
 * read switches reader. What each reader admits is pinned in
 * configPolicyReadScope.test.ts and, on Postgres, in
 * __tests__/integration/configPolicyReadScope.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const { whereArgs, queue } = vi.hoisted(() => ({
  whereArgs: [] as unknown[],
  queue: [] as unknown[][],
}));

vi.mock('../db', () => {
  const makeChain = () => {
    const chain: any = {};
    for (const m of ['from', 'leftJoin', 'innerJoin', 'orderBy', 'limit', 'offset', 'groupBy']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.where = vi.fn((arg: unknown) => {
      whereArgs.push(arg);
      return chain;
    });
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(queue.shift() ?? []).then(resolve, reject);
    return chain;
  };
  return {
    db: { select: vi.fn(() => makeChain()) },
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    getCurrentDbAccessContext: vi.fn(() => undefined),
  };
});

vi.mock('./configPolicyReadScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./configPolicyReadScope')>();
  const { sql: s } = await import('drizzle-orm');
  return {
    ...actual,
    policyReadCondition: vi.fn(() => s`READ_SENTINEL`),
    policyAccessCondition: vi.fn(() => s`WRITE_SENTINEL`),
  };
});

import type { AuthContext } from '../middleware/auth';
import {
  getConfigPolicy,
  listConfigPolicies,
  listEligibleParentPolicies,
  listFeatureLinks,
  previewEffectiveConfig,
  PolicyNotReadableError,
} from './configurationPolicy';
import { projectFeatureLinksForReader } from './configPolicyLinkProjection';
import { readablePolicyIds } from './configPolicyReach';
import { db } from '../db';

const dialect = new PgDialect();
const rendered = () =>
  whereArgs.map((arg) => (arg ? dialect.sqlToQuery(arg as SQL).sql : ''));

const auth = {
  scope: 'organization',
  orgId: 'org-a',
  partnerId: 'partner-1',
  accessibleOrgIds: ['org-a'],
  orgCondition: () => sql`true`,
  canAccessOrg: () => true,
  user: { id: 'u-1' },
} as unknown as AuthContext;

const POLICY = { id: 'p-1', orgId: null, partnerId: 'partner-1', parentPolicyId: null, name: 'Baseline', orgName: null };

beforeEach(() => {
  whereArgs.length = 0;
  queue.length = 0;
});

describe('getConfigPolicy', () => {
  it('defaults to the write-side reader', async () => {
    queue.push([POLICY], [], []);
    await getConfigPolicy('p-1', auth);
    expect(rendered()[0]).toContain('WRITE_SENTINEL');
    expect(rendered()[0]).not.toContain('READ_SENTINEL');
  });

  it("reads with the read predicate when access is 'read'", async () => {
    queue.push([POLICY], [], []);
    await getConfigPolicy('p-1', auth, { access: 'read' });
    expect(rendered()[0]).toContain('READ_SENTINEL');
    expect(rendered()[0]).not.toContain('WRITE_SENTINEL');
  });

  it('the childPolicies embed lists only children the caller may read', async () => {
    queue.push([POLICY], [], []);
    await getConfigPolicy('p-1', auth);
    // policy, feature links, children: the last read is the children embed.
    const children = rendered().at(-1)!;
    expect(children).toContain('"parent_policy_id"');
    expect(children).toContain('READ_SENTINEL');
  });

  it("a write read's children embed uses the read predicate too (it names policies)", async () => {
    queue.push([POLICY], [], []);
    await getConfigPolicy('p-1', auth, { access: 'write' });
    expect(rendered().at(-1)).toContain('READ_SENTINEL');
  });
});

describe('list reads', () => {
  it('listConfigPolicies uses the read predicate', async () => {
    queue.push([{ count: 0 }], []);
    await listConfigPolicies(auth, {}, { page: 1, limit: 25 });
    expect(rendered()[0]).toContain('READ_SENTINEL');
    expect(rendered().join(' ')).not.toContain('WRITE_SENTINEL');
  });

  it("appliesToOrgId filters to policies that apply to the org, scoped to the org's own partner", async () => {
    queue.push([{ partnerId: 'partner-1' }], [{ count: 0 }], []);
    await listConfigPolicies(auth, { appliesToOrgId: 'org-a' }, { page: 1, limit: 25 });
    const listWhere = rendered().find((w) => w.includes('READ_SENTINEL'))!;
    expect(listWhere).toContain('"rs_a"."config_policy_id"');
    expect(listWhere).toContain('"lf_a"');
  });

  it('appliesToOrgId fails closed to the org\'s own policies when the org row is not visible', async () => {
    queue.push([], [{ count: 0 }], []);
    await listConfigPolicies(auth, { appliesToOrgId: 'org-hidden' }, { page: 1, limit: 25 });
    const listWhere = rendered().find((w) => w.includes('READ_SENTINEL'))!;
    // Every policy the org owns (#12567), and nothing MSP-managed: no applies test is needed.
    expect(listWhere).toContain('"configuration_policies"."org_id" = ');
    expect(listWhere).not.toContain('"rs_a"');
    expect(listWhere).not.toContain('"configuration_policies"."org_id" is null');
    expect(listWhere).not.toContain('"rs_child"."org_id" IS NULL');
  });

  it('notApplied filters to policies with no rows and no children', async () => {
    queue.push([{ count: 0 }], []);
    await listConfigPolicies(auth, { notApplied: true }, { page: 1, limit: 25 });
    expect(rendered()[0]).toContain('NOT EXISTS (SELECT 1 FROM "configuration_policies" "lf_child"');
  });

  it('the read predicate stays the first condition beside the feature filter, for the rows and for the total', async () => {
    queue.push([{ count: 0 }], []);
    await listConfigPolicies(auth, { featureType: 'patch', sort: 'owner' }, { page: 1, limit: 25 });
    const [total, rows] = rendered();
    expect(total).toMatch(/^\(?READ_SENTINEL and EXISTS \(SELECT 1 FROM "config_policy_feature_links"/);
    expect(rows).toBe(total);
  });

  it('orgId keeps its existing meaning (own policies plus the partner-owned ones of its partner)', async () => {
    queue.push([{ partnerId: 'partner-1' }], [{ count: 0 }], []);
    await listConfigPolicies(auth, { orgId: 'org-a' }, { page: 1, limit: 25 });
    const listWhere = rendered().find((w) => w.includes('READ_SENTINEL'))!;
    expect(listWhere).not.toContain('"rs_a"');
    expect(listWhere).toContain('"configuration_policies"."org_id" IS NULL AND "configuration_policies"."partner_id" =');
  });

  it('eligible parents use the read predicate (organization owner)', async () => {
    queue.push([{ partnerId: 'partner-1' }], []);
    await listEligibleParentPolicies(auth, { ownerScope: 'organization', orgId: 'org-a' });
    expect(rendered().at(-1)).toContain('READ_SENTINEL');
  });

  it('eligible parents use the read predicate (partner owner)', async () => {
    const partnerAuth = { ...auth, scope: 'partner' } as unknown as AuthContext;
    queue.push([]);
    await listEligibleParentPolicies(partnerAuth, { ownerScope: 'partner' });
    expect(rendered().at(-1)).toContain('READ_SENTINEL');
  });

  it('readablePolicyIds (the reach batch filter) uses the read predicate', async () => {
    queue.push([{ id: 'p-1' }]);
    expect(await readablePolicyIds(auth, ['p-1'])).toEqual(['p-1']);
    expect(rendered()[0]).toContain('READ_SENTINEL');
  });

  it('readablePolicyIds issues no statement for an empty list', async () => {
    vi.mocked(db.select).mockClear();
    expect(await readablePolicyIds(auth, [])).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('getConfigPolicy parent embed', () => {
  const CHILD = { id: 'child-1', orgId: 'org-a', partnerId: null, parentPolicyId: 'parent-1', name: 'Child', orgName: 'Org A' };
  const parentRow = (orgId: string | null) => ({ id: 'parent-1', name: 'MSP baseline', status: 'active', orgId });
  const AUTOMATION_LINK = { id: 'link-1', configPolicyId: 'parent-1', featureType: 'automation', featurePolicyId: null, inlineSettings: null };
  const AUTOMATION_ROWS = [{
    name: 'Nightly', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC', eventType: null,
    onFailure: 'stop', sortOrder: 0,
    actions: [
      { type: 'execute_command', command: 'net user svc value /add', shell: 'cmd' },
      { type: 'run_script', scriptId: 'script-1', parameters: { apiKey: 'value' }, runAs: 'system' },
      { type: 'send_notification', notificationChannelId: 'channel-1', title: 'Done' },
    ],
  }];
  const queueChildWithParent = (parentOrgId: string | null) => {
    // policy, own links, parent row, parent links, parent automation rows, children
    queue.push([CHILD], [], [parentRow(parentOrgId)], [AUTOMATION_LINK], AUTOMATION_ROWS, []);
  };
  const parentActions = (policy: Awaited<ReturnType<typeof getConfigPolicy>>) =>
    ((policy?.parentPolicy?.featureLinks[0]?.inlineSettings as { items: Array<{ actions: Array<Record<string, unknown>> }> }).items[0]!.actions);

  it("withholds a partner-wide parent's command text, script parameters and delivery ids from organization scope", async () => {
    queueChildWithParent(null);
    const actions = parentActions(await getConfigPolicy('child-1', auth, { access: 'read' }));
    expect(actions[0]).not.toHaveProperty('command');
    expect(actions[0]).toMatchObject({ type: 'execute_command', shell: 'cmd' });
    expect(actions[1]).not.toHaveProperty('parameters');
    expect(actions[1]).toMatchObject({ type: 'run_script', scriptId: 'script-1' });
    expect(actions[2]).not.toHaveProperty('notificationChannelId');
    expect(actions[2]).toMatchObject({ type: 'send_notification', title: 'Done' });
  });

  it('a partner-scope reader still gets the partner-wide parent in full', async () => {
    queueChildWithParent(null);
    const partnerAuth = { ...auth, scope: 'partner' } as unknown as AuthContext;
    const actions = parentActions(await getConfigPolicy('child-1', partnerAuth, { access: 'read' }));
    expect(actions[0]).toMatchObject({ command: 'net user svc value /add' });
    expect(actions[1]).toMatchObject({ parameters: { apiKey: 'value' } });
  });

  it("an org-owned parent is the caller's own policy and stays in full", async () => {
    queueChildWithParent('org-a');
    const actions = parentActions(await getConfigPolicy('child-1', auth, { access: 'read' }));
    expect(actions[0]).toMatchObject({ command: 'net user svc value /add' });
  });

  it("a partner-wide policy read directly by organization scope gets its own links display-safe too", async () => {
    // policy (partner-wide, no parent), own links, own automation rows, children
    queue.push([{ ...POLICY, id: 'parent-1' }], [AUTOMATION_LINK], AUTOMATION_ROWS, []);
    const policy = await getConfigPolicy('parent-1', auth, { access: 'read' });
    const actions = (policy?.featureLinks[0]?.inlineSettings as { items: Array<{ actions: Array<Record<string, unknown>> }> }).items[0]!.actions;
    expect(actions[0]).not.toHaveProperty('command');
    expect(actions[1]).not.toHaveProperty('parameters');
  });

  it('projectFeatureLinksForReader (the GET /:id/features and assistant read path) applies the same projection', async () => {
    queue.push([AUTOMATION_LINK], AUTOMATION_ROWS);
    const links = projectFeatureLinksForReader(await listFeatureLinks('parent-1'), null, auth);
    const actions = (links[0]?.inlineSettings as { items: Array<{ actions: Array<Record<string, unknown>> }> }).items[0]!.actions;
    expect(actions[0]).not.toHaveProperty('command');

    queue.push([AUTOMATION_LINK], AUTOMATION_ROWS);
    const own = projectFeatureLinksForReader(await listFeatureLinks('child-1'), 'org-a', auth);
    expect((own[0]?.inlineSettings as { items: Array<{ actions: Array<Record<string, unknown>> }> }).items[0]!.actions[0])
      .toMatchObject({ command: 'net user svc value /add' });
  });
});

describe('previewEffectiveConfig', () => {
  it('refuses to preview an added policy the caller may not read, before any read of the device', async () => {
    queue.push([]); // readablePolicyIds: nothing readable
    await expect(previewEffectiveConfig('dev-1', {
      add: [{ configPolicyId: 'hidden', level: 'device', targetId: 'dev-1' }],
    }, auth)).rejects.toBeInstanceOf(PolicyNotReadableError);
    expect(rendered()).toHaveLength(1);
    expect(rendered()[0]).toContain('READ_SENTINEL');
  });
});
