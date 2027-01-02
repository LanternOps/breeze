import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthContext } from '../../middleware/auth';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { FlowValidationResult } from '@breeze/shared';

// ── programmable drizzle fake: one queue per builder kind ───────────────────
const { queues, calls } = vi.hoisted(() => ({
  queues: { select: [] as unknown[], insert: [] as unknown[], update: [] as unknown[], execute: [] as unknown[] },
  calls: [] as Array<{ kind: string; ops: Array<{ op: string; args: unknown[] }> }>,
}));

vi.mock('../../db', () => {
  function chain(kind: 'select' | 'insert' | 'update') {
    const rec = { kind, ops: [] as Array<{ op: string; args: unknown[] }> };
    calls.push(rec);
    const proxy: unknown = new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then') {
          const value = queues[kind].shift();
          return (res: (v: unknown) => void, rej: (e: unknown) => void) =>
            (value instanceof Error ? Promise.reject(value) : Promise.resolve(value ?? [])).then(res, rej);
        }
        return (...args: unknown[]) => {
          rec.ops.push({ op: String(prop), args });
          return proxy;
        };
      },
    });
    return proxy;
  }
  return {
    db: {
      select: () => chain('select'),
      insert: () => chain('insert'),
      update: () => chain('update'),
      execute: (q: unknown) => {
        calls.push({ kind: 'execute', ops: [{ op: 'execute', args: [q] }] });
        return Promise.resolve(queues.execute.shift() ?? []);
      },
    },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withDbTransaction: (fn: () => Promise<unknown>) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});

vi.mock('../flowValidator', async (importOriginal) => {
  const { flowPreApprovalBindingSchema, FlowStepPinError } = await importOriginal<typeof import('../flowValidator')>();
  return { validateFlowDocument: vi.fn(), stepPinsFor: vi.fn(), flowPreApprovalBindingSchema, FlowStepPinError };
});
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('./preApproval', () => ({ assessPreApprovals: vi.fn() }));
vi.mock('./owner', () => ({ resolveFlowOwnerForCaller: vi.fn() }));
vi.mock('./repository', () => ({ takenFlowSlugs: vi.fn(), ownerForFlowRow: vi.fn() }));
vi.mock('../auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: () => ({}) }));
vi.mock('./budgets', () => ({ readFlowUsage: vi.fn() }));
vi.mock('./conversion/ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./conversion/ledger')>()),
  resetShadowIfChanged: vi.fn(async () => false),
  shadowPlaceholderAllowance: vi.fn(async () => new Set<string>()),
  convertedFromForFlow: vi.fn(async () => null),
}));
vi.mock('./flowLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./flowLimits')>()),
  resolveFlowLimits: vi.fn(),
}));

import { FlowStepPinError, stepPinsFor, validateFlowDocument } from '../flowValidator';
import { captureException } from '../sentry';
import { assessPreApprovals } from './preApproval';
import { resolveFlowOwnerForCaller } from './owner';
import { ownerForFlowRow, takenFlowSlugs } from './repository';
import { writeAuditEvent } from '../auditEvents';
import { assertFlowSlugAvailable, getFlow, listFlows, saveDraftFlow } from './service';
import { readFlowUsage } from './budgets';
import { computeFlowLimits, resolveFlowLimits } from './flowLimits';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../partnerWideAccess';
import { convertedFromForFlow, resetShadowIfChanged, shadowPlaceholderAllowance } from './conversion/ledger';
import { generatedScriptPlaceholderId } from './conversion/convertAutomation';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const FLOW_ID = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';

const DOC = { version: 1, name: 'Disk Cleanup', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'a', tool: 'wait', input: { minutes: 1 }, approval: 'default', onFailure: 'stop', timeoutSec: 300 }] };
const VALID: FlowValidationResult & { document: typeof DOC } = {
  valid: true, effectiveTier: 1, steps: [{ id: 'a', tool: 'wait', source: 'builtin', tier: 1, approval: 'default' }], issues: [], document: DOC,
};

function row(over: Record<string, unknown> = {}) {
  return {
    id: FLOW_ID, orgId: ORG, partnerId: null, slug: 'disk_cleanup', name: 'Disk Cleanup', description: null,
    definition: DOC, definitionVersion: 1, effectiveTier: 1, status: 'draft', pausedReason: null,
    enabledByUserId: null, enabledAt: null, createdByUserId: USER, aiSessionId: null, managedByAgentId: null,
    createdAt: new Date('2026-10-20T00:00:00Z'), updatedAt: new Date('2026-10-20T00:00:00Z'), ...over,
  };
}

function auth(over: Partial<AuthContext> = {}): AuthContext {
  return {
    scope: 'organization', orgId: ORG, partnerId: PARTNER, partnerOrgAccess: null, accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG, user: { id: USER, email: 'u@example.com' }, ...over,
  } as unknown as AuthContext;
}

const partnerAuth = (orgAccess: 'all' | 'selected') =>
  auth({ scope: 'partner', orgId: null, partnerOrgAccess: orgAccess, accessibleOrgIds: [ORG] } as Partial<AuthContext>);

