/**
 * #15501: apply_cis_remediation refuses `rollback`, because the agent would
 * apply the fix again. Handler, pre-filing hook, and what the tool offers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = vi.hoisted(() => ({ open: false, opened: 0 }));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  runAfterDbContextCommit: vi.fn((_label: string, fn: () => unknown) => { void fn(); }),
  hasDbAccessContext: vi.fn(() => ctx.open),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => {
    ctx.opened += 1;
    return fn();
  }),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../jobs/cisJobs', () => ({ scheduleCisRemediationWithResult: vi.fn() }));
vi.mock('./cisHardening', () => ({ extractFailedCheckIds: vi.fn(() => new Set(['1.1.1'])) }));

import { db } from '../db';
import { scheduleCisRemediationWithResult } from '../jobs/cisJobs';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerCisBenchmarkTools } from './aiToolsCisBenchmark';
import { CIS_ROLLBACK_NOT_AVAILABLE_CODE, CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE } from './cisRollback';

const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const DEVICE = { id: DEVICE_ID, orgId: 'org-1', siteId: 'site-1', osType: 'windows', status: 'online' };
const RESULT = { id: 'result-1', baselineId: 'baseline-1', findings: [] };
const BASELINE = { id: 'baseline-1', name: 'L1', orgId: 'org-1', partnerId: null, osType: 'windows' };

const mockDb = db as unknown as Record<'select' | 'insert' | 'update', ReturnType<typeof vi.fn>>;

function chain(result: unknown): any {
  const p: any = Promise.resolve(result);
  for (const m of ['from', 'where', 'orderBy', 'limit', 'values', 'returning', 'set']) p[m] = () => p;
  return p;
}

function tool(): AiTool {
  const reg = new Map<string, AiTool>();
  registerCisBenchmarkTools(reg);
  return reg.get('apply_cis_remediation')!;
}

function auth(allowedSiteIds?: string[]): AuthContext {
  return {
    user: { id: 'u1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    token: {} as any, partnerId: null, orgId: 'org-1', scope: 'organization',
    accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true,
    allowedSiteIds, canAccessSite: (s: string | null | undefined) => (!allowedSiteIds ? true : !!s && allowedSiteIds.includes(s)),
  } as unknown as AuthContext;
}

/** Everything an `apply` needs to succeed, so a refusal is the only thing that can stop the call. */
function arrangeApply() {
  mockDb.select
    .mockReturnValueOnce(chain([DEVICE]))
    .mockReturnValueOnce(chain([RESULT]))
    .mockReturnValueOnce(chain([BASELINE]));
  mockDb.insert.mockReturnValue(chain([{ id: 'action-1', checkId: '1.1.1' }]));
  vi.mocked(scheduleCisRemediationWithResult).mockResolvedValue({ queuedActionIds: ['action-1'], failedActionIds: [] });
}

const input = (action?: unknown) => ({ deviceId: DEVICE_ID, checkIds: ['1.1.1'], ...(action === undefined ? {} : { action }) });

beforeEach(() => {
  vi.resetAllMocks();
  ctx.open = false;
  ctx.opened = 0;
});

describe('apply_cis_remediation handler', () => {
  it('refuses rollback with the shared code and message, and writes and queues nothing', async () => {
    arrangeApply();
    const out = JSON.parse(await tool().handler(input('rollback'), auth()));
    expect(out).toEqual({ error: CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE, code: CIS_ROLLBACK_NOT_AVAILABLE_CODE });
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.update).not.toHaveBeenCalled();
    expect(scheduleCisRemediationWithResult).not.toHaveBeenCalled();
  });

  it.each([['apply'], [undefined]])('still queues for action %s', async (action) => {
    arrangeApply();
    const out = JSON.parse(await tool().handler(input(action), auth()));
    expect(out.queued).toBe(1);
    expect(mockDb.insert).toHaveBeenCalledTimes(1);
    expect(scheduleCisRemediationWithResult).toHaveBeenCalledTimes(1);
  });

  it('never turns an action it does not know into an apply', async () => {
    arrangeApply();
    const out = JSON.parse(await tool().handler(input('Rollback'), auth()));
    expect(out.error).toEqual(expect.any(String));
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('refuses it for an agent approval released as its approver', async () => {
    arrangeApply();
    const release = { approverRelease: { approverUserId: 'u1' } } as Parameters<AiTool['handler']>[2];
    expect(JSON.parse(await tool().handler(input('rollback'), auth(), release)).code).toBe(CIS_ROLLBACK_NOT_AVAILABLE_CODE);
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it('answers the device access refusal first', async () => {
    arrangeApply();
    const out = JSON.parse(await tool().handler(input('rollback'), auth(['site-other'])));
    expect(out).toEqual({ error: 'Device not found or access denied' });
  });
});

describe('apply_cis_remediation precheckBeforeFiling', () => {
  const precheck = (action: unknown, as = auth()) => tool().precheckBeforeFiling!(input(action), as);

  it('refuses rollback before a person is asked, after the device access check in its own DB context', async () => {
    mockDb.select.mockReturnValueOnce(chain([DEVICE]));
    expect(await precheck('rollback')).toEqual({
      ok: false,
      error: `${CIS_ROLLBACK_NOT_AVAILABLE_CODE}: ${CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE}`,
    });
    expect(mockDb.select).toHaveBeenCalledTimes(1);
    expect(ctx.opened).toBe(1);
  });

  it('answers the access refusal for a device the caller cannot reach', async () => {
    mockDb.select.mockReturnValueOnce(chain([DEVICE]));
    expect(await precheck('rollback', auth(['site-other']))).toEqual({ ok: false, error: 'Device not found or access denied' });
  });

  it.each([['apply'], [undefined]])('has no opinion on action %s and reads nothing', async (action) => {
    expect(await precheck(action)).toEqual({ ok: true });
    expect(mockDb.select).not.toHaveBeenCalled();
  });
});

describe('apply_cis_remediation is not offered with a rollback', () => {
  it('description, search hint and input schema name only apply', () => {
    const t = tool();
    expect(JSON.stringify([t.definition, t.searchHint])).not.toMatch(/roll\s?-?back/i);
    const props = (t.definition.input_schema as { properties: Record<string, { enum?: string[] }> }).properties;
    expect(props.action!.enum).toEqual(['apply']);
  });
});
