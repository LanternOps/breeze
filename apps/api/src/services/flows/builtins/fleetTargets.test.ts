import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setReviewedGroupsExecuteForTest } from '../../executionGroupMembers';
import { PgDialect } from 'drizzle-orm/pg-core';

// These tests predate reviewed groups running (#13824); they pin the switch off so their db mocks stay exact.
beforeEach(() => __setReviewedGroupsExecuteForTest(false));
afterEach(() => __setReviewedGroupsExecuteForTest(null));

/**
 * #12418 W02 — the run-org resolve of a `fleetFilter` selector. The query
 * itself is proven on real Postgres
 * (`__tests__/integration/flowFleetFilterParity.integration.test.ts`); here:
 * which context it runs in, which refusals come before it, that count and ids
 * come from ONE bounded statement, and what a cancelled statement becomes.
 */
const m = vi.hoisted(() => ({
  trace: [] as string[],
  groupRows: [] as Array<{ id: string; type: string; siteId: string | null; filterFieldsUsed: string[] | null; filterConditions: unknown }>,
  memberRows: [] as Array<{ groupId: string }>,
  contextOptions: undefined as unknown,
  filterRows: [] as Array<{ id: string; total: unknown }>,
  captured: { where: undefined as unknown, limit: undefined as unknown, orderBy: undefined as unknown, columns: undefined as unknown, groupWhere: undefined as unknown },
  bound: vi.fn(),
  timeout: vi.fn(),
  // #14682: the partner path and the run-org device read.
  partner: vi.fn(),
  ownPartner: vi.fn(),
  runOrgRows: [] as Array<{ id: string; hostname: string; displayName: string | null }>,
}));

/** Resolves like the drizzle chain: awaitable after `.where()` (group read) and after `.limit()` (device read). */
function chain(kind: 'group' | 'member' | 'filter', columns: unknown) {
  const rows = kind === 'group' ? m.groupRows : kind === 'member' ? m.memberRows : m.filterRows;
  if (kind === 'filter') m.captured.columns = columns;
  const c: Record<string, unknown> = {
    from: () => c,
    innerJoin: () => c,
    where: (w: unknown) => { if (kind === 'filter') m.captured.where = w; else if (kind === 'group') m.captured.groupWhere = w; return c; },
    orderBy: (o: unknown) => { m.captured.orderBy = o; return c; },
    limit: (n: unknown) => { m.captured.limit = n; return c; },
    then: (ok: (r: unknown) => unknown, bad: (e: unknown) => unknown) => {
      m.trace.push(`${kind}-query`);
      return Promise.resolve(rows).then(ok, bad);
    },
  };
  return c;
}

vi.mock('../../../db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (w: unknown) => {
          m.captured.where = w;
          return { then: (ok: (r: unknown) => unknown) => { m.trace.push('devices-query'); return Promise.resolve(m.runOrgRows).then(ok); } };
        },
      }),
    }),
  },
  runOutsideDbContext: (fn: () => unknown) => { m.trace.push('outside'); return fn(); },
  withDbAccessContext: async (ctx: { scope: string; accessibleOrgIds: string[] }, fn: () => Promise<unknown>, options: unknown) => {
    m.contextOptions = options;
    m.trace.push(`context:${ctx.scope}:${ctx.accessibleOrgIds.join(',')}`);
    return fn();
  },
  withSystemDbAccessContext: async (fn: () => Promise<unknown>) => { m.trace.push('SYSTEM'); return fn(); },
}));
vi.mock('../../automationRuntime', () => ({ resolveAutomationTargetsDetailed: vi.fn() }));
vi.mock('../partnerFlowGroups', async (orig) => ({
  ...(await orig<typeof import('../partnerFlowGroups')>()),
  resolvePartnerFlowGroupMembers: (...a: unknown[]) => { m.trace.push('partner-groups'); return m.partner(...a); },
}));
vi.mock('../../partnerGroupTargets', () => ({
  readOwnPartnerGroupIds: (...a: unknown[]) => { m.trace.push('own-partner-groups'); return m.ownPartner(...a); },
}));
vi.mock('../../filterPreviewTimeout', () => ({ reportFilterPreviewTimeout: m.timeout }));
vi.mock('../../filterEngine', async (orig) => ({
  ...(await orig<typeof import('../../filterEngine')>()),
  withFilterStatementTimeout: async (run: (tx: unknown) => Promise<unknown>) => {
    m.trace.push('bound');
    m.bound();
    return run({
      // The device statement is the only one that counts.
      select: (columns: object) => chain('total' in columns ? 'filter' : 'group', columns),
      selectDistinct: (columns: unknown) => chain('member', columns),
      execute: async (q: unknown) => { m.trace.push(render(q).sql); },
    });
  },
}));