const callsOf = (kind: string) => calls.filter((c) => c.kind === kind);

/** The bound values (drizzle Param objects) inside a where clause — what a CAS predicate actually compares against. */
function paramValues(v: unknown, seen = new WeakSet<object>(), out: unknown[] = []): unknown[] {
  if (!v || typeof v !== 'object' || seen.has(v as object)) return out;
  seen.add(v as object);
  if ((v as { constructor?: { name?: string } }).constructor?.name === 'Param') {
    out.push((v as { value: unknown }).value);
    return out;
  }
  for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) paramValues(child, seen, out);
  return out;
}
const whereValues = (rec: { ops: Array<{ op: string; args: unknown[] }> }) => paramValues(rec.ops.find((o) => o.op === 'where')!.args[0]).flat();


beforeEach(() => {
  for (const q of Object.values(queues)) q.length = 0;
  calls.length = 0;
  vi.mocked(validateFlowDocument).mockReset().mockResolvedValue(VALID as never);
  vi.mocked(resolveFlowOwnerForCaller).mockReset().mockResolvedValue({ owner: { orgId: ORG, partnerId: PARTNER } });
  vi.mocked(takenFlowSlugs).mockReset().mockResolvedValue(new Set());
  vi.mocked(ownerForFlowRow).mockReset().mockResolvedValue({ orgId: ORG, partnerId: PARTNER });
  vi.mocked(writeAuditEvent).mockReset();
  vi.mocked(stepPinsFor).mockReset().mockResolvedValue([]);
  vi.mocked(assessPreApprovals).mockReset().mockResolvedValue({ eligibility: {}, bindings: {} });
});

describe('saveDraftFlow — create', () => {
  it('denies a partner-wide create without canManagePartnerWidePolicies', async () => {
    vi.mocked(resolveFlowOwnerForCaller).mockResolvedValue({ owner: { orgId: null, partnerId: PARTNER } });
    const r = await saveDraftFlow(partnerAuth('selected'), { document: DOC, ownerScope: 'partner' });
    expect(r).toEqual({ saved: false, error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(callsOf('insert')).toHaveLength(0);
  });

  it('returns the owner error and writes nothing', async () => {
    vi.mocked(resolveFlowOwnerForCaller).mockResolvedValue({ error: 'Cannot access another organization' });
    const r = await saveDraftFlow(auth(), { document: DOC, orgId: PARTNER });
    expect(r).toEqual({ saved: false, error: 'Cannot access another organization' });
    expect(validateFlowDocument).not.toHaveBeenCalled();
  });

  it('org create inserts under the resolved org with partner_id NULL, slug from the name', async () => {
    queues.insert.push([row()]);
    const r = await saveDraftFlow(auth(), { document: DOC });
    expect(r.saved).toBe(true);
    const values = callsOf('insert')[0]!.ops.find((o) => o.op === 'values')!.args[0] as Record<string, unknown>;
    expect(values).toMatchObject({ orgId: ORG, partnerId: null, slug: 'disk_cleanup', status: 'draft', effectiveTier: 1, createdByUserId: USER, definitionVersion: 1 });
    expect(values.aiSessionId).toBeUndefined();
    expect(validateFlowDocument).toHaveBeenCalledWith(DOC, { owner: { orgId: ORG, partnerId: PARTNER } });
  });

  it('invalid document ⇒ saved:false with the validation, and no insert', async () => {
    const invalid = { valid: false, effectiveTier: null, steps: [], issues: [{ code: 'tool_not_found', severity: 'error', message: 'x' }] };
    vi.mocked(validateFlowDocument).mockResolvedValue(invalid as never);
    const r = await saveDraftFlow(auth(), { document: DOC });
    expect(r).toEqual({ saved: false, validation: invalid });
    expect(callsOf('insert')).toHaveLength(0);
    expect(callsOf('execute')).toHaveLength(0);
  });

  it('slug collision ⇒ _2 (then _3)', async () => {
    vi.mocked(takenFlowSlugs).mockResolvedValue(new Set(['disk_cleanup', 'disk_cleanup_2']));
    queues.insert.push([row({ slug: 'disk_cleanup_3' })]);
    await saveDraftFlow(auth(), { document: DOC });
    const values = callsOf('insert')[0]!.ops.find((o) => o.op === 'values')!.args[0] as Record<string, unknown>;
    expect(values.slug).toBe('disk_cleanup_3');
  });

  it('checks both directions: an org owner and a partner owner both consult takenFlowSlugs for their owner', async () => {
    queues.insert.push([row()]);
    await saveDraftFlow(auth(), { document: DOC });
    expect(takenFlowSlugs).toHaveBeenLastCalledWith({ orgId: ORG, partnerId: PARTNER }, 'disk_cleanup');
    vi.mocked(resolveFlowOwnerForCaller).mockResolvedValue({ owner: { orgId: null, partnerId: PARTNER } });
    queues.insert.push([row({ orgId: null, partnerId: PARTNER })]);
    await saveDraftFlow(partnerAuth('all'), { document: DOC, ownerScope: 'partner' });
    expect(takenFlowSlugs).toHaveBeenLastCalledWith({ orgId: null, partnerId: PARTNER }, 'disk_cleanup');
  });

  it('takes the per-partner advisory lock before the collision lookup', async () => {
    const order: string[] = [];
    vi.mocked(takenFlowSlugs).mockImplementation(async () => {
      order.push(`lookup-after-${callsOf('execute').length}-locks`);
      return new Set();
    });
    queues.insert.push([row()]);
    await saveDraftFlow(auth(), { document: DOC });
    expect(order).toEqual(['lookup-after-1-locks']);
    const lock = callsOf('execute')[0]!.ops[0]!.args[0] as { queryChunks?: unknown[] };
    expect(JSON.stringify(lock)).toMatch(/pg_advisory_xact_lock/);
    expect(JSON.stringify(lock)).toContain(`flows_slug:${PARTNER}`);
  });

  it('an explicit invalid slug is refused', async () => {
    const r = await saveDraftFlow(auth(), { document: DOC, slug: 'a__b' });
    expect(r).toEqual({ saved: false, error: 'invalid_slug' });
    expect(callsOf('insert')).toHaveLength(0);
  });

  it('an audit write failure is captured with the flow tags and a bounded fingerprint', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    queues.insert.push([row()]);
    vi.mocked(writeAuditEvent).mockImplementationOnce(() => { throw new Error('audit down'); });
    expect((await saveDraftFlow(auth(), { document: DOC })).saved).toBe(true);
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error), undefined,
      { org_id: ORG, flow_id: FLOW_ID, flow_site: 'service.draft_audit' },
      { fingerprint: ['flow', 'service.draft_audit'] },
    );
    err.mockRestore();
  });

  it('audit details never contain the definition', async () => {
    queues.insert.push([row()]);
    await saveDraftFlow(auth(), { document: DOC });
    const ev = vi.mocked(writeAuditEvent).mock.calls[0]![1] as { action: string; details: Record<string, unknown> };
    expect(ev.action).toBe('flow.draft.save');
    expect(ev.details).not.toHaveProperty('definition');
    expect(ev.details).toMatchObject({ definitionVersion: 1, effectiveTier: 1, stepCount: 1, ownerScope: 'organization' });
  });
});

