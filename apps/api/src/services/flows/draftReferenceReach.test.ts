/**
 * Device and device-group references in a flow draft, checked for a caller
 * limited to some sites (or to an exact device list) of the owner
 * organization.
 *
 * The real validator, draft validation, draft save and ownership lookups
 * (ownedReferences.ts) run; only the database is faked. A read FROM `devices`
 * or `device_groups` returns the fixture rows of the owner organization (the
 * lookups' `org_id` predicate, which every case here asks for ORG), a read
 * FROM `scripts` returns the one script, and every other read takes the next
 * queued result. For a restricted caller, a device or group outside their
 * reach is not available, and is reported like any other unavailable
 * reference.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../middleware/auth';

type Row = { id: string; orgId: string; siteId: string | null };
const dbh = vi.hoisted(() => ({
  results: [] as unknown[][],
  writes: [] as string[],
  devices: [] as Array<{ id: string; orgId: string; siteId: string | null }>,
  groups: [] as Array<{ id: string; orgId: string; siteId: string | null }>,
  scriptIds: [] as string[],
  ownerOrg: '',
}));
vi.mock('../../db', async () => {
  const { getTableName, Table } = await import('drizzle-orm');
  const rowsFor = (table: unknown): unknown[] | undefined => {
    if (!(table instanceof Table)) return undefined;
    const name = getTableName(table);
    const inOrg = (rows: Row[]) => rows.filter((r) => r.orgId === dbh.ownerOrg).map((r) => ({ id: r.id, siteId: r.siteId }));
    if (name === 'devices') return inOrg(dbh.devices);
    if (name === 'device_groups') return inOrg(dbh.groups);
    if (name === 'scripts') return dbh.scriptIds.map((id) => ({ id }));
    return undefined;
  };
  const chain = (): unknown => {
    let table: unknown;
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const value = rowsFor(table) ?? dbh.results.shift() ?? [];
          return (res: (v: unknown) => void) => Promise.resolve(value).then(res);
        }
        return (...args: unknown[]) => {
          if (prop === 'from') table = args[0];
          return proxy;
        };
      },
    });
    return proxy;
  };
  const write = (kind: string) => () => {
    dbh.writes.push(kind);
    return chain();
  };
  return {
    db: { select: chain, insert: write('insert'), update: write('update'), delete: write('delete'), execute: write('execute') },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    withDbTransaction: (fn: () => unknown) => fn(),
  };
});
vi.mock('../toolSources/resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../toolSources/resolver')>();
  return { ...actual, resolveTenantToolsForOwner: vi.fn(async () => []) };
});
vi.mock('./repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./repository')>();
  return { ...actual, ownerForFlowRow: vi.fn() };
});
vi.mock('./conversion/ledger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./conversion/ledger')>();
  return { ...actual, shadowPlaceholderAllowance: vi.fn(async () => new Set()), resetShadowIfChanged: vi.fn(async () => false) };
});
vi.mock('../auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: () => ({}) }));
// The fleet-filter group gate (#12418) judges a group a legacy condition names
// in its own budgeted transaction, which the fake database has no use for. Its
// reads return the owner organization's fixture groups as static groups, so
// every group in the organization passes the gate and these cases see only
// the caller's reach. The reach lookups above stay the real ones.
vi.mock('./ownedReferences', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ownedReferences')>();
  const { GroupCheckBudget } = await import('./fleetFilterGroupGate');
  return {
    ...actual,
    withOwnedDeviceGroupReads: vi.fn(async (orgId: string, budgetMs: number, check: (reads: unknown) => Promise<unknown>) =>
      check({
        budget: new GroupCheckBudget(budgetMs),
        load: async (ids: string[]) => dbh.groups
          .filter((g) => g.orgId === orgId && ids.includes(g.id))
          .map((g) => ({ id: g.id, orgId: g.orgId, type: 'static', siteId: g.siteId, filterFieldsUsed: null, filterConditions: null, hasRuleMembers: false })),
      })),
  };
});

import { ownerForFlowRow } from './repository';
import { validateFlowDraft } from './draftValidation';
import { saveDraftFlow } from './service';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const FLOW = '33333333-3333-4333-8333-333333333333';
const SCRIPT = '44444444-4444-4444-8444-444444444444';
const SITE_MINE = '55555555-5555-4555-8555-555555555555';
const SITE_OTHER = '66666666-6666-4666-8666-666666666666';
const SITE_FOREIGN = '77777777-7777-4777-8777-777777777777';

const DEVICE = {
  inSite: 'aaaaaaaa-0000-4000-8000-000000000001',
  otherSite: 'aaaaaaaa-0000-4000-8000-000000000002',
  foreign: 'aaaaaaaa-0000-4000-8000-000000000003',
};
const GROUP = {
  inSite: 'bbbbbbbb-0000-4000-8000-000000000001',
  otherSite: 'bbbbbbbb-0000-4000-8000-000000000002',
  foreign: 'bbbbbbbb-0000-4000-8000-000000000003',
  orgWide: 'bbbbbbbb-0000-4000-8000-000000000004',
};

const base = { scope: 'organization', orgId: ORG, partnerId: PARTNER, accessibleOrgIds: [ORG], canAccessOrg: (id: string) => id === ORG, user: { id: 'u1', email: 'u@example.com' } };
const siteLimited = { ...base, allowedSiteIds: [SITE_MINE], canAccessSite: (s: string | null | undefined) => s === SITE_MINE } as unknown as AuthContext;
const unrestricted = { ...base, canAccessSite: () => true } as unknown as AuthContext;
// A device-less AI agent run (aiAgents/agentAuthContext.ts): an exact device list and no site list.
const agentRun = { ...base, allowedDeviceIds: [DEVICE.inSite] } as unknown as AuthContext;

const doc = (steps: unknown[]) => ({ version: 1, name: 'Checked', trigger: { type: 'manual' }, inputs: [], steps });
type Which = keyof typeof DEVICE;
const steps: Record<string, (w: Which) => unknown[]> = {
  'a script step naming a device': (w) => [{ id: 'run', tool: 'run_script', input: { scriptId: SCRIPT, deviceIds: [DEVICE[w]] } }],
  'a script step naming a group': (w) => [{ id: 'run', tool: 'run_script', input: { scriptId: SCRIPT, groupId: GROUP[w] } }],
  'a fleet step naming a device': (w) => [{ id: 'pick', tool: 'resolve_targets', input: { deviceIds: [DEVICE[w]] } }],
  'a fleet step naming a group': (w) => [{ id: 'pick', tool: 'resolve_targets', input: { target: { type: 'groups', groupIds: [GROUP[w]] } } }],
  'a fleet step naming a group by a legacy condition': (w) => [{ id: 'pick', tool: 'resolve_targets', input: { conditions: [{ type: 'group', operator: 'is', value: GROUP[w] }] } }],
  'an alert step naming a device': (w) => [{ id: 'alert', tool: 'create_alert', input: { deviceId: DEVICE[w], severity: 'low', message: 'checked' } }],
  'a fleet script step naming a device': (w) => [{ id: 'fleet', tool: 'run_script_on_targets', input: { scriptId: SCRIPT, deviceIds: [DEVICE[w]] } }],
  'a fleet script step naming a group': (w) => [{ id: 'fleet', tool: 'run_script_on_targets', input: { scriptId: SCRIPT, target: { type: 'groups', groupIds: [GROUP[w]] } } }],
};

/** POST /flows/validate without a flowId: the owner is resolved for the caller (one organizations read). */
async function validateNew(auth: AuthContext, document: unknown) {
  dbh.results.push([{ partnerId: PARTNER }]);
  const r = await validateFlowDraft(auth, { document });
  if (!r.ok) throw new Error(`unexpected ${r.error}`);
  return r.validation;
}

