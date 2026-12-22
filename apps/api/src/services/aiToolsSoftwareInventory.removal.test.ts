/**
 * #8959 W7: `manage_software_inventory` remove, stop_removal and
 * remove_preview. The handler calls the removal services the REST routes call
 * (services/softwareRemoval/*, services/softwareKeepRemoving.ts); these tests
 * pin what it hands them and how it surfaces their refusals. The services' own
 * rules (sites, organization, protected titles, skips) are tested with them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = '00000000-0000-4000-8000-0000000000c1';
const ORG_B = '00000000-0000-4000-8000-0000000000c2';
const SITE = '00000000-0000-4000-8000-0000000000a1';
const D1 = '00000000-0000-4000-8000-0000000000d1';
const D2 = '00000000-0000-4000-8000-0000000000d2';
const D3 = '00000000-0000-4000-8000-0000000000d3';
const RUN = '00000000-0000-4000-8000-0000000000e1';
const RUN_2 = '00000000-0000-4000-8000-0000000000e2';
const POLICY = '00000000-0000-4000-8000-0000000000f1';

function chain(rows: unknown[]): unknown {
  const proxy: unknown = new Proxy({}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => unknown) => resolve(rows);
      return () => proxy;
    },
  });
  return proxy;
}

const h = vi.hoisted(() => ({
  select: vi.fn(),
  audit: vi.fn(),
  preview: vi.fn(),
  createRuns: vi.fn(),
  stopRuns: vi.fn(),
  listRuns: vi.fn(),
  keep: vi.fn(),
  aiQueue: vi.fn(),
  managedOrgRefusal: vi.fn(),
}));

vi.mock('../db', () => ({
  db: { select: h.select },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  withDbAccessContext: (_c: unknown, fn: () => unknown) => fn(),
  hasDbAccessContext: () => true,
}));
vi.mock('./auditService', () => ({ createAuditLogAsync: h.audit, createAuditLog: h.audit }));
vi.mock('./softwareInventoryPolicy', () => ({
  approveInventorySoftware: vi.fn(),
  denyInventorySoftware: vi.fn(),
  clearInventorySoftware: vi.fn(),
  listInventory: vi.fn(),
  listInventoryDevices: vi.fn(),
  searchInventoryNames: vi.fn(),
}));
vi.mock('./softwareRemoval/preview', () => ({ buildRemovalPreview: h.preview }));
vi.mock('./softwareRemoval/run', () => ({ createRemovalRuns: h.createRuns }));
vi.mock('./softwareRemoval/stop', () => ({ stopRemovalRuns: h.stopRuns, listRemovalRuns: h.listRuns }));
vi.mock('./softwareKeepRemoving', () => ({ keepRemovingTitles: h.keep }));
vi.mock('./aiDispatch', () => ({ aiQueueCommandForExecution: h.aiQueue }));
vi.mock('./unassignedPool/protectedOrg', () => ({ managedOrgRefusal: h.managedOrgRefusal }));

import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { aiOriginAuditActor } from './aiOriginColumns';
import { registerSoftwareInventoryTools } from './aiToolsSoftwareInventory';

const tools = new Map<string, AiTool>();
registerSoftwareInventoryTools(tools);

const makeAuth = (over: Record<string, unknown> = {}) => ({
  principal: { kind: 'user_session' },
  user: { id: 'user-1', email: 'tech@example.test' },
  scope: 'organization',
  orgId: ORG,
  partnerId: null,
  accessibleOrgIds: [ORG],
  canAccessOrg: (id: string) => id === ORG,
  orgCondition: () => undefined,
  allowedSiteIds: undefined,
  allowedDeviceIds: undefined,
  token: { mfa: true, amr: ['pwd', 'mfa'] },
  aiOrigin: { kind: 'chat', sessionId: 'session-1' },
  ...over,
}) as unknown as AuthContext;
const siteRestricted = () => makeAuth({ allowedSiteIds: [SITE] });
const deviceBound = () => makeAuth({ allowedDeviceIds: [D1] });

const run = async (input: Record<string, unknown>, auth: AuthContext = makeAuth()) =>
  JSON.parse(await tools.get('manage_software_inventory')!.handler(input, auth)) as Record<string, unknown>;

const removeInput = (over: Record<string, unknown> = {}) => ({
  action: 'remove', orgId: ORG, softwareName: 'Zoom', vendor: 'Zoom Video', deviceIds: [D2, D1], ...over,
});

const createdRun = {
  runId: RUN, orgId: ORG, requested: 2, queued: 2, skipped: 0, skippedByReason: {}, failed: 0,
  commands: [
    { commandId: 'cmd-1', version: '6.0', payload: { name: 'Zoom' }, deviceId: D1, hostname: 'host-1' },
    { commandId: 'cmd-2', version: '6.0', payload: { name: 'Zoom' }, deviceId: D2, hostname: 'host-2' },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  h.select.mockImplementation(() => chain([{ id: 'user-1' }]));
  h.managedOrgRefusal.mockResolvedValue(null);
  h.createRuns.mockResolvedValue({ ok: true, runs: [createdRun], dropped: 0 });
});

describe('manage_software_inventory remove (#8959 W7)', () => {
  it('runs exactly the approved device ids, sorted, for the approved title in the approved organization', async () => {
    const out = await run(removeInput({ deviceIds: [D2, D1, D2] }));
    expect(h.createRuns).toHaveBeenCalledTimes(1);
    const params = h.createRuns.mock.calls[0]![0];
    expect(params.deviceIds).toEqual([D1, D2]);
    expect(params.title).toEqual({ name: 'Zoom', vendor: 'Zoom Video' });
    expect(params.userId).toBe('user-1');
    expect(params.keepRemoving).toBeUndefined();
    expect(params.scope.allowedSiteIds).toBeNull();
    expect(params.scope.orgCondition).toBeDefined();
    // The set is never re-resolved from a preview at release, so a device that gained the title since is not added.
    expect(h.preview).not.toHaveBeenCalled();
    expect(out).toMatchObject({ runs: [{ runId: RUN, orgId: ORG, queued: 2, skipped: 0, failed: 0 }], dropped: 0 });
  });

  it('passes the caller\'s site ceiling to the service, which decides', async () => {
    await run(removeInput(), siteRestricted());
    expect(h.createRuns.mock.calls[0]![0].scope.allowedSiteIds).toEqual([SITE]);
  });

  it('an AI-origin removal queues every uninstall through the AI lane, carrying the AI origin', async () => {
    const auth = makeAuth();
    await run(removeInput(), auth);
    const queue = h.createRuns.mock.calls[0]![0].queue as (...a: unknown[]) => Promise<unknown>;
    expect(typeof queue).toBe('function');
    h.aiQueue.mockResolvedValue({ command: { id: 'cmd-9' } });
    await queue(D1, 'software_uninstall', { name: 'Zoom' }, { userId: 'user-1', preferHeartbeat: false });
    expect(h.aiQueue).toHaveBeenCalledWith(auth, 'manage_software_inventory', D1, 'software_uninstall', { name: 'Zoom' }, { userId: 'user-1', preferHeartbeat: false });
  });

  it('audits the run and each queued uninstall with the AI origin', async () => {
    const auth = makeAuth();
    await run(removeInput(), auth);
    const actor = aiOriginAuditActor(auth.aiOrigin!, { agentActorId: 'user-1', humanActorId: 'user-1' });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, action: 'software_inventory.remove', resourceType: 'software_removal_run', resourceId: RUN,
      initiatedBy: actor.initiatedBy,
      details: expect.objectContaining({ softwareName: 'Zoom', vendor: 'Zoom Video', keepRemoving: false, runId: RUN, ...actor.originDetails }),
    }));
    const commandAudits = h.audit.mock.calls.filter(([e]) => e.action === 'device.software.uninstall.queue');
    expect(commandAudits.map(([e]) => e.resourceId).sort()).toEqual([D1, D2]);
    expect(commandAudits[0]![0].details).toMatchObject({ removalRunId: RUN, ...actor.originDetails });
  });

  it('refuses the Breeze agent and Breeze Assist with the route\'s code, before any service call', async () => {
    for (const softwareName of ['Breeze Agent', 'Breeze Assist']) {
      expect((await run(removeInput({ softwareName }))).code, softwareName).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    }
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('refuses a protected title with keepRemoving before arming anything', async () => {
    expect((await run(removeInput({ softwareName: 'Breeze Agent', keepRemoving: true }))).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(h.keep).not.toHaveBeenCalled();
    expect(h.managedOrgRefusal).not.toHaveBeenCalled();
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('a failure part-way through is thrown, not turned into an answer, so the call\'s transaction rolls back', async () => {
    h.createRuns.mockRejectedValueOnce(new Error('queue exploded'));
    await expect(tools.get('manage_software_inventory')!.handler(removeInput(), makeAuth())).rejects.toThrow('queue exploded');
  });

  it('says so when no uninstall could be queued on any device', async () => {
    h.createRuns.mockResolvedValueOnce({ ok: true, runs: [{ ...createdRun, queued: 0, failed: 2, commands: [] }], dropped: 0 });
    const out = await run(removeInput());
    expect(out.code).toBe('FAILED');
    expect(out.error).toEqual(expect.stringContaining('No uninstall could be queued'));
    expect(out.runs).toEqual([{ runId: RUN, orgId: ORG, queued: 0, skipped: 0, failed: 2 }]);
  });

  it('needs the organization, the title and at least one device id', async () => {
    for (const over of [{ orgId: undefined }, { softwareName: undefined }, { deviceIds: undefined }, { deviceIds: [] }]) {
      expect((await run(removeInput(over))).code, JSON.stringify(over)).toBe('VALIDATION_ERROR');
    }
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('refuses an organization outside the caller\'s reach', async () => {
    expect((await run(removeInput({ orgId: ORG_B }))).code).toBe('VALIDATION_ERROR');
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('refuses a device-bound session, a session without MFA and a session with no AI origin', async () => {
    expect((await run(removeInput(), deviceBound())).code).toBe('ACCESS_DENIED');
    expect((await run(removeInput(), makeAuth({ token: {} }))).code).toBe('MFA_REQUIRED');
    expect((await run(removeInput(), makeAuth({ aiOrigin: undefined }))).code).toBe('ACCESS_DENIED');
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('refuses a caller that is not a person (no users row): the run records who asked for it', async () => {
    h.select.mockImplementation(() => chain([]));
    expect((await run(removeInput())).code).toBe('ACCESS_DENIED');
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('surfaces the service refusals with their codes', async () => {
    h.createRuns.mockResolvedValueOnce({ ok: false, reason: 'outside_sites' });
    expect((await run(removeInput())).code).toBe('SOFTWARE_REMOVAL_OUTSIDE_SITES');
    h.createRuns.mockResolvedValueOnce({ ok: false, reason: 'nothing_to_remove' });
    expect((await run(removeInput())).code).toBe('SOFTWARE_REMOVAL_NOTHING_TO_REMOVE');
  });
});

describe('manage_software_inventory remove with keepRemoving (#8959 W7)', () => {
  it('arms keep removing on the organization\'s Default Blocklist through keepRemovingTitles, then queues', async () => {
    h.keep.mockResolvedValue({ ok: true, result: { policyId: POLICY, titles: [] }, extras: {} });
    h.createRuns.mockImplementation(async (params: { keepRemoving: () => Promise<{ ok: boolean; policyId?: string }> }) => {
      const armed = await params.keepRemoving();
      expect(armed).toMatchObject({ ok: true, policyId: POLICY });
      return { ok: true, runs: [createdRun], dropped: 0, keepRemoving: { policyId: POLICY } };
    });
    const out = await run(removeInput({ keepRemoving: true }));
    expect(h.keep).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, titles: [{ name: 'Zoom', vendor: 'Zoom Video' }], actorUserId: 'user-1',
    }));
    expect(out).toMatchObject({ keepRemoving: { policyId: POLICY } });
  });

  it('is refused to a site-restricted session before anything is written', async () => {
    expect((await run(removeInput({ keepRemoving: true }), siteRestricted())).code).toBe('ACCESS_DENIED');
    expect(h.createRuns).not.toHaveBeenCalled();
    expect(h.keep).not.toHaveBeenCalled();
  });

  it('is refused in a Breeze-managed organization', async () => {
    h.managedOrgRefusal.mockResolvedValue({ error: 'managed by Breeze', code: 'ORG_PROTECTED' });
    expect((await run(removeInput({ keepRemoving: true }))).code).toBe('ORG_PROTECTED');
    expect(h.createRuns).not.toHaveBeenCalled();
  });

  it('a policy that changed under the write is a normal refusal with its code, not a failure', async () => {
    h.keep.mockResolvedValue({ ok: false, status: 409, body: { error: 'This policy changed while you were editing it. Reload and try again.', code: 'SOFTWARE_POLICY_CHANGED' } });
    h.createRuns.mockImplementation(async (params: { keepRemoving: () => Promise<{ ok: false; status: number; body: Record<string, unknown> }> }) => {
      const armed = await params.keepRemoving();
      return { ok: false, reason: 'keep_removing_refused', refusal: { status: armed.status, body: armed.body } };
    });
    const out = await run(removeInput({ keepRemoving: true }));
    expect(out).toEqual({ error: 'This policy changed while you were editing it. Reload and try again.', code: 'SOFTWARE_POLICY_CHANGED' });
  });

  it('a refusal without a code keeps the HTTP class', async () => {
    h.keep.mockResolvedValue({ ok: false, status: 403, body: { error: 'nope' } });
    h.createRuns.mockImplementation(async (params: { keepRemoving: () => Promise<{ ok: false; status: number; body: Record<string, unknown> }> }) => {
      const armed = await params.keepRemoving();
      return { ok: false, reason: 'keep_removing_refused', refusal: { status: armed.status, body: armed.body } };
    });
    expect(await run(removeInput({ keepRemoving: true }))).toEqual({ error: 'nope', code: 'ACCESS_DENIED' });
  });
});

describe('manage_software_inventory stop_removal is Stop removal, not Stop removing (#14790)', () => {
  const definition = () => tools.get('manage_software_inventory')!.definition;

  it('the action is stop_removal; the old name is gone', async () => {
    const actionEnum = (definition().input_schema.properties as Record<string, { enum?: string[] }>).action!.enum!;
    expect(actionEnum).toContain('stop_removal');
    expect(actionEnum).not.toContain('stop_removing');
    expect(await run({ action: 'stop_removing', orgId: ORG, softwareName: 'Zoom' })).toMatchObject({ error: 'Unknown action: stop_removing' });
    expect(h.listRuns).not.toHaveBeenCalled();
  });

  it('the description says stop_removal does not end keep removing and clear does', () => {
    const text = definition().description;
    expect(text).toMatch(/stop_removal \(stop removals not finished; does not end keep removing\)/);
    expect(text).toMatch(/clear ends keep removing/);
  });
});

describe('manage_software_inventory stop_removal (#8959 W7)', () => {
  const runSummary = (id: string, status: string) => ({ id, orgId: ORG, softwareName: 'Zoom', vendor: null, status });

  it('stops the title\'s running removals in the organization through stopRemovalRuns', async () => {
    h.listRuns.mockResolvedValue([runSummary(RUN, 'running'), runSummary(RUN_2, 'completed')]);
    h.stopRuns.mockResolvedValue({ ok: true, runs: [{ runId: RUN, orgId: ORG, softwareName: 'Zoom', cancelled: 3, stopped: true }] });
    const out = await run({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' }, siteRestricted());
    expect(h.listRuns).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, title: { name: 'Zoom' }, allowedSiteIds: [SITE], status: 'running' }));
    expect(h.stopRuns).toHaveBeenCalledWith(expect.objectContaining({ runIds: [RUN], allowedSiteIds: [SITE], userId: 'user-1' }));
    expect(out).toEqual({ runs: [{ runId: RUN, cancelled: 3, stopped: true }] });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'software_inventory.remove.stop', resourceId: RUN }));
  });

  it('with nothing running, stops nothing and says so', async () => {
    h.listRuns.mockResolvedValue([runSummary(RUN_2, 'completed')]);
    const out = await run({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' });
    expect(h.stopRuns).not.toHaveBeenCalled();
    expect(out).toMatchObject({ runs: [] });
  });

  it('a failure part-way through a stop is thrown, so nothing half-stopped commits', async () => {
    h.listRuns.mockResolvedValue([runSummary(RUN, 'running')]);
    h.stopRuns.mockRejectedValueOnce(new Error('lock timeout'));
    await expect(tools.get('manage_software_inventory')!.handler({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' }, makeAuth())).rejects.toThrow('lock timeout');
  });

  it('surfaces the service refusals with their codes', async () => {
    h.listRuns.mockResolvedValue([runSummary(RUN, 'running')]);
    h.stopRuns.mockResolvedValueOnce({ ok: false, reason: 'not_found' });
    expect((await run({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' })).code).toBe('SOFTWARE_REMOVAL_RUN_NOT_FOUND');
    h.stopRuns.mockResolvedValueOnce({ ok: false, reason: 'outside_sites' });
    expect((await run({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' })).code).toBe('SOFTWARE_REMOVAL_OUTSIDE_SITES');
  });

  it('needs MFA and refuses a device-bound session', async () => {
    expect((await run({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' }, makeAuth({ token: {} }))).code).toBe('MFA_REQUIRED');
    expect((await run({ action: 'stop_removal', orgId: ORG, softwareName: 'Zoom' }, deviceBound())).code).toBe('ACCESS_DENIED');
    expect(h.listRuns).not.toHaveBeenCalled();
  });
});

describe('manage_software_inventory remove_preview (#8959 W7)', () => {
  it('builds the removal preview for the title in the organization, within the caller\'s sites', async () => {
    h.preview.mockResolvedValue({ orgs: [{ orgId: ORG, deviceIds: [D1, D3] }], totalDevices: 2, capped: false });
    const out = await run({ action: 'remove_preview', orgId: ORG, softwareName: 'Zoom' }, siteRestricted());
    const params = h.preview.mock.calls[0]![0];
    expect(params.title).toEqual({ name: 'Zoom' });
    expect(params.orgId).toBe(ORG);
    expect(params.scope.allowedSiteIds).toEqual([SITE]);
    expect(out).toMatchObject({ totalDevices: 2, orgs: [{ deviceIds: [D1, D3] }] });
  });

  it('is refused to a device-bound session', async () => {
    expect((await run({ action: 'remove_preview', orgId: ORG, softwareName: 'Zoom' }, deviceBound())).code).toBe('ACCESS_DENIED');
    expect(h.preview).not.toHaveBeenCalled();
  });
});