import { FilterQueryTimeoutError } from '../../filterEngine';
import { resolveAutomationTargetsDetailed } from '../../automationRuntime';
import {
  FLEET_FILTER_EMPTY_PROBLEM,
  FLEET_FILTER_TIMEOUT_PROBLEM,
  GROUP_CHECK_TIMEOUT_PROBLEM,
  listFleetFilterDeviceIds,
  resolveFleetFilterOnce,
  resolveTargetsOnce,
} from './fleetTargets';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const GROUP = '44444444-4444-4444-8444-444444444444';
const RUN = { orgId: ORG, partnerId: PARTNER };
const ORG_OWNER = { orgId: ORG, partnerId: PARTNER };
const PARTNER_OWNER = { orgId: null, partnerId: PARTNER };
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rows = (n: number, total: unknown = String(n)) => Array.from({ length: n }, (_, i) => ({ id: id(i + 1), total }));
/** Goes before each read of the group check. */
const LIMIT = "select set_config('statement_timeout', $1, true)";
const render = (w: unknown) => new PgDialect().sqlToQuery(w as never);

beforeEach(() => {
  m.trace.length = 0;
  m.groupRows = [];
  m.filterRows = rows(2);
  m.memberRows = [];
  m.contextOptions = undefined;
  m.captured = { where: undefined, limit: undefined, orderBy: undefined, columns: undefined, groupWhere: undefined };
  m.bound.mockReset();
  m.timeout.mockReset();
  m.partner.mockReset();
  m.ownPartner.mockReset().mockResolvedValue(new Set());
  m.runOrgRows = [];
  vi.mocked(resolveAutomationTargetsDetailed).mockReset();
});

describe('listFleetFilterDeviceIds', () => {
  it('returns total and at most limit ids from one bounded statement', async () => {
    m.filterRows = rows(11, '37');
    const out = await listFleetFilterDeviceIds({ orgId: ORG, filter: { osType: 'windows' }, limit: 10 });
    expect(out).toEqual({ total: 37, ids: rows(10).map((r) => r.id) });
    expect(m.trace).toEqual(['bound', 'filter-query']);
    expect(m.captured.limit).toBe(11);
    expect(render((m.captured.columns as { total: unknown }).total).sql).toMatch(/count\(\*\) over \(\)/i);
    expect(render(m.captured.orderBy).sql).toMatch(/"devices"\."id" asc/i);
  });

  it('no matching row is total 0', async () => {
    m.filterRows = [];
    expect(await listFleetFilterDeviceIds({ orgId: ORG, filter: { osType: 'windows' }, limit: 10 })).toEqual({ total: 0, ids: [] });
  });

  it('the WHERE holds the run org, the tech-facing exclusions and the compiled filter', async () => {
    await listFleetFilterDeviceIds({ orgId: ORG, filter: { osType: 'windows' }, limit: 10 });
    const q = render(m.captured.where);
    expect(q.sql).toMatch(/"org_id" = \$\d/);
    expect(q.params).toContain(ORG);
    expect(q.sql).toMatch(/decommissioned/);
    expect(q.sql).toMatch(/"is_ephemeral" = /);
    expect(q.sql).toMatch(/unassigned_pool/);
    expect(q.params).toContain('windows');
  });
});