describe('saveDraftFlow — update', () => {
  it('a row the caller cannot see ⇒ flow_not_found', async () => {
    queues.select.push([]);
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID });
    expect(r).toEqual({ saved: false, error: 'flow_not_found' });
  });

  it('an org token on a partner-wide row (visible via the SELECT branch) ⇒ flow_not_found, no update', async () => {
    queues.select.push([row({ orgId: null, partnerId: PARTNER })]);
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID });
    expect(r).toEqual({ saved: false, error: 'flow_not_found' });
    expect(callsOf('update')).toHaveLength(0);
  });

  it('a selected-access partner user cannot update a partner-wide row', async () => {
    queues.select.push([row({ orgId: null, partnerId: PARTNER })]);
    const r = await saveDraftFlow(partnerAuth('selected'), { document: DOC, flowId: FLOW_ID });
    expect(r).toEqual({ saved: false, error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(callsOf('update')).toHaveLength(0);
  });

  it('enabled flow edit is flow_not_draft', async () => {
    queues.select.push([row({ status: 'enabled', enabledPublicationSeq: 1 })]);
    expect(await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID })).toEqual({ saved: false, error: 'flow_not_draft' });
    expect(callsOf('update')).toHaveLength(0);
  });

  it('an update save returns the flow\'s conversion, as GET does (#12499)', async () => {
    const from = { automationId: '55555555-5555-4555-8555-555555555555', name: 'Nightly cleanup', conversionId: '66666666-6666-4666-8666-666666666666', state: 'shadow' as const };
    vi.mocked(convertedFromForFlow).mockResolvedValueOnce(from);
    queues.select.push([row({ status: 'draft', definitionVersion: 4 })]);
    queues.update.push([row({ status: 'draft', definitionVersion: 5 })]);
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 4 });
    expect(r.saved && r.flow.convertedFrom).toEqual(from);
  });

  it.each(['disabled', 'paused'])('%s flow can be edited and keeps its status', async (status) => {
    const extra = status === 'paused' ? { pausedReason: 'drift', enabledPublicationSeq: 2 } : {};
    queues.select.push([row({ status, definitionVersion: 4, ...extra })]);
    queues.update.push([row({ status, definitionVersion: 5, ...extra })]);
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 4 });
    expect(r.saved).toBe(true);
    if (r.saved) expect(r.flow.status).toBe(status);
    const set = callsOf('update')[0]!.ops.find((o) => o.op === 'set')!.args[0] as Record<string, unknown>;
    expect(set).not.toHaveProperty('status');
    expect(set).not.toHaveProperty('enabledPublicationSeq');
    expect(set).toHaveProperty('definitionVersion');
    // The CAS pins the status it read, so a concurrent enable cannot be overwritten.
    expect(whereValues(callsOf('update')[0]!)).toEqual([FLOW_ID, 4, status]);
  });

  it('stale expectedVersion ⇒ version_conflict', async () => {
    queues.select.push([row({ definitionVersion: 3 })]);
    expect(await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 2 })).toEqual({ saved: false, error: 'version_conflict' });
    expect(callsOf('update')).toHaveLength(0);
  });

  it('a concurrent save (0 rows updated) ⇒ version_conflict', async () => {
    queues.select.push([row()]);
    queues.update.push([]);
    expect(await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID })).toEqual({ saved: false, error: 'version_conflict' });
  });

  it('validates against the ROW owner and bumps definition_version', async () => {
    queues.select.push([row({ definitionVersion: 4 })]);
    queues.update.push([row({ definitionVersion: 5 })]);
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 4, orgId: PARTNER });
    expect(r.saved).toBe(true);
    expect(resolveFlowOwnerForCaller).not.toHaveBeenCalled();
    expect(ownerForFlowRow).toHaveBeenCalled();
    expect(validateFlowDocument).toHaveBeenCalledWith(DOC, { owner: { orgId: ORG, partnerId: PARTNER }, storedDefinition: row({}).definition });
    const set = callsOf('update')[0]!.ops.find((o) => o.op === 'set')!.args[0] as Record<string, unknown>;
    expect(set).toHaveProperty('definitionVersion');
    expect(set).not.toHaveProperty('slug');
    expect(set).not.toHaveProperty('orgId');
  });

  it('passes the script read executor to the validator, and no caller reach for a caller without a site limit', async () => {
    const scriptReadExecutor = { select: vi.fn() } as never;
    queues.select.push([row({ definitionVersion: 4 })]);
    queues.update.push([row({ definitionVersion: 5 })]);
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 4, scriptReadExecutor });
    expect(r.saved).toBe(true);
    const ctx = vi.mocked(validateFlowDocument).mock.calls[0]![1] as unknown as Record<string, unknown>;
    expect(Object.keys(ctx).sort()).toEqual(['owner', 'scriptReadExecutor', 'storedDefinition']);
    expect(ctx.owner).toEqual({ orgId: ORG, partnerId: PARTNER });
    expect(ctx.scriptReadExecutor).toBe(scriptReadExecutor);
  });

  it('passes both the script read executor and the caller\'s sites to the validator for a site-limited caller', async () => {
    const SITE = '55555555-5555-4555-8555-555555555555';
    const scriptReadExecutor = { select: vi.fn() } as never;
    queues.select.push([row({ definitionVersion: 4 })]);
    queues.update.push([row({ definitionVersion: 5 })]);
    const r = await saveDraftFlow(auth({ allowedSiteIds: [SITE] }), { document: DOC, flowId: FLOW_ID, expectedVersion: 4, scriptReadExecutor });
    expect(r.saved).toBe(true);
    const ctx = vi.mocked(validateFlowDocument).mock.calls[0]![1] as unknown as Record<string, unknown>;
    expect(Object.keys(ctx).sort()).toEqual(['callerReach', 'owner', 'scriptReadExecutor', 'storedDefinition']);
    expect(ctx.owner).toEqual({ orgId: ORG, partnerId: PARTNER });
    expect(ctx.scriptReadExecutor).toBe(scriptReadExecutor);
    expect(ctx.callerReach).toStrictEqual({ allowedSiteIds: [SITE], allowedDeviceIds: undefined });
  });
});

