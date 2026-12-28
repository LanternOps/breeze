import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: { select: vi.fn() } }));

import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import { drAnswerView, drExecutionView, recordedDrExecutionGroups } from './drExecutionView';

const HOST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER_HOST = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const NONE = () => false;

const group = (host = HOST, orgId = ORG) => ({
  id: 'g-1', orgId, name: 'Tier 1', devices: ['device-1'],
  restoreConfig: { commandType: 'BARE_METAL_REBUILD', rebuildHostDeviceId: host, outputDir: '/out' },
});
const execution = (host = HOST) => ({
  id: 'e-1', orgId: ORG,
  results: {
    dispatchStatus: 'running',
    definition: { groups: [group(host)] },
    plannedGroups: [{ id: 'g-1', deviceCount: 1, restoreConfig: group(host).restoreConfig }],
    queuedRecoveries: [{ deviceId: 'device-1', recoveryId: 'r-1', executingDeviceId: host }],
    groupResults: [{ groupId: 'g-1', devices: [{ id: 'device-1', status: 'running', recoveryId: 'r-1', executingDeviceId: host }] }],
  },
});

function auth(over: Partial<AuthContext> = {}): AuthContext {
  return { principal: { kind: 'user_session' }, orgCondition: () => undefined, ...over } as unknown as AuthContext;
}

function deviceRows(rows: Array<{ id: string; siteId: string | null; orgId?: string }>) {
  const found = rows.map((row) => ({ orgId: ORG, ...row }));
  vi.mocked(db.select).mockImplementation(() => ({ from: () => ({ where: async () => found }) }) as any);
}

beforeEach(() => vi.mocked(db.select).mockReset());

describe('execution status view', () => {
  it('retains display results and leaves stored input intact', () => {
    const stored = { orgId: ORG, results: { definition: { groups: [{ devices: ['device-1'] }] }, plannedGroups: [], dispatchStatus: 'queued' } };
    expect(drExecutionView(stored, NONE).results).toEqual({ plannedGroups: [], dispatchStatus: 'queued' });
    expect(stored.results.definition.groups[0]?.devices).toEqual(['device-1']);
  });

  it('keeps malformed results readable', () => {
    for (const results of [null, 'x', [], { plannedGroups: [null, 4], queuedRecoveries: 'x', groupResults: [null, { devices: 'x' }, { devices: [null] }] }]) {
      expect(() => drExecutionView({ orgId: ORG, results }, NONE)).not.toThrow();
    }
  });
});