describe('resolveFleetFilterOnce', () => {
  it('a fleetFilter selector resolves inside the run-org DB context, never system scope', async () => {
    expect(await resolveFleetFilterOnce(RUN, { osType: 'windows' }, 10, ORG_OWNER)).toEqual({ count: 2, deviceIds: [id(1), id(2)], problems: [] });
    expect(m.trace).toEqual(['outside', `context:organization:${ORG}`, 'bound', 'filter-query']);
  });

  it('the rules that are judged and the devices they select are read in one snapshot', async () => {
    m.groupRows = [{ id: GROUP, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: null }];
    await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER);
    expect(m.contextOptions).toEqual({ isolationLevel: 'repeatable read' });
    expect(m.trace).toEqual(['outside', `context:organization:${ORG}`, 'bound', LIMIT, 'group-query', 'bound', "select set_config('jit', 'off', true)", 'filter-query']);
  });

  it('every read of one group check is made in one bounded transaction, each with its own limit', async () => {
    m.groupRows = [{ id: GROUP, type: 'static', siteId: null, filterFieldsUsed: [], filterConditions: null }];
    await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER);
    expect(m.trace.slice(2, -3)).toEqual(['bound', LIMIT, 'group-query', LIMIT, 'member-query', LIMIT, 'member-query']);
  });

  it('a dynamic group is compiled into the statement that counts', async () => {
    m.groupRows = [{ id: GROUP, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: { operator: 'AND', conditions: [{ field: 'osVersion', operator: 'contains', value: '22H2' }] } }];
    await resolveFleetFilterOnce(RUN, { groupId: GROUP, osType: 'windows' }, 10, ORG_OWNER);
    const q = render(m.captured.where);
    expect(q.params).toEqual(expect.arrayContaining(['%22H2%', 'windows', ORG]));
    expect(q.sql.match(/device_group_memberships"\."group_id"/g)).toHaveLength(1);
    expect(q.sql).toMatch(/"is_pinned" = /);
  });

  it('a static group with a member that was not added by hand is a problem, with no device query', async () => {
    m.groupRows = [{ id: GROUP, type: 'static', siteId: null, filterFieldsUsed: [], filterConditions: null }];
    expect((await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER)).problems).toEqual([]);
    m.trace.length = 0;
    m.memberRows = [{ groupId: GROUP }];
    const out = await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER);
    expect(out).toEqual({ count: 0, deviceIds: [], problems: [expect.stringContaining('members that cannot be checked')] });
    expect(m.trace).not.toContain('filter-query');
  });

  it('rules Postgres cannot evaluate are a problem; the same error without a group propagates', async () => {
    m.groupRows = [{ id: GROUP, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: null }];
    for (const code of ['22P02', '2201B', '42883', 'ERR_INVALID_ARG_TYPE', 'UNDEFINED_VALUE', 'MAX_PARAMETERS_EXCEEDED']) {
      let calls = 0;
      m.bound.mockImplementation(() => { calls += 1; if (calls === 2) throw Object.assign(new Error('secret text'), { code }); });
      expect(await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER), code).toEqual({ count: 0, deviceIds: [], problems: [expect.stringContaining('cannot be checked')] });
    }
    m.bound.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: '42501' }); });
    await expect(resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER)).rejects.toThrow('denied');
    m.bound.mockImplementation(() => { throw Object.assign(new Error('bad value'), { code: '22P02' }); });
    await expect(resolveFleetFilterOnce(RUN, { osType: 'windows' }, 10, ORG_OWNER)).rejects.toThrow('bad value');
  });

  it.each([['{}', {}], ['only undefined values', { osType: undefined }]])('an empty filter (%s) is a problem without a query', async (_l, filter) => {
    expect(await resolveFleetFilterOnce(RUN, filter, 10, ORG_OWNER)).toEqual({ count: 0, deviceIds: [], problems: [FLEET_FILTER_EMPTY_PROBLEM] });
    expect(m.trace).toEqual([]);
  });

  it('a group check that outruns its bound has its own problem, with no device query', async () => {
    m.bound.mockImplementationOnce(() => { throw new FilterQueryTimeoutError(); });
    expect(await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER)).toEqual({ count: 0, deviceIds: [], problems: [GROUP_CHECK_TIMEOUT_PROBLEM] });
    expect(m.trace).not.toContain('filter-query');
    expect(m.timeout).toHaveBeenCalledExactlyOnceWith(ORG);
  });

  it('a group filter never reaches the device statement without its judged definition', async () => {
    await expect(listFleetFilterDeviceIds({ orgId: ORG, filter: { groupId: GROUP }, limit: 10 })).rejects.toThrow(/judged definition/);
    expect(m.trace).toEqual([]);
  });

  it('above the limit the count is exact and no id is returned', async () => {
    m.filterRows = rows(11, '37');
    expect(await resolveFleetFilterOnce(RUN, { osType: 'windows' }, 10, ORG_OWNER)).toEqual({ count: 37, deviceIds: [], problems: [] });
  });

  it.each([
    ['hostnameContains', { hostnameContains: 'srv' }, 'hostname'],
    ['tags', { tags: ['pci'] }, 'tags'],
    ['agentVersion', { agentVersion: '1.0.0' }, 'agentVersion'],
    ['softwareInstalled', { softwareInstalled: '7-Zip' }, 'software.installed'],
    ['softwareMissing', { softwareMissing: '7-Zip' }, 'software.notInstalled'],
    ['softwareVersionBelow', { softwareVersionBelow: { name: '7-Zip', version: '23' } }, 'software.version'],
  ])('execution-refused field %s is a problem without a query, even beside allowed fields', async (_name, refused, key) => {
    const out = await resolveFleetFilterOnce(RUN, { osType: 'windows', ...refused }, 10, ORG_OWNER);
    expect(out).toMatchObject({ count: 0, deviceIds: [] });
    expect(out.problems).toEqual([expect.stringContaining(`(${key})`)]);
    expect(m.trace).toEqual([]);
  });

  it.each([['hostname'], ['software.installed'], ['custom.role']])(
    'a dynamic group whose rules changed to %s after save is a problem at resolve, with no device query',
    async (field) => {
      m.groupRows = [{ id: GROUP, type: 'dynamic', siteId: null, filterFieldsUsed: ['osType', field], filterConditions: null }];
      const out = await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER);
      expect(out).toMatchObject({ count: 0, deviceIds: [] });
      expect(out.problems).toEqual([expect.stringContaining('a script cannot be targeted by it')]);
      expect(m.trace).toEqual(['outside', `context:organization:${ORG}`, 'bound', LIMIT, 'group-query']);
    },
  );

  it('a group the run org does not hold (partner-wide, another org\'s, deleted) is a problem, never an unchecked filter', async () => {
    m.groupRows = [];
    const out = await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER);
    expect(out).toMatchObject({ count: 0, deviceIds: [] });
    expect(out.problems).toHaveLength(1);
    expect(m.trace).not.toContain('filter-query');
    const q = render(m.captured.groupWhere);
    expect(q.params).toEqual(expect.arrayContaining([ORG, GROUP]));
  });

  it.each([[[]], [null], [['osType']]] as Array<[string[] | null]>)('a group with stored rule fields %j resolves', async (fields) => {
    m.groupRows = [{ id: GROUP, type: 'dynamic', siteId: null, filterFieldsUsed: fields, filterConditions: null }];
    expect(await resolveFleetFilterOnce(RUN, { groupId: GROUP }, 10, ORG_OWNER)).toEqual({ count: 2, deviceIds: [id(1), id(2)], problems: [] });
  });

  it('a cancelled statement is one fixed problem, reported, never an empty or partial set', async () => {
    m.bound.mockImplementation(() => { throw new FilterQueryTimeoutError({ cause: Object.assign(new Error('canceling statement SELECT secret'), { code: '57014' }) }); });
    const out = await resolveFleetFilterOnce(RUN, { osType: 'windows' }, 10, ORG_OWNER);
    expect(out).toEqual({ count: 0, deviceIds: [], problems: [FLEET_FILTER_TIMEOUT_PROBLEM] });
    expect(FLEET_FILTER_TIMEOUT_PROBLEM).toMatch(/Nothing was run/);
    expect(m.timeout).toHaveBeenCalledExactlyOnceWith(ORG);
  });

  it('any other failure propagates', async () => {
    m.bound.mockImplementation(() => { throw new Error('connection lost'); });
    await expect(resolveFleetFilterOnce(RUN, { osType: 'windows' }, 10, ORG_OWNER)).rejects.toThrow('connection lost');
    expect(m.timeout).not.toHaveBeenCalled();
  });
});

