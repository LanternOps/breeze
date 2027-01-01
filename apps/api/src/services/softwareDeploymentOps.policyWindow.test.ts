/**
 * The create of a deployment that waits for the window of each device
 * (#15460): what the request may hold, when it is refused because servers of
 * two versions run, and who may pass the schedule type at all.
 */
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { PolicyWindowCounts } from '@breeze/shared';

const h = vi.hoisted(() => ({
  selects: [] as unknown[][],
  create: vi.fn(),
  createWaiting: vi.fn(),
  targets: vi.fn(),
  ready: vi.fn(),
  count: vi.fn(),
}));

function chain(rows: unknown[]): any {
  const p: any = Promise.resolve(rows);
  for (const m of ['from', 'where', 'limit', 'innerJoin', 'leftJoin', 'orderBy']) p[m] = () => p;
  return p;
}
vi.mock('../db', () => ({ db: { select: vi.fn(() => chain(h.selects.shift() ?? [])) } }));
vi.mock('../middleware/auth', () => ({ withAuthDbAccessContext: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => fn()) }));
vi.mock('./softwareDeployment', () => ({ createSoftwareDeployment: h.create, createPolicyWindowSoftwareDeployment: h.createWaiting }));
vi.mock('./deploymentTargetResolver', () => ({ resolveDeploymentTargets: h.targets }));
vi.mock('./serverFeatures', () => ({ serverFeatureReady: h.ready }));
vi.mock('./policyWindowPreview', () => ({ countPolicyWindows: h.count }));
vi.mock('./policyWindowStart', () => ({ databaseNow: async () => NOW }));

import { fleetDeploymentRequestSchema, type FleetDeploymentPayload } from './fleetDeploymentTargets';
import type { createSoftwareDeployment } from './softwareDeployment';
import { createDeploymentSchema, createSoftwareDeploymentFromRequest, type CreateDeploymentPayload } from './softwareDeploymentOps';

const NOW = new Date('2027-01-01T10:00:00.000Z');
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CATALOG = '11111111-1111-4111-8111-111111111111';
const VERSION = '22222222-2222-4222-8222-222222222222';
const WINDOW = '44444444-4444-4444-8444-444444444444';
const WIN = 'dddddddd-dddd-4ddd-8ddd-000000000001';
const MAC = 'dddddddd-dddd-4ddd-8ddd-000000000002';
const LINUX = 'dddddddd-dddd-4ddd-8ddd-000000000003';

const base = { name: 'App', deploymentType: 'install', targetType: 'devices', targetIds: [WIN, MAC], scheduleType: 'policy_window' } as const;
const byVersion = { ...base, softwareVersionId: VERSION } as unknown as CreateDeploymentPayload;
const byManager = { ...base, catalogId: CATALOG } as unknown as CreateDeploymentPayload;
const package_ = { id: CATALOG, orgId: null, name: 'App', integrationProvider: null };

function primeVersion(catalog: object | null = package_) {
  h.selects.push([{ id: VERSION, catalogId: CATALOG }], catalog ? [catalog] : []);
}
function primeManager() {
  h.selects.push(
    [package_],
    [
      { id: 'im-win', catalogId: CATALOG, platform: 'windows', kind: 'winget', packageId: 'Vendor.App', enabled: true },
      { id: 'im-mac', catalogId: CATALOG, platform: 'macos', kind: 'homebrew_cask', packageId: 'app', enabled: true },
    ],
    [{ id: WIN, osType: 'windows' }, { id: MAC, osType: 'macos' }, { id: LINUX, osType: 'linux' }],
  );
  h.targets.mockResolvedValue([WIN, MAC, LINUX]);
}
const audit = vi.fn();
const run = (payload: CreateDeploymentPayload) => createSoftwareDeploymentFromRequest({
  auth: {} as never, permissions: undefined, orgId: ORG, payload, createdBy: 'user-1', deliveries: [], audit,
});
const counts = (over: Partial<PolicyWindowCounts>): PolicyWindowCounts => ({
  devices: 1, withWindow: 0, openNow: 0, withoutWindow: { none: 0, opensTooLate: 0 }, suppressPatching: 0, nextOpening: null, lastDeviceOpening: null, ...over,
});