describe('saveDraftFlow — conversion shadow (#5221 W06 B1)', () => {
  it('editing the draft resets shadow counters', async () => {
    queues.select.push([row({ definitionVersion: 4 })]);
    queues.update.push([row({ definitionVersion: 5 })]);
    vi.mocked(resetShadowIfChanged).mockClear();
    const r = await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 4 });
    expect(r.saved).toBe(true);
    // In the same context as the draft UPDATE, keyed by the flow (the ledger compares the stored document digest).
    expect(resetShadowIfChanged).toHaveBeenCalledTimes(1);
    expect(resetShadowIfChanged).toHaveBeenCalledWith(expect.anything(), { flowId: FLOW_ID });
  });

  it('a refused draft save never touches the shadow', async () => {
    queues.select.push([row({ definitionVersion: 3 })]);
    vi.mocked(resetShadowIfChanged).mockClear();
    await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 2 });
    expect(resetShadowIfChanged).not.toHaveBeenCalled();
  });
});

// W06 (#5221) B1 defect, lead option 1: a converted draft names each script
// the switch will generate by a placeholder; only the draft SAVE excuses it.
describe('saveDraftFlow — generated-script placeholders (#5221 W06)', () => {
  const AUTOMATION = '66666666-6666-4666-8666-666666666666';
  const PLACEHOLDER = generatedScriptPlaceholderId(AUTOMATION, 0);
  const FOREIGN = '88888888-8888-4888-8888-888888888888';
  const COMMAND_DOC = (scriptId: string) => ({
    ...DOC,
    steps: [{ id: 'a0_command', tool: 'run_script_on_targets', approval: 'default', onFailure: 'continue', timeoutSec: 3600,
      input: { scriptId, whenOffline: 'queue', target: { type: 'devices', deviceIds: [] } } }],
  });
  const refused = (scriptId: string) => ({
    valid: false, effectiveTier: 3, steps: [], document: COMMAND_DOC(scriptId),
    issues: [{ code: 'reference_not_owned', severity: 'error', message: 'x', stepId: 'a0_command', pointer: '/steps/0/input/scriptId' }],
  });
  const COMMAND_ACTIONS = [{ type: 'execute_command', command: 'Get-Date', shell: 'powershell' }];

  it("a draft edit keeps this flow's own shadow placeholder (allowance read for the flow, in the caller's context)", async () => {
    queues.select.push([row({ definitionVersion: 2 })]);
    queues.update.push([row({ definitionVersion: 3 })]);
    vi.mocked(validateFlowDocument).mockResolvedValue(refused(PLACEHOLDER) as never);
    vi.mocked(shadowPlaceholderAllowance).mockResolvedValueOnce(new Set([PLACEHOLDER]));
    const r = await saveDraftFlow(auth(), { document: COMMAND_DOC(PLACEHOLDER), flowId: FLOW_ID, expectedVersion: 2 });
    expect(r.saved).toBe(true);
    expect(shadowPlaceholderAllowance).toHaveBeenLastCalledWith(expect.anything(), FLOW_ID);
    if (r.saved) expect(r.validation.issues).toEqual([]);
  });

  it('with no live shadow conversion the placeholder is refused and nothing is written', async () => {
    queues.select.push([row({ definitionVersion: 2 })]);
    vi.mocked(validateFlowDocument).mockResolvedValue(refused(PLACEHOLDER) as never);
    vi.mocked(shadowPlaceholderAllowance).mockResolvedValueOnce(new Set());
    const r = await saveDraftFlow(auth(), { document: COMMAND_DOC(PLACEHOLDER), flowId: FLOW_ID, expectedVersion: 2 });
    expect(r.saved).toBe(false);
    expect(callsOf('update')).toHaveLength(0);
  });

  it("another tenant's real script in that draft is still reference_not_owned", async () => {
    queues.select.push([row({ definitionVersion: 2 })]);
    vi.mocked(validateFlowDocument).mockResolvedValue(refused(FOREIGN) as never);
    vi.mocked(shadowPlaceholderAllowance).mockResolvedValueOnce(new Set([PLACEHOLDER]));
    const r = await saveDraftFlow(auth(), { document: COMMAND_DOC(FOREIGN), flowId: FLOW_ID, expectedVersion: 2 });
    expect(r).toMatchObject({ saved: false, validation: { issues: [expect.objectContaining({ code: 'reference_not_owned' })] } });
  });

  it("the conversion's create derives the allowance from the Job it converts (server side)", async () => {
    queues.insert.push([row()]);
    vi.mocked(validateFlowDocument).mockResolvedValue(refused(PLACEHOLDER) as never);
    const r = await saveDraftFlow(auth(), { document: COMMAND_DOC(PLACEHOLDER), convertedFrom: { automationId: AUTOMATION, actions: COMMAND_ACTIONS } });
    expect(r.saved).toBe(true);

    vi.mocked(validateFlowDocument).mockResolvedValue(refused(generatedScriptPlaceholderId('77777777-7777-4777-8777-777777777777', 0)) as never);
    const other = await saveDraftFlow(auth(), { document: COMMAND_DOC(PLACEHOLDER), convertedFrom: { automationId: AUTOMATION, actions: COMMAND_ACTIONS } });
    expect(other.saved).toBe(false);
  });

  it('a plain create never excuses a placeholder, and a valid save never reads the allowance', async () => {
    vi.mocked(validateFlowDocument).mockResolvedValue(refused(PLACEHOLDER) as never);
    expect((await saveDraftFlow(auth(), { document: COMMAND_DOC(PLACEHOLDER) })).saved).toBe(false);

    vi.mocked(shadowPlaceholderAllowance).mockClear();
    vi.mocked(validateFlowDocument).mockResolvedValue(VALID as never);
    queues.select.push([row({ definitionVersion: 2 })]);
    queues.update.push([row({ definitionVersion: 3 })]);
    expect((await saveDraftFlow(auth(), { document: DOC, flowId: FLOW_ID, expectedVersion: 2 })).saved).toBe(true);
    expect(shadowPlaceholderAllowance).not.toHaveBeenCalled();
  });
});