// #14682 Task 4: a partner-wide flow's partner groups resolve through the shared helper, in the run org.
describe('partner groups in a partner-wide flow (#14682)', () => {
  const PG = '66666666-6666-4666-8666-666666666666';
  const OG = '77777777-7777-4777-8777-777777777777';
  const dev = (n: number) => ({ id: id(n), hostname: `h${n}`, displayName: null });

  describe('resolveTargetsOnce, a groups target', () => {
    it('partner owner + its own partner groups takes the partner path with the run org, inside the run-org context', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      m.partner.mockResolvedValue({ deviceIds: [id(2), id(1)], warnings: [], problems: [], refusedGroupIds: [] });
      m.runOrgRows = [dev(2), dev(1)];
      const out = await resolveTargetsOnce(RUN, { target: { type: 'groups', groupIds: [PG.toUpperCase()] } }, PARTNER_OWNER);
      expect(out).toEqual({ deviceIds: [id(1), id(2)], devices: [{ id: id(1), hostname: 'h1', name: 'h1' }, { id: id(2), hostname: 'h2', name: 'h2' }], warnings: [], problems: [] });
      expect(m.trace).toEqual(['outside', `context:organization:${ORG}`, 'own-partner-groups', 'partner-groups', 'devices-query']);
      expect(m.ownPartner).toHaveBeenCalledWith(PARTNER, [PG]);
      expect(m.partner).toHaveBeenCalledWith(RUN, [PG]);
      expect(vi.mocked(resolveAutomationTargetsDetailed)).not.toHaveBeenCalled();
      // The re-read keeps the run org's devices only.
      expect(render(m.captured.where).params).toContain(ORG);
    });

    it('org owner + a partner group id resolves nothing with the not-available problem, never the partner path', async () => {
      vi.mocked(resolveAutomationTargetsDetailed).mockResolvedValue({ deviceIds: [], warnings: [], problems: [`Target device group(s) ${PG} no longer exist or are not in this automation's organization`] });
      const out = await resolveTargetsOnce(RUN, { target: { type: 'groups', groupIds: [PG] } }, ORG_OWNER);
      expect(out).toMatchObject({ deviceIds: [], devices: [], problems: [expect.stringContaining(PG)] });
      expect(vi.mocked(resolveAutomationTargetsDetailed)).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, partnerId: null }));
      expect(m.trace).not.toContain('own-partner-groups');
      expect(m.trace).not.toContain('partner-groups');
    });

    it('partner owner + mixed ids unions the run-org group result with the partner result', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      vi.mocked(resolveAutomationTargetsDetailed).mockResolvedValue({ deviceIds: [id(1), id(3)], warnings: [], problems: [] });
      m.partner.mockResolvedValue({ deviceIds: [id(2), id(3)], warnings: [], problems: [], refusedGroupIds: [] });
      m.runOrgRows = [dev(1), dev(2), dev(3)];
      const out = await resolveTargetsOnce(RUN, { target: { type: 'groups', groupIds: [OG, PG] } }, PARTNER_OWNER);
      expect(out.deviceIds).toEqual([id(1), id(2), id(3)]);
      expect(out.problems).toEqual([]);
      expect(vi.mocked(resolveAutomationTargetsDetailed)).toHaveBeenCalledWith({ orgId: ORG, partnerId: null, conditions: { type: 'groups', groupIds: [OG] }, trigger: {} });
      expect(m.partner).toHaveBeenCalledWith(RUN, [PG]);
    });

    it('a problem on either side resolves nothing', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      vi.mocked(resolveAutomationTargetsDetailed).mockResolvedValue({ deviceIds: [id(1)], warnings: [], problems: [] });
      m.partner.mockResolvedValue({ deviceIds: [], warnings: ['w'], problems: ['refused'], refusedGroupIds: [PG] });
      const out = await resolveTargetsOnce(RUN, { target: { type: 'groups', groupIds: [OG, PG] } }, PARTNER_OWNER);
      expect(out).toEqual({ deviceIds: [], devices: [], warnings: ['w'], problems: ['refused'] });
      expect(m.trace).not.toContain('devices-query');
    });

    it('a no-members warning from one side is dropped when the other side has devices', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      vi.mocked(resolveAutomationTargetsDetailed).mockResolvedValue({ deviceIds: [id(1)], warnings: [], problems: [] });
      m.partner.mockResolvedValue({ deviceIds: [], warnings: ['The target device group(s) currently have no members; nothing to run'], problems: [], refusedGroupIds: [] });
      m.runOrgRows = [dev(1)];
      expect((await resolveTargetsOnce(RUN, { target: { type: 'groups', groupIds: [OG, PG] } }, PARTNER_OWNER)).warnings).toEqual([]);
    });

    it('a flow owner of another partner than the run resolves nothing and reads nothing', async () => {
      const out = await resolveTargetsOnce(RUN, { target: { type: 'groups', groupIds: [PG] } }, { orgId: null, partnerId: '99999999-9999-4999-8999-999999999999' });
      expect(out).toMatchObject({ deviceIds: [], problems: [expect.stringContaining(PG)] });
      expect(m.trace).not.toContain('own-partner-groups');
      expect(m.trace).not.toContain('partner-groups');
      expect(vi.mocked(resolveAutomationTargetsDetailed)).not.toHaveBeenCalled();
    });

    it('legacy conditions keep the run-org resolver, even for a partner owner', async () => {
      vi.mocked(resolveAutomationTargetsDetailed).mockResolvedValue({ deviceIds: [], warnings: [], problems: ['not in org'] });
      await resolveTargetsOnce(RUN, { conditions: [{ type: 'group', operator: 'is', value: PG }] as never }, PARTNER_OWNER);
      expect(m.trace).not.toContain('partner-groups');
      expect(vi.mocked(resolveAutomationTargetsDetailed)).toHaveBeenCalledTimes(1);
    });
  });

  describe('resolveFleetFilterOnce, fleetFilter.groupId', () => {
    it('an own partner group (partner owner) selects devices.id = ANY(<members>) in the same REPEATABLE READ transaction, beside the other fields', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      m.partner.mockResolvedValue({ deviceIds: [id(1), id(2)], warnings: [], problems: [], refusedGroupIds: [] });
      expect(await resolveFleetFilterOnce(RUN, { groupId: PG, osType: 'windows' }, 10, PARTNER_OWNER)).toEqual({ count: 2, deviceIds: [id(1), id(2)], problems: [] });
      expect(m.contextOptions).toEqual({ isolationLevel: 'repeatable read' });
      expect(m.trace).toEqual(['outside', `context:organization:${ORG}`, 'own-partner-groups', 'partner-groups', 'bound', "select set_config('jit', 'off', true)", 'filter-query']);
      expect(m.partner).toHaveBeenCalledWith(RUN, [PG]);
      const q = render(m.captured.where);
      expect(q.sql).toMatch(/"devices"\."id" = ANY\(\$\d+::uuid\[\]\)/);
      expect(q.params).toEqual(expect.arrayContaining([[id(1), id(2)], 'windows', ORG]));
      // Never the organization gate's group read.
      expect(m.trace).not.toContain('group-query');
    });

    it('a value Postgres cannot read in the other fields propagates; it is not called a group refusal (no rules were compiled)', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      m.partner.mockResolvedValue({ deviceIds: [id(1)], warnings: [], problems: [], refusedGroupIds: [] });
      m.bound.mockImplementation(() => { throw Object.assign(new Error('bad value'), { code: '22P02' }); });
      await expect(resolveFleetFilterOnce(RUN, { groupId: PG, osType: 'windows' }, 10, PARTNER_OWNER)).rejects.toThrow('bad value');
    });

    it('a refused partner group is the refused problem, with no device query', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      m.partner.mockResolvedValue({ deviceIds: [], warnings: ['w'], problems: ['Every target device group was refused as an execution target; nothing was run'], refusedGroupIds: [PG] });
      const out = await resolveFleetFilterOnce(RUN, { groupId: PG }, 10, PARTNER_OWNER);
      expect(out).toEqual({ count: 0, deviceIds: [], problems: [expect.stringContaining('a script cannot be targeted by it')] });
      expect(m.trace).not.toContain('filter-query');
    });

    it('a partner group deleted after the owner check is not available, with no device query', async () => {
      m.ownPartner.mockResolvedValue(new Set([PG]));
      m.partner.mockResolvedValue({ deviceIds: [], warnings: [], problems: ['gone'], refusedGroupIds: [] });
      const out = await resolveFleetFilterOnce(RUN, { groupId: PG }, 10, PARTNER_OWNER);
      expect(out.problems).toEqual(['The device group this filter names is not available to this flow run.']);
      expect(m.trace).not.toContain('filter-query');
    });

    it('an org owner gets the existing not-available problem and never asks the partner path', async () => {
      m.groupRows = [];
      const out = await resolveFleetFilterOnce(RUN, { groupId: PG }, 10, ORG_OWNER);
      expect(out.problems).toEqual(['The device group this filter names is not available to this flow run.']);
      expect(m.trace).not.toContain('own-partner-groups');
      expect(m.trace).not.toContain('partner-groups');
    });

    it('a partner owner naming a run-org group keeps the organization gate', async () => {
      m.ownPartner.mockResolvedValue(new Set());
      m.groupRows = [{ id: OG, type: 'dynamic', siteId: null, filterFieldsUsed: [], filterConditions: null }];
      expect(await resolveFleetFilterOnce(RUN, { groupId: OG }, 10, PARTNER_OWNER)).toEqual({ count: 2, deviceIds: [id(1), id(2)], problems: [] });
      expect(m.trace).toContain('group-query');
      expect(m.trace).not.toContain('partner-groups');
    });
  });
});