/** POST /flows/validate with a flowId: the owner comes from the row. */
async function validateExisting(auth: AuthContext, document: unknown) {
  dbh.results.push([{ id: FLOW, orgId: ORG, partnerId: null, status: 'draft', definitionVersion: 1 }]);
  const r = await validateFlowDraft(auth, { document, flowId: FLOW });
  if (!r.ok) throw new Error(`unexpected ${r.error}`);
  return r.validation;
}

/** POST /flows (and draft_flow): a refused save returns its validation and writes nothing. */
async function saveNew(auth: AuthContext, document: unknown) {
  dbh.results.push([{ partnerId: PARTNER }]);
  return saveDraftFlow(auth, { document });
}

/** PUT /flows/:id: the same for an existing draft. */
async function saveExisting(auth: AuthContext, document: unknown) {
  dbh.results.push([{ id: FLOW, orgId: ORG, partnerId: null, status: 'draft', definitionVersion: 1 }]);
  return saveDraftFlow(auth, { document, flowId: FLOW });
}

beforeEach(() => {
  dbh.results.length = 0;
  dbh.writes.length = 0;
  dbh.ownerOrg = ORG;
  dbh.scriptIds = [SCRIPT];
  dbh.devices = [
    { id: DEVICE.inSite, orgId: ORG, siteId: SITE_MINE },
    { id: DEVICE.otherSite, orgId: ORG, siteId: SITE_OTHER },
    { id: DEVICE.foreign, orgId: OTHER_ORG, siteId: SITE_FOREIGN },
  ];
  dbh.groups = [
    { id: GROUP.inSite, orgId: ORG, siteId: SITE_MINE },
    { id: GROUP.otherSite, orgId: ORG, siteId: SITE_OTHER },
    { id: GROUP.foreign, orgId: OTHER_ORG, siteId: SITE_FOREIGN },
    { id: GROUP.orgWide, orgId: ORG, siteId: null },
  ];
  vi.mocked(ownerForFlowRow).mockReset().mockResolvedValue({ orgId: ORG, partnerId: PARTNER });
});