describe('getFlow — W5 webhook block and usage (#5220 A5)', () => {
  const WEBHOOK_DOC = { ...DOC, trigger: { type: 'webhook', auth: 'token' } };
  beforeEach(() => {
    vi.stubEnv('PUBLIC_API_URL', 'https://api.example.com/');
    vi.mocked(resolveFlowLimits).mockReset().mockResolvedValue(computeFlowLimits({ flows: { monthlyRunsPerFlow: 50 } }, {}));
    vi.mocked(readFlowUsage).mockReset().mockResolvedValue({ flowRuns: 4, ownerRuns: 9 });
    vi.mocked(validateFlowDocument).mockResolvedValue({ valid: false, effectiveTier: null, steps: [], issues: [] } as never);
  });

  it('a webhook flow carries its url, auth mode and fingerprint — never the ciphertext', async () => {
    queues.select.push([row({
      definition: WEBHOOK_DOC, webhookSecretEncrypted: 'enc:v3:k:SECRETCIPHER', webhookSecretFingerprint: 'fp1:k:abc',
      webhookSecretRotatedAt: new Date('2027-03-01T10:00:00Z'), webhookLastAuthFailureAt: new Date('2027-03-02T10:00:00Z'),
      webhookLastAuthFailureReason: 'bad_signature',
    })]);
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.webhook).toEqual({
      url: `https://api.example.com/api/v1/webhooks/flows/${FLOW_ID}`, authMode: 'token', secretFingerprint: 'fp1:k:abc',
      secretRotatedAt: '2027-03-01T10:00:00.000Z', lastAuthFailureAt: '2027-03-02T10:00:00.000Z', lastAuthFailureReason: 'bad_signature',
    });
    expect(JSON.stringify(r)).not.toContain('SECRETCIPHER');
  });

  it('detail shows moved-from: a converted flow carries its source Job (#5221 C3)', async () => {
    const from = { automationId: '55555555-5555-4555-8555-555555555555', name: 'Nightly cleanup', conversionId: '66666666-6666-4666-8666-666666666666', state: 'switched' as const };
    vi.mocked(convertedFromForFlow).mockResolvedValueOnce(from);
    queues.select.push([row()]);
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.convertedFrom).toEqual(from);
    expect(convertedFromForFlow).toHaveBeenCalledWith(FLOW_ID);
  });

  it('a flow that was never converted has convertedFrom null', async () => {
    vi.mocked(convertedFromForFlow).mockResolvedValueOnce(null);
    queues.select.push([row()]);
    expect((await getFlow(auth(), FLOW_ID))?.flow.convertedFrom).toBeNull();
  });

  it('a non-webhook flow has no webhook block', async () => {
    queues.select.push([row()]);
    expect((await getFlow(auth(), FLOW_ID))?.flow.webhook).toBeNull();
  });

  it("usage reports this month's runs against the effective caps", async () => {
    queues.select.push([row({ definition: { ...DOC, limits: { monthlyRuns: 20 } } })]);
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.usage).toMatchObject({ flowRuns: 4, flowCap: 20, ownerRuns: 9, ownerCap: 100_000 });
    expect(r?.flow.usage?.periodKey).toMatch(/^\d{4}-\d{2}$/);
  });

  it('an org caller reading a partner-wide flow gets no usage (its counters are partner-private)', async () => {
    queues.select.push([row({ orgId: null, partnerId: PARTNER })]);
    vi.mocked(ownerForFlowRow).mockResolvedValueOnce({ orgId: null, partnerId: PARTNER });
    expect((await getFlow(auth(), FLOW_ID))?.flow.usage).toBeNull();
    expect(readFlowUsage).not.toHaveBeenCalled();
    // A partner caller reads them.
    queues.select.push([row({ orgId: null, partnerId: PARTNER })]);
    vi.mocked(ownerForFlowRow).mockResolvedValueOnce({ orgId: null, partnerId: PARTNER });
    expect((await getFlow(partnerAuth('all'), FLOW_ID))?.flow.usage).toMatchObject({ flowRuns: 4, ownerRuns: 9 });
    expect(readFlowUsage).toHaveBeenCalledWith(FLOW_ID, { orgId: null, partnerId: PARTNER }, expect.any(Date));
  });

  it('the flow list carries the last admission refusal too, for the list badge (W05 PR D)', async () => {
    queues.select.push([{ n: 1 }]);
    queues.select.push([{ ...row({ lastAdmissionRefusalAt: new Date('2027-03-03T00:00:00Z'), lastAdmissionRefusalCode: 'owner_monthly_cap_reached' }), triggerType: 'event' }]);
    const { flows } = await listFlows(auth(), {});
    expect(flows[0]!.lastAdmissionRefusal).toEqual({ at: '2027-03-03T00:00:00.000Z', code: 'owner_monthly_cap_reached' });
  });

  it('the last admission refusal is reported for the banner', async () => {
    queues.select.push([row({ lastAdmissionRefusalAt: new Date('2027-03-03T00:00:00Z'), lastAdmissionRefusalCode: 'flow_monthly_cap_reached' })]);
    expect((await getFlow(auth(), FLOW_ID))?.flow.lastAdmissionRefusal).toEqual({ at: '2027-03-03T00:00:00.000Z', code: 'flow_monthly_cap_reached' });
  });
});