describe('the rebuild host in an answer', () => {
  it('is shown to a reader who may open it', async () => {
    deviceRows([{ id: HOST, siteId: 'site-a' }]);
    const view = await drAnswerView({ executions: [execution()], groups: [group()] }, auth({ allowedSiteIds: ['site-a'] }));
    expect(view.groups).toEqual([group()]);
    const { definition: _definition, ...results } = execution().results;
    expect(view.executions).toEqual([{ id: 'e-1', orgId: ORG, results }]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['is at another site', auth({ allowedSiteIds: ['site-a'] }), [{ id: HOST, siteId: 'site-b' }]],
    ['has no site', auth({ allowedSiteIds: ['site-a'] }), [{ id: HOST, siteId: null }]],
    ['is not among the reader\'s devices', auth({ allowedDeviceIds: ['device-1'] }), [{ id: HOST, siteId: 'site-a' }]],
    ['is no device of the plan\'s organization', auth(), []],
    ['has moved to another organization of the reader', auth(), [{ id: HOST, siteId: 'site-a', orgId: OTHER_ORG }]],
  ])('is left out when it %s', async (_case, reader, rows) => {
    deviceRows(rows);
    const view = await drAnswerView({ executions: [execution()], groups: [group()] }, reader);
    expect(JSON.stringify(view)).not.toContain(HOST);
    expect(view.groups).toEqual([{
      ...group(), restoreConfig: { commandType: 'BARE_METAL_REBUILD', outputDir: '/out' }, rebuildHostWithheld: true,
    }]);
    expect(view.executions[0]!.results).toEqual({
      dispatchStatus: 'running',
      plannedGroups: [{
        id: 'g-1', deviceCount: 1, restoreConfig: { commandType: 'BARE_METAL_REBUILD', outputDir: '/out' }, rebuildHostWithheld: true,
      }],
      queuedRecoveries: [{ deviceId: 'device-1', recoveryId: 'r-1', executingDeviceId: null }],
      groupResults: [{ groupId: 'g-1', devices: [{ id: 'device-1', status: 'running', recoveryId: 'r-1', executingDeviceId: null }] }],
    });
  });

  it('is shown as it was stored when that is upper case', async () => {
    const stored = HOST.toUpperCase();
    deviceRows([{ id: HOST, siteId: 'site-a' }]);
    const view = await drAnswerView({ executions: [execution(stored)], groups: [group(stored)] }, auth({ allowedSiteIds: ['site-a'] }));
    expect(view.groups).toEqual([group(stored)]);
    const { definition: _definition, ...results } = execution(stored).results;
    expect(view.executions[0]!.results).toEqual(results);
  });

  it('is judged per host, with the route\'s site grant when one is passed', async () => {
    deviceRows([{ id: HOST, siteId: 'site-a' }, { id: OTHER_HOST, siteId: 'site-b' }]);
    const view = await drAnswerView({ groups: [group(), group(OTHER_HOST)] }, auth(), ['site-b']);
    expect(view.groups.map((entry) => (entry.restoreConfig as Record<string, unknown>).rebuildHostDeviceId)).toEqual([undefined, OTHER_HOST]);
  });

  it('is judged in the organization of the plan that names it', async () => {
    deviceRows([{ id: HOST, siteId: 'site-a' }, { id: OTHER_HOST, siteId: 'site-a', orgId: OTHER_ORG }]);
    const view = await drAnswerView({
      groups: [group(HOST), group(HOST, OTHER_ORG), group(OTHER_HOST), group(OTHER_HOST, OTHER_ORG)],
    }, auth());
    expect(view.groups.map((entry) => (entry.restoreConfig as Record<string, unknown>).rebuildHostDeviceId))
      .toEqual([HOST, undefined, undefined, OTHER_HOST]);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it('costs no lookup when no host is named', async () => {
    await drAnswerView({ executions: [{ orgId: ORG, results: { groupResults: [] } }], groups: [{ orgId: ORG, restoreConfig: { commandType: 'hyperv_restore' } }] }, auth());
    expect(db.select).not.toHaveBeenCalled();
  });
});

describe('the groups recorded for an execution', () => {
  const definition = {
    version: 1,
    groups: [
      { id: 'g-2', name: 'Tier 2', sequence: 1, dependsOnGroupId: 'g-1', devices: ['d-2'], estimatedDurationMinutes: 45, restoreConfig: { commandType: 'x' } },
      { id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-1', 7], estimatedDurationMinutes: null },
    ],
  };

  it('come from the definition the execution was started with, in order, without the restore configuration', () => {
    expect(recordedDrExecutionGroups({ definition, groupResults: [{ groupId: 'other', name: 'Other', devices: [] }] })).toEqual([
      { id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-1'], estimatedDurationMinutes: null },
      { id: 'g-2', name: 'Tier 2', sequence: 1, dependsOnGroupId: 'g-1', devices: ['d-2'], estimatedDurationMinutes: 45 },
    ]);
  });

  it('come from the stored results when no definition was kept', () => {
    expect(recordedDrExecutionGroups({
      plannedGroups: [{ id: 'g-1', estimatedDurationMinutes: 20 }],
      groupResults: [{ groupId: 'g-1', name: 'Tier 1', sequence: 0, status: 'completed', devices: [{ id: 'd-1' }, { deviceId: 'd-2' }] }],
    })).toEqual([
      { id: 'g-1', name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: ['d-1', 'd-2'], estimatedDurationMinutes: 20 },
    ]);
  });

  it('are an empty list for an execution started without groups', () => {
    expect(recordedDrExecutionGroups({ definition: { version: 1, groups: [] } })).toEqual([]);
  });

  it.each([
    ['null', null],
    ['an empty document', {}],
    ['a list', []],
    ['empty results', { groupResults: [] }],
    ['results without names', { groupResults: [{ groupId: 'g-1', devices: [] }] }],
    ['a definition that is not readable', { definition: { groups: [{ id: 'g-1' }] } }],
  ])('are unknown for %s', (_name, results) => {
    expect(recordedDrExecutionGroups(results)).toBeNull();
  });
});