beforeEach(() => {
  h.selects.length = 0;
  for (const mock of [h.create, h.createWaiting, h.targets, h.ready, h.count, audit]) mock.mockReset();
  h.targets.mockResolvedValue([WIN, MAC]);
  h.ready.mockResolvedValue({ ok: true });
  h.count.mockResolvedValue(counts({ devices: 2, withoutWindow: { none: 2, opensTooLate: 0 } }));
  let made = 0;
  const answer = async () => { made += 1; return { deploymentId: `dep-${made}`, deployment: { id: `dep-${made}` }, status: 'pending' }; };
  h.create.mockImplementation(answer);
  h.createWaiting.mockImplementation(answer);
});

describe('the request', () => {
  const issuesOf = (over: object) => {
    const parsed = createDeploymentSchema.safeParse({ ...byVersion, ...over });
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join('.'));
  };

  it('is accepted with no window and no time', () => {
    expect(issuesOf({})).toEqual([]);
  });

  it('refuses a window id or a start time with policy_window', () => {
    expect(issuesOf({ maintenanceWindowId: WINDOW })).toEqual(['maintenanceWindowId']);
    expect(issuesOf({ scheduledAt: new Date(Date.now() + 3_600_000).toISOString() })).toEqual(['scheduledAt']);
  });

  it.each(['uninstall', 'update'])('is for installs only: %s', (deploymentType) => {
    expect(issuesOf({ deploymentType })).toEqual(['deploymentType']);
  });
});

describe('while servers of two versions run', () => {
  const refused = { status: 409, body: { code: 'SERVERS_UPDATING', error: 'The servers are being updated. Try again in a few minutes.' } };

  it.each(['old_process', 'no_process', 'no_worker', 'unreadable', 'too_soon'])('409 SERVERS_UPDATING and no row: %s', async (reason) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.ready.mockResolvedValue({ ok: false, reason });
    primeVersion();
    expect(await run(byVersion)).toEqual(refused);
    primeManager();
    expect(await run(byManager)).toEqual(refused);
    expect(h.ready.mock.calls).toEqual([['policy_window'], ['policy_window']]);
    for (const mock of [h.create, h.createWaiting, h.count, audit]) expect(mock).not.toHaveBeenCalled();
    // For the operator, not for the caller.
    expect(warn.mock.calls.map(([line]) => line)).toEqual([expect.stringContaining(reason), expect.stringContaining(reason)]);
    warn.mockRestore();
  });

  it('a request that would be refused anyway gets its own refusal', async () => {
    h.ready.mockResolvedValue({ ok: false, reason: 'old_process' });
    primeVersion(null);
    expect((await run(byVersion)).status).toBe(404);
    primeVersion();
    h.targets.mockResolvedValue([]);
    expect((await run(byVersion)).status).toBe(400);
    expect(h.ready).not.toHaveBeenCalled();
  });

  it('an old maintenance create is not asked, nor is any other schedule', async () => {
    h.ready.mockResolvedValue({ ok: false, reason: 'old_process' });
    h.selects.push([{ id: WINDOW, status: 'scheduled', endTime: new Date(Date.now() + 3_600_000) }]);
    primeVersion();
    expect(await run({ ...byVersion, scheduleType: 'maintenance', maintenanceWindowId: WINDOW })).toEqual({ status: 201, body: { data: { id: 'dep-1' } } });
    primeVersion();
    expect(await run({ ...byVersion, scheduleType: 'immediate' })).toEqual({ status: 201, body: { data: { id: 'dep-2' } } });
    primeManager();
    expect((await run({ ...byManager, scheduleType: 'immediate' })).body).not.toHaveProperty('windows');
    for (const mock of [h.ready, h.count, h.createWaiting]) expect(mock).not.toHaveBeenCalled();
    expect(audit.mock.calls[0]![0].details).toEqual({ deploymentType: 'install', targetType: 'devices', deviceCount: 2 });
  });
});

