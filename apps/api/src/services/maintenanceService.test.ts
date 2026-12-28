import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));

const { resolveConfig, isInWindow } = vi.hoisted(() => ({ resolveConfig: vi.fn(), isInWindow: vi.fn() }));
vi.mock('./featureConfigResolver', () => ({
  resolveMaintenanceConfigForDevice: resolveConfig,
  isInMaintenanceWindow: isInWindow,
}));
vi.mock('./executionTargetGating', () => ({ auditRefusedExecutionGroups: vi.fn() }));
vi.mock('./executionGroupMembers', () => ({
  executionGroupsForDevice: vi.fn(async () => ({ storedGroupIds: ['grp-stored'], executionGroupIds: ['grp-admitted'], refusedGroups: [] })),
}));

import { db } from '../db';
import { isDeviceInMaintenance, standaloneSuppressionWarnings } from './maintenanceService';

const START = new Date('2026-12-01T00:00:00.000Z');
const END = new Date('2026-12-01T04:00:00.000Z');

/** A stored standalone window with every suppress option on. */
const windowRow = (over: Record<string, unknown> = {}) => ({
  id: 'win-1', name: 'Weekend installs', orgId: 'org-1', partnerId: null, status: 'scheduled',
  startTime: START, endTime: END, targetType: 'device', siteIds: null, groupIds: null, deviceIds: ['dev-1'],
  suppressAlerts: true, suppressPatching: true, suppressAutomations: true, suppressScripts: true,
  ...over,
});

const chain = (rows: unknown[]) => {
  const c: any = { then: (resolve: (v: unknown) => void) => resolve(rows) };
  for (const m of ['from', 'where', 'orderBy', 'limit']) c[m] = () => c;
  return c;
};
const serveWindows = (...windows: unknown[]) => {
  vi.mocked(db.select)
    .mockReturnValueOnce(chain([{ orgId: 'org-1', siteId: 'site-1' }]))
    .mockReturnValueOnce(chain([{ partnerId: 'ptr-1' }]))
    .mockReturnValueOnce(chain(windows));
};

const NOTHING_SUPPRESSED = {
  suppressAlerts: false, suppressPatching: false, suppressAutomations: false, suppressScripts: false,
};

beforeEach(() => {
  vi.mocked(db.select).mockReset();
  resolveConfig.mockReset().mockResolvedValue(null);
  isInWindow.mockReset();
});

describe('isDeviceInMaintenance: a standalone window suppresses nothing (#15483)', () => {
  it('reports the window as active, by name and use, with every suppress flag off', async () => {
    serveWindows(windowRow());
    expect(await isDeviceInMaintenance('dev-1')).toEqual({
      active: true,
      source: 'standalone',
      ...NOTHING_SUPPRESSED,
      standaloneWindows: [{
        id: 'win-1', name: 'Weekend installs', partnerId: null, startTime: START, endTime: END,
        target: { orgId: 'org-1', targetType: 'device', siteIds: null, groupIds: null, deviceIds: ['dev-1'] },
        usedFor: ['software_deployment_schedule', 'ai_agent_run_hold'],
      }],
    });
  });

  it('reports every open window, each with what can really use it', async () => {
    serveWindows(
      windowRow({ id: 'all', targetType: 'all', deviceIds: null }),
      windowRow({ id: 'all-old-site', targetType: 'all', deviceIds: null, siteIds: ['site-other'] }),
      windowRow({ id: 'site', targetType: 'site', deviceIds: null, siteIds: ['site-1'] }),
      windowRow({ id: 'group', targetType: 'group', deviceIds: null, groupIds: ['grp-stored'] }),
      windowRow({ id: 'admitted-group', targetType: 'group', deviceIds: null, groupIds: ['grp-admitted'] }),
      windowRow({ id: 'partner', orgId: null, partnerId: 'ptr-1' }),
      windowRow({ id: 'partner-all', orgId: null, partnerId: 'ptr-1', deviceIds: [] }),
      windowRow({ id: 'started', status: 'active' }),
    );
    const status = await isDeviceInMaintenance('dev-1');
    expect(status.standaloneWindows?.map((w) => [w.id, w.usedFor])).toEqual([
      // A window for all devices is not one the AI agents wait for.
      ['all', ['software_deployment_schedule']],
      // Nor is one whose left-over ids name another site.
      ['all-old-site', ['software_deployment_schedule']],
      ['site', ['software_deployment_schedule', 'ai_agent_run_hold']],
      // The agent check reads the device's stored groups.
      ['group', ['software_deployment_schedule', 'ai_agent_run_hold']],
      ['admitted-group', ['software_deployment_schedule']],
      // A deployment takes only a window of its own organization.
      ['partner', ['ai_agent_run_hold']],
      ['partner-all', []],
      // Both readers take only `scheduled` windows.
      ['started', []],
    ]);
  });

  it('keeps the exact answer of a policy window and does not read the standalone ones', async () => {
    resolveConfig.mockResolvedValue({ id: 'settings-1' });
    isInWindow.mockReturnValue({
      active: true, suppressAlerts: true, suppressPatching: false, suppressAutomations: true, suppressScripts: true,
      rebootIfPending: true, windowEndsAt: END,
    });
    expect(await isDeviceInMaintenance('dev-1')).toEqual({
      active: true, source: 'config_policy',
      suppressAlerts: true, suppressPatching: false, suppressAutomations: true, suppressScripts: true,
    });
    expect(db.select).not.toHaveBeenCalled();
  });

  it('a closed policy window lends none of its flags to an open standalone window', async () => {
    resolveConfig.mockResolvedValue({ id: 'settings-1' });
    isInWindow.mockReturnValue({ active: false, suppressAlerts: true });
    serveWindows(windowRow());
    expect(await isDeviceInMaintenance('dev-1')).toMatchObject({ active: true, source: 'standalone', ...NOTHING_SUPPRESSED });
  });

  it('answers none when no window is open', async () => {
    serveWindows();
    expect(await isDeviceInMaintenance('dev-1')).toEqual({ active: false, source: 'none', ...NOTHING_SUPPRESSED });
  });
});

describe('standaloneSuppressionWarnings', () => {
  it('names only the options that are on, and where suppression is configured', () => {
    const warnings = standaloneSuppressionWarnings({ suppressAlerts: true, suppressPatching: false, suppressAutomations: true, suppressScripts: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/suppressAlerts, suppressAutomations/);
    expect(warnings[0]).not.toMatch(/suppressPatching|suppressScripts/);
    expect(warnings[0]).toMatch(/no effect/);
    expect(warnings[0]).toMatch(/configuration policy/);
  });

  it('is empty when every option is off', () => {
    expect(standaloneSuppressionWarnings(NOTHING_SUPPRESSED)).toEqual([]);
  });
});