describe('listFlows search', () => {
  const dialect = new PgDialect();
  const args = (rec: (typeof calls)[number], op: string) => rec.ops.find((o) => o.op === op)?.args ?? [];
  const render = (value: unknown) => dialect.sqlToQuery(value as SQL);

  it('does not count when the page shows how many there are, and counts under the same conditions when it is full', async () => {
    calls.length = 0;
    queues.select.push([{ ...row(), triggerTypes: ['manual'] }]);
    expect(await listFlows(auth(), { search: 'x', limit: 2 })).toMatchObject({ total: 1 });
    expect(calls).toHaveLength(1);
    // A page past the end says nothing about the total.
    queues.select.push([], [{ n: 7 }]);
    expect(await listFlows(auth(), { search: 'x', limit: 2, offset: 20 })).toMatchObject({ flows: [], total: 7 });
  });

  it('counts and lists the flows whose name holds the text, wildcards taken as text', async () => {
    calls.length = 0;
    queues.select.push([{ ...row(), triggerTypes: ['manual'] }], [{ n: 3 }]);
    expect((await listFlows(auth(), { search: ' 50%_a\\b ', limit: 1 })).total).toBe(3);
    const [rows, count] = calls;
    const where = render(args(count!, 'where')[0]);
    expect(where.sql).toBe('"flows"."name" ilike $1');
    expect(where.params).toEqual(['%50\\%\\_a\\\\b%']);
    expect(render(args(rows!, 'where')[0])).toEqual(where);
  });

  it('puts the preferred organization first, then the match, name and id', async () => {
    calls.length = 0;
    queues.select.push([]);
    await listFlows(auth(), { search: 'nightly', preferOrgId: ORG });
    const order = args(calls[0]!, 'orderBy').map((term) => render(term).sql);
    expect(order).toHaveLength(4);
    expect(order[0]).toContain('"flows"."org_id" = ');
    expect(order[1]).toContain('THEN 1 ELSE 2');
    expect(order[2]).toBe('lower("flows"."name") asc');
    expect(order[3]).toBe('"flows"."id" asc');
  });

  it.each([{}, { search: '  ' }, { preferOrgId: ORG }])('stays the newest first and unfiltered without a text (%j)', async (filter) => {
    calls.length = 0;
    queues.select.push([{ n: 0 }], []);
    await listFlows(auth(), filter);
    expect(args(calls[0]!, 'where')[0]).toBeUndefined();
    expect(args(calls[1]!, 'orderBy').map((term) => render(term).sql)).toEqual(['"flows"."updated_at" desc', '"flows"."id" desc']);
  });
});