describe.each(Object.entries(steps))('%s', (_name, stepsFor) => {
  it.each([
    ['validate (new flow)', validateNew],
    ['validate (existing flow)', validateExisting],
  ])('%s: a site-limited caller can name only references at their sites', async (_label, run) => {
    const mine = await run(siteLimited, doc(stepsFor('inSite')));
    const otherSite = await run(siteLimited, doc(stepsFor('otherSite')));
    const foreign = await run(siteLimited, doc(stepsFor('foreign')));

    expect(mine.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(foreign.valid).toBe(false);
    expect(otherSite).toEqual(foreign);
    expect(dbh.writes).toEqual([]);
  });

  it.each([
    ['save (new flow)', saveNew],
    ['save (existing flow)', saveExisting],
  ])('%s: a site-limited caller cannot save a reference at another site', async (_label, run) => {
    const otherSite = await run(siteLimited, doc(stepsFor('otherSite')));
    const foreign = await run(siteLimited, doc(stepsFor('foreign')));

    expect(foreign.saved).toBe(false);
    expect(otherSite).toEqual(foreign);
    expect(dbh.writes).toEqual([]);
  });

  it('a caller without a site limit can still name any site of the organization', async () => {
    const otherSite = await validateNew(unrestricted, doc(stepsFor('otherSite')));
    expect(otherSite.issues.filter((i) => i.severity === 'error')).toEqual([]);
  });
});

describe('a group with no site', () => {
  it('is not available to a site-limited caller and is available to a caller without a site limit', async () => {
    const step = [{ id: 'pick', tool: 'resolve_targets', input: { target: { type: 'groups', groupIds: [GROUP.orgWide] } } }];
    const foreignStep = [{ id: 'pick', tool: 'resolve_targets', input: { target: { type: 'groups', groupIds: [GROUP.foreign] } } }];
    expect(await validateNew(siteLimited, doc(step))).toEqual(await validateNew(siteLimited, doc(foreignStep)));
    expect((await validateNew(unrestricted, doc(step))).issues.filter((i) => i.severity === 'error')).toEqual([]);
  });
});

describe('a successful save', () => {
  const savedRow = (document: unknown) => ({
    id: FLOW, orgId: ORG, partnerId: null, slug: 'checked', name: 'Checked', description: null,
    definition: document, definitionVersion: 1, effectiveTier: 3, status: 'draft', pausedReason: null,
    enabledPublicationSeq: null, enabledByUserId: null, enabledAt: null, createdByUserId: 'u1', aiSessionId: null,
    managedByAgentId: null, webhookSecretEncrypted: null, webhookSecretFingerprint: null, webhookSecretRotatedAt: null,
    createdAt: new Date('2026-11-23T00:00:00Z'), updatedAt: new Date('2026-11-23T00:00:00Z'),
  });

  it.each(Object.entries(steps))('a site-limited caller saves %s at their own site', async (_name, stepsFor) => {
    const document = doc(stepsFor('inSite'));
    // organizations (owner), the slug lock, the slug lookup, the insert.
    dbh.results.push([{ partnerId: PARTNER }], [], [], [savedRow(document)]);
    const r = await saveDraftFlow(siteLimited, { document });
    expect(r.saved).toBe(true);
    expect(r.validation?.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(dbh.writes).toEqual(['execute', 'insert']);
  });

  it.each(Object.entries(steps))('a site-limited caller saves an existing draft with %s at their own site', async (_name, stepsFor) => {
    const document = doc(stepsFor('inSite'));
    // the flow row, the update, the conversion lookup (none).
    dbh.results.push([savedRow(doc([]))], [savedRow(document)], []);
    const r = await saveDraftFlow(siteLimited, { document, flowId: FLOW });
    expect(r.saved).toBe(true);
    expect(r.validation?.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(dbh.writes).toEqual(['update']);
  });

  it.each(Object.entries(steps))('a caller without a site limit saves a new draft with %s at another site of the organization', async (_name, stepsFor) => {
    const document = doc(stepsFor('otherSite'));
    // organizations (owner), the slug lock, the slug lookup, the insert.
    dbh.results.push([{ partnerId: PARTNER }], [], [], [savedRow(document)]);
    const r = await saveDraftFlow(unrestricted, { document });
    expect(r.saved).toBe(true);
    expect(r.validation?.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(dbh.writes).toEqual(['execute', 'insert']);
  });

  it.each(Object.entries(steps))('a caller without a site limit saves an existing draft with %s at another site of the organization', async (_name, stepsFor) => {
    const document = doc(stepsFor('otherSite'));
    // the flow row, the update, the conversion lookup (none).
    dbh.results.push([savedRow(doc([]))], [savedRow(document)], []);
    const r = await saveDraftFlow(unrestricted, { document, flowId: FLOW });
    expect(r.saved).toBe(true);
    expect(r.validation?.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(dbh.writes).toEqual(['update']);
  });
});

describe('an AI agent run limited to an exact device list', () => {
  it('can name its own device only; another device of the organization is not available', async () => {
    const step = (id: string) => [{ id: 'run', tool: 'run_script', input: { scriptId: SCRIPT, deviceIds: [id] } }];
    const own = await validateNew(agentRun, doc(step(DEVICE.inSite)));
    const sibling = await validateNew(agentRun, doc(step(DEVICE.otherSite)));
    const foreign = await validateNew(agentRun, doc(step(DEVICE.foreign)));
    expect(own.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(foreign.valid).toBe(false);
    expect(sibling).toEqual(foreign);
  });

  it('can name no device group', async () => {
    const step = (id: string) => [{ id: 'pick', tool: 'resolve_targets', input: { target: { type: 'groups', groupIds: [id] } } }];
    const own = await validateNew(agentRun, doc(step(GROUP.inSite)));
    const foreign = await validateNew(agentRun, doc(step(GROUP.foreign)));
    expect(foreign.valid).toBe(false);
    expect(own).toEqual(foreign);
  });
});