describe('the answer', () => {
  it('has the counts of the devices that got a row, and the audit their numbers', async () => {
    const found = counts({ devices: 2, withWindow: 1, openNow: 1, withoutWindow: { none: 0, opensTooLate: 1 } });
    h.count.mockResolvedValue(found);
    primeVersion();
    expect(await run(byVersion)).toEqual({ status: 201, body: { data: { id: 'dep-1' }, windows: found } });
    expect(h.count.mock.calls).toEqual([[[WIN, MAC], NOW]]);
    expect(h.create).not.toHaveBeenCalled();
    expect(audit.mock.calls.map(([event]) => event.details)).toEqual([{
      deploymentType: 'install', targetType: 'devices', deviceCount: 2, scheduleType: 'policy_window', devicesWithWindow: 1, devicesWithoutWindow: 1,
    }]);
  });

  it('Windows and macOS give two deployments, both waiting, and one sum of the counts', async () => {
    primeManager();
    h.count
      .mockResolvedValueOnce(counts({
        devices: 2, withWindow: 1, suppressPatching: 1, withoutWindow: { none: 1, opensTooLate: 0 },
        nextOpening: { at: '2027-01-03T07:00:00.000Z', timezone: 'UTC' }, lastDeviceOpening: { at: '2027-01-03T07:00:00.000Z', timezone: 'UTC' },
      }))
      .mockResolvedValueOnce(counts({
        devices: 1, withWindow: 1,
        nextOpening: { at: '2027-01-02T07:00:00.000Z', timezone: 'Europe/Paris' }, lastDeviceOpening: { at: '2027-01-02T07:00:00.000Z', timezone: 'Europe/Paris' },
      }));
    expect(await run(byManager)).toEqual({
      status: 201,
      body: {
        data: { id: 'dep-1' },
        deployments: [{ id: 'dep-1' }, { id: 'dep-2' }],
        windows: {
          devices: 3, withWindow: 2, openNow: 0, withoutWindow: { none: 1, opensTooLate: 0 }, suppressPatching: 1,
          nextOpening: { at: '2027-01-02T07:00:00.000Z', timezone: 'Europe/Paris' }, lastDeviceOpening: { at: '2027-01-03T07:00:00.000Z', timezone: 'UTC' },
        },
      },
    });
    expect(h.ready).toHaveBeenCalledTimes(1);
    expect(h.createWaiting.mock.calls.map(([input]) => [input.name, input.installMethodId, input.deviceIds])).toEqual([
      ['App (Windows)', 'im-win', [WIN, LINUX]], ['App (macOS)', 'im-mac', [MAC]],
    ]);
    expect(h.count.mock.calls.map(([ids]) => ids)).toEqual([[WIN, LINUX], [MAC]]);
    expect(audit.mock.calls.map(([{ details }]) => [details.scheduleType, details.devicesWithWindow, details.devicesWithoutWindow])).toEqual([
      ['policy_window', 1, 1], ['policy_window', 1, 0],
    ]);
  });
});

describe('who may pass the type', () => {
  it('automations, software policies and the immediate route cannot: the create they call does not take it', () => {
    expectTypeOf<Parameters<typeof createSoftwareDeployment>[0]['scheduleType']>().toEqualTypeOf<'immediate' | 'scheduled' | 'maintenance'>();
  });

  it('a deployment request for several organizations refuses it', () => {
    expectTypeOf<FleetDeploymentPayload['scheduleType']>().toEqualTypeOf<'immediate' | 'scheduled' | 'maintenance'>();
    const parsed = fleetDeploymentRequestSchema.safeParse({
      name: 'App', softwareVersionId: VERSION, deploymentType: 'install', targets: [{ orgId: ORG, deviceIds: [WIN] }], scheduleType: 'policy_window',
    });
    expect(parsed.error?.issues.map((issue) => issue.path.join('.'))).toContain('scheduleType');
  });
});
