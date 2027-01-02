/** manage_deployments start and resume: the same access checks as before, then an honest refusal, and nothing written. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', async (importOriginal) => ({
  ...await importOriginal<typeof import('../db')>(),
  hasDbAccessContext: vi.fn(() => false),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));

import { db, withDbAccessContext } from '../db';
import type { AuthContext } from '../middleware/auth';
import { registerFleetTools } from './aiToolsFleet';
import { compactToolResultForChat } from './aiToolOutput';
import type { AiTool } from './aiTools';
import { DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE, DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE } from './deploymentSending';

const registry = new Map<string, AiTool>();
registerFleetTools(registry);
const tool = registry.get('manage_deployments')!;
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const auth = (over: Record<string, unknown> = {}) => ({
  principal: { kind: 'user_session' },
  user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
  token: { mfa: true }, partnerId: null, orgId: 'org-1', scope: 'organization',
  accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true, canAccessSite: () => true,
  ...over,
} as unknown as AuthContext);

function stored(rows: unknown[], members: unknown[] = []) {
  vi.mocked(db.select)
    .mockReturnValueOnce({ from: () => ({ where: () => ({ limit: async () => rows }) }) } as any)
    .mockReturnValueOnce({ from: () => ({ leftJoin: () => ({ where: async () => members }) }) } as any);
}
const run = async (input: Record<string, unknown>, as = auth()) => JSON.parse(await tool.handler({ deploymentId: ID, ...input }, as));
const precheck = (input: Record<string, unknown>, as = auth()) => tool.precheckBeforeFiling!({ deploymentId: ID, ...input }, as);

function expectNoWrites() {
  expect(db.insert).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
  expect(db.delete).not.toHaveBeenCalled();
}

const CASES = ['start', 'resume'].flatMap((action) => ['draft', 'pending', 'running', 'paused'].map((status) => [action, status]));
// Partner scope with a site list: past the organization-wide gate, so only the member check can refuse it.
const siteLimited = () => auth({ scope: 'partner', allowedSiteIds: ['site-1'], canAccessSite: (s: string) => s === 'site-1' });
const OUT_OF_SITE = [{ deploymentId: ID, deviceId: 'd-out', siteId: 'site-2' }];
const NO_MFA = { token: { mfa: false } };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.select).mockReset();
});

describe('manage_deployments start and resume', () => {
  it.each(CASES)('%s on a %s deployment answers the refusal with its code and writes nothing', async (action, status) => {
    stored([{ id: ID, name: 'D', status }]);
    expect(await run({ action })).toEqual({
      error: DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE, code: DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE,
    });
    expectNoWrites();
  });

  it.each(['start', 'resume'])('%s: the access checks still answer first', async (action) => {
    expect((await run({ action, deploymentId: undefined })).error).toBe('deploymentId is required');
    expect((await run({ action }, auth({ allowedSiteIds: ['site-1'] }))).error).toMatch(/cannot modify organization-wide settings/);
    expect(db.select).not.toHaveBeenCalled();
    stored([]);
    expect(await run({ action })).toEqual({ error: 'Deployment not found or access denied' });
    vi.mocked(db.select).mockReset();
    stored([{ id: ID, name: 'D', status: 'draft' }], OUT_OF_SITE);
    expect(await run({ action }, siteLimited())).toEqual({ error: 'Deployment not found or access denied' });
    expectNoWrites();
  });

  it('resume still asks for MFA first', async () => {
    expect((await run({ action: 'resume' }, auth(NO_MFA))).code).toBe('MFA_REQUIRED');
    expect(db.select).not.toHaveBeenCalled();
  });

  it('pause and cancel still work', async () => {
    vi.mocked(db.update).mockReturnValue({ set: () => ({ where: async () => undefined }) } as any);
    stored([{ id: ID, name: 'D', status: 'running' }]);
    expect((await run({ action: 'pause' })).success).toBe(true);
    vi.mocked(db.select).mockReset();
    stored([{ id: ID, name: 'D', status: 'pending' }]);
    expect((await run({ action: 'cancel' })).success).toBe(true);
  });

  it('the description says so, and the action names stay', () => {
    expect(tool.definition.description).toMatch(/start and resume are not available/i);
    expect((tool.definition.input_schema.properties as any).action.enum).toEqual(expect.arrayContaining(['start', 'resume']));
  });
});

describe('manage_deployments start and resume before a person is asked to approve', () => {
  it.each(CASES)('%s on a %s deployment is refused with the code and the message, uncut', async (action, status) => {
    stored([{ id: ID, name: 'D', status }]);
    const verdict = await precheck({ action });
    const error = `${DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE}: ${DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE}`;
    expect(verdict).toEqual({ ok: false, error });
    expect(JSON.parse(compactToolResultForChat('manage_deployments', JSON.stringify({ error }))).error).toBe(error);
    // No context is held when the gate asks, so the read opens the caller's own.
    expect(withDbAccessContext).toHaveBeenCalledTimes(1);
    expectNoWrites();
  });

  it.each(['start', 'resume'])('%s: gives the answer the handler gives when an access check refuses', async (action) => {
    stored([]);
    expect(await precheck({ action })).toEqual({ ok: false, error: 'Deployment not found or access denied' });
    vi.mocked(db.select).mockReset();
    stored([{ id: ID, name: 'D', status: 'draft' }], OUT_OF_SITE);
    expect(await precheck({ action }, siteLimited())).toEqual({ ok: false, error: 'Deployment not found or access denied' });
    expect(await precheck({ action }, auth({ allowedSiteIds: [] }))).toEqual({
      ok: false, error: expect.stringMatching(/cannot modify organization-wide settings/),
    });
  });

  it.each(['list', 'get', 'device_status', 'create', 'pause', 'cancel'])('has no opinion on %s', async (action) => {
    expect(await precheck({ action })).toEqual({ ok: true });
    expect(db.select).not.toHaveBeenCalled();
  });
});