describe('getFlow', () => {
  it('returns null for an invisible row', async () => {
    queues.select.push([]);
    expect(await getFlow(auth(), FLOW_ID)).toBeNull();
  });

  it('get re-validates live', async () => {
    queues.select.push([row()]);
    const live = { valid: false, effectiveTier: null, steps: [], issues: [{ code: 'tool_not_found', severity: 'error', message: 'gone' }] };
    vi.mocked(validateFlowDocument).mockResolvedValue(live as never);
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.validation).toEqual(live);
    expect(r?.flow).toMatchObject({ id: FLOW_ID, ownerScope: 'organization', triggerType: 'manual', status: 'draft' });
  });
});

describe('getFlow — pre-approval eligibility', () => {
  const T3_DOC = { ...DOC, steps: [{ id: 'run', tool: 'run_script', input: { scriptId: FLOW_ID, deviceIds: ['{{trigger.device.id}}'] }, approval: 'default', onFailure: 'stop', timeoutSec: 300 }] };
  const T3_VALID = { valid: true, effectiveTier: 3, steps: [{ id: 'run', tool: 'run_script', source: 'core', tier: 3, approval: 'default' }], issues: [], document: T3_DOC };
  const PIN = { stepId: 'run', tool: 'run_script', source: 'core', tier: 3, approvalScope: 'supervised' };

  it('getFlow reports pre-approval eligibility per tier-3 step and the live publication bindings', async () => {
    queues.select.push(
      [row({ definition: T3_DOC, status: 'enabled', enabledPublicationSeq: 2, effectiveTier: 3 })],
      [{ preApprovals: [{ stepId: 'run', lane: 'act_asset', assetKind: 'script', scriptId: FLOW_ID, contentDigest: 'a'.repeat(64) }] }],
    );
    vi.mocked(validateFlowDocument).mockResolvedValue(T3_VALID as never);
    vi.mocked(stepPinsFor).mockResolvedValue([PIN] as never);
    vi.mocked(assessPreApprovals).mockResolvedValue({ eligibility: { run: { eligible: true } }, bindings: {} } as never);
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.preApprovalEligibility).toEqual({ run: { eligible: true } });
    expect(r?.flow.preApprovedStepIds).toEqual(['run']);
    expect(assessPreApprovals).toHaveBeenCalledWith(T3_DOC, [PIN], { orgId: ORG, partnerId: PARTNER });
  });

  it('a step that stopped resolving between the two catalog reads reports no eligibility', async () => {
    queues.select.push([row({ definition: T3_DOC })]);
    vi.mocked(validateFlowDocument).mockResolvedValue(T3_VALID as never);
    vi.mocked(stepPinsFor).mockRejectedValue(new FlowStepPinError('run'));
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.preApprovalEligibility).toEqual({});
    expect(assessPreApprovals).not.toHaveBeenCalled();
  });

  it('a DB or catalog failure while pinning propagates (never read as "nothing eligible")', async () => {
    queues.select.push([row({ definition: T3_DOC })]);
    vi.mocked(validateFlowDocument).mockResolvedValue(T3_VALID as never);
    vi.mocked(stepPinsFor).mockRejectedValue(new Error('connection terminated'));
    await expect(getFlow(auth(), FLOW_ID)).rejects.toThrow('connection terminated');
  });

  it('an invalid document reports no eligibility (enable would refuse it anyway)', async () => {
    queues.select.push([row()]);
    vi.mocked(validateFlowDocument).mockResolvedValue({ valid: false, effectiveTier: null, steps: [], issues: [{ code: 'tool_not_found', severity: 'error', message: 'x' }] } as never);
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.preApprovalEligibility).toEqual({});
    expect(r?.flow.preApprovedStepIds).toEqual([]);
    expect(assessPreApprovals).not.toHaveBeenCalled();
  });

  it('a stored binding that does not parse is not reported as pre-approved', async () => {
    queues.select.push(
      [row({ status: 'paused', pausedReason: 'drift', enabledPublicationSeq: 1 })],
      [{ preApprovals: [{ stepId: 'run', lane: 'other' }] }],
    );
    const r = await getFlow(auth(), FLOW_ID);
    expect(r?.flow.preApprovedStepIds).toEqual([]);
  });
});

