import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * #12956 W02 (R2, R3): `manage_services` reports its device command to the
 * intent release worker through `context.reportDeviceCommand`. The report's
 * status is the AGENT's answer when there is one: for a row parked after the
 * agent's result could not be recorded, the stored status is the server's
 * `result_processing_failed` marker, and `agentStatus` carries what the agent
 * said. `status` itself is unchanged for every other caller.
 */

const mocks = vi.hoisted(() => ({
  aiExecuteCommand: vi.fn(),
}));

vi.mock('../db', () => ({
  hasDbAccessContext: vi.fn(() => true),
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn() },
}));
vi.mock('./aiDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aiDispatch')>();
  return { ...actual, aiExecuteCommand: mocks.aiExecuteCommand };
});

import { db } from '../db';
import { registerScriptTools } from './aiToolsScripts';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';

function manageServices(): AiTool {
  const map = new Map<string, AiTool>();
  registerScriptTools(map);
  return map.get('manage_services')!;
}

function makeAuth(): AuthContext {
  return {
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: {} as any,
    partnerId: null,
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
    canAccessSite: () => true,
  } as unknown as AuthContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  (db.select as ReturnType<typeof vi.fn>).mockReturnValue({
    from: () => ({
      where: () => ({
        limit: () => Promise.resolve([
          { id: DEVICE_ID, hostname: 'dev1', siteId: null, status: 'online', orgId: 'org-1' },
        ]),
      }),
    }),
  });
});

describe('manage_services reports the agent\'s own answer (#12956 W02)', () => {
  it.each(['failed', 'completed'] as const)(
    'a parked row whose agent said %s reports agent_result with that status',
    async (agentStatus) => {
      mocks.aiExecuteCommand.mockResolvedValue({
        status: 'result_processing_failed',
        agentStatus,
        provenance: 'agent_result',
        commandId: 'cmd-1',
      });
      const report = vi.fn();
      await manageServices().handler(
        { deviceId: DEVICE_ID, action: 'restart', serviceName: 'Spooler' },
        makeAuth(),
        { reportDeviceCommand: report } as any,
      );
      expect(report).toHaveBeenCalledWith({ provenance: 'agent_result', status: agentStatus, commandId: 'cmd-1' });
    },
  );

  it('an accepted result reports its stored status', async () => {
    mocks.aiExecuteCommand.mockResolvedValue({ status: 'failed', stderr: 'access denied', provenance: 'agent_result', commandId: 'cmd-2' });
    const report = vi.fn();
    await manageServices().handler(
      { deviceId: DEVICE_ID, action: 'restart', serviceName: 'Spooler' },
      makeAuth(),
      { reportDeviceCommand: report } as any,
    );
    expect(report).toHaveBeenCalledWith({ provenance: 'agent_result', status: 'failed', commandId: 'cmd-2' });
  });
});