describe('assertFlowSlugAvailable', () => {
  it('the flow\'s own slug does not block it when excludeFlowId is passed', async () => {
    vi.mocked(takenFlowSlugs).mockResolvedValue(new Set());
    expect(await assertFlowSlugAvailable({ orgId: ORG, partnerId: PARTNER }, 'disk_cleanup', { excludeFlowId: FLOW_ID })).toBe(true);
    expect(takenFlowSlugs).toHaveBeenCalledWith({ orgId: ORG, partnerId: PARTNER }, 'disk_cleanup', { excludeFlowId: FLOW_ID });
  });

  it('a taken slug is unavailable', async () => {
    vi.mocked(takenFlowSlugs).mockResolvedValue(new Set(['disk_cleanup']));
    expect(await assertFlowSlugAvailable({ orgId: ORG, partnerId: PARTNER }, 'disk_cleanup')).toBe(false);
  });
});

describe('document v2 (#13824)', () => {
  const T1 = '11111111-1111-4111-8111-000000000001';
  const { trigger: _v1, ...BODY } = DOC;
  const online = { kind: 'event', eventType: 'device.online', filter: {} };
  const v2 = (...triggers: unknown[]) => ({ ...BODY, version: 2, quietPeriodMinutes: 60, triggers });
  const sentTriggers = () => (vi.mocked(validateFlowDocument).mock.calls[0]![0] as { triggers: Array<{ id?: string }> }).triggers;

  it('an update keeps the id of a trigger the draft already has, sent with or without it', async () => {
    for (const sent of [online, { ...online, id: T1 }]) {
      vi.mocked(validateFlowDocument).mockClear();
      queues.select.push([row({ definition: v2({ ...online, id: T1 }) })]);
      queues.update.push([row({ definitionVersion: 2 })]);
      expect((await saveDraftFlow(auth(), { document: v2(sent), flowId: FLOW_ID })).saved).toBe(true);
      expect(sentTriggers()[0]!.id).toBe(T1);
    }
  });

  it('a new flow never keeps a sent id: it would name another flow\'s trigger', async () => {
    queues.insert.push([row()]);
    await saveDraftFlow(auth(), { document: v2({ ...online, id: T1 }) });
    expect(sentTriggers()[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sentTriggers()[0]!.id).not.toBe(T1);
  });

  it('a v1 document is validated as it was sent', async () => {
    queues.insert.push([row()]);
    await saveDraftFlow(auth(), { document: DOC });
    expect(vi.mocked(validateFlowDocument).mock.calls[0]![0]).toBe(DOC);
  });

  it.each([
    ['v1', DOC, 'manual', ['manual']],
    ['v2 on demand', v2(), 'manual', ['manual']],
    ['v2', v2({ ...online, id: T1 }, { id: '11111111-1111-4111-8111-000000000002', kind: 'webhook', auth: 'token' }), 'event', ['event', 'webhook']],
  ])('the detail lists every trigger kind (%s)', async (_name, definition, triggerType, triggerTypes) => {
    queues.select.push([row({ definition })]);
    const found = await getFlow(auth(), FLOW_ID);
    expect(found!.flow).toMatchObject({ triggerType, triggerTypes });
    expect(found!.flow.webhook?.authMode ?? null).toBe(triggerTypes.includes('webhook') ? 'token' : null);
  });

  it('the list reads the trigger kinds of either version', async () => {
    queues.select.push([{ n: 2 }], [{ ...row(), triggerTypes: ['schedule', 'event'] }, { ...row(), triggerTypes: null }]);
    const r = await listFlows(auth(), {});
    expect(r.flows.map((f) => [f.triggerType, f.triggerTypes])).toEqual([['schedule', ['schedule', 'event']], ['unknown', ['unknown']]]);
  });
});
