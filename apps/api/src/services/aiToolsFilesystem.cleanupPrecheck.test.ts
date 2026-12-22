/**
 * #11287 ("approval cards that can only fail"): what `disk_cleanup` execute
 * refuses BEFORE an approval card. A technician asked the chat to remove four
 * named files; the model called execute with no preview, a person approved it
 * with step-up, and only then did the handler answer cleanup_run_required.
 *
 * The check mirrors the handler: every call it refuses, the handler refuses or
 * drops paths from. The handler keeps its own checks (cleanupRunPin.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const HOUR = 3_600_000;

const state = vi.hoisted(() => ({
  deviceRows: [] as Record<string, unknown>[],
  runRows: [] as Record<string, unknown>[],
  runWhere: [] as unknown[],
  writes: 0,
}));

vi.mock('../db', () => ({
  hasDbAccessContext: vi.fn(() => true),
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        const isRun = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]) === 'device_filesystem_cleanup_runs';
        const chain: Record<string, unknown> = {};
        chain.where = vi.fn((predicate: unknown) => { if (isRun) state.runWhere.push(predicate); return chain; });
        chain.limit = vi.fn(async () => (isRun ? state.runRows : state.deviceRows));
        return chain;
      }),
    })),
    update: vi.fn(() => { state.writes++; throw new Error('the precheck must not write'); }),
    insert: vi.fn(() => { state.writes++; throw new Error('the precheck must not write'); }),
  },
}));
vi.mock('./aiRemoteToolsPolicy', () => ({
  REMOTE_TOOLS_DISABLED_BY_POLICY: 'REMOTE_TOOLS_DISABLED_BY_POLICY',
  checkAiRemoteToolsPolicy: vi.fn(async () => ({ allowed: true })),
  assertAiRemoteToolsAllowed: vi.fn(async () => undefined),
}));
vi.mock('./commandQueue', () => ({
  executeCommand: vi.fn(),
  executeCommandWithSystemPrecheck: vi.fn(),
  CommandTypes: new Proxy({}, { get: (_t, prop) => String(prop) }),
}));

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { executeCommand, executeCommandWithSystemPrecheck } from './commandQueue';
import { registerFilesystemTools, rememberCleanupRun } from './aiToolsFilesystem';
import { compactToolResultForChat } from './aiToolOutput';

const registry = new Map<string, AiTool>();
registerFilesystemTools(registry);
const tool = registry.get('disk_cleanup')!;

let sessionNumber = 0;
const auth = (over: Partial<AuthContext> = {}): AuthContext => ({
  user: { id: 'user-1', email: 'tech@example.com', name: 'Tech' },
  token: {}, partnerId: null, orgId: ORG_ID, scope: 'organization',
  accessibleOrgIds: [ORG_ID],
  canAccessOrg: (id: string) => id === ORG_ID,
  orgCondition: vi.fn(() => undefined),
  aiOrigin: { kind: 'ai_assistant', sessionId: `session-${sessionNumber}` },
  ...over,
} as unknown as AuthContext);

const JUNK = '/tmp/junk.log';
const NAMED = ['/home/dana/a.iso', '/home/dana/b.iso', '/home/dana/c.iso', '/home/dana/d.iso'];
const candidate = (path: string, over: Record<string, unknown> = {}) => ({
  path, category: 'temp_files', sizeBytes: 1024, safe: true,
  modifiedAt: new Date(Date.now() - 72 * HOUR).toISOString(), ...over,
});
function storedRun(over: Record<string, unknown> = {}, candidates: unknown[] = [candidate(JUNK)]) {
  state.runRows = [{ id: RUN_ID, orgId: ORG_ID, deviceId: DEVICE_ID, kind: 'files', status: 'previewed',
    requestedAt: new Date(), scanPath: '/', plan: { preview: { candidates } }, ...over }];
}
const pin = () => rememberCleanupRun(`session-${sessionNumber}:user-1:${DEVICE_ID}`, RUN_ID);
const check = (input: Record<string, unknown> = {}, as = auth()) =>
  tool.precheckBeforeFiling!({ deviceId: DEVICE_ID, action: 'execute', paths: [JUNK], ...input }, as);
async function refusal(input: Record<string, unknown> = {}, as = auth()): Promise<string> {
  const verdict = await check(input, as);
  if (verdict.ok) throw new Error('expected a refusal, got ok');
  // What the model reads: an error string is cut on its way to the chat.
  expect(JSON.parse(compactToolResultForChat('disk_cleanup', JSON.stringify({ error: verdict.error }))).error).toBe(verdict.error);
  return verdict.error;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionNumber++;
  state.writes = 0;
  state.runWhere = [];
  state.runRows = [];
  state.deviceRows = [{ id: DEVICE_ID, orgId: ORG_ID, siteId: null, hostname: 'host-1', status: 'online', osType: 'linux', agentVersion: '0.115.0' }];
});

describe('disk_cleanup execute — refused before an approval card (#11287)', () => {
  it('the reproduced call: four named files and no preview', async () => {
    const error = await refusal({ paths: NAMED });
    expect(error).toMatch(/^cleanup_run_required: /);
    expect(error).toMatch(/nothing was sent for approval/i);
    // What works instead, both ways.
    expect(error).toMatch(/disk_cleanup preview/);
    expect(error).toMatch(/file_operations delete with permanent: true/);
    expect(error).toMatch(/agent trash/);
  });

  it('named files that the conversation\'s preview does not list', async () => {
    pin();
    storedRun({}, []);
    const error = await refusal({ paths: NAMED });
    expect(error).toMatch(/^paths_not_in_preview: /);
    expect(error).toMatch(/none of the 4 requested paths/i);
    expect(error).toMatch(/file_operations delete with permanent: true/);
  });

  it('a mix: the handler would drop the unlisted path after a person approved both', async () => {
    pin();
    storedRun();
    const error = await refusal({ paths: [JUNK, NAMED[0]] });
    expect(error).toMatch(/^paths_not_in_preview: /);
    expect(error).toMatch(/without these 1 of 2 paths/);
    expect(error).toContain(NAMED[0]);
    expect(error).not.toContain(JUNK);
  });

  it('a listed candidate the cleanup rules reject at execute (a stale snapshot)', async () => {
    pin();
    storedRun({}, [candidate('/home/dana/Documents/report.docx')]);
    expect(await refusal({ paths: ['/home/dana/Documents/report.docx'] })).toMatch(/^paths_not_in_preview: /);
  });

  it('a preview that expired, was already used, is for a system cleanup, or does not exist', async () => {
    pin();
    storedRun({ requestedAt: new Date(Date.now() - 25 * HOUR) });
    expect(await refusal()).toMatch(/^preview_expired: .*preview/s);
    storedRun({ status: 'executed' });
    expect(await refusal()).toMatch(/^run_not_previewed: .*executed.*preview/s);
    storedRun({ kind: 'system' });
    expect(await refusal()).toMatch(/^cleanup_run_kind_mismatch: /);
    state.runRows = [];
    expect(await refusal({ cleanupRunId: RUN_ID })).toMatch(/^cleanup_run_not_found: /);
  });

  it('an unreachable or offline device, and an agent without the cleanup guard, as the handler refuses them', async () => {
    pin();
    storedRun();
    state.deviceRows[0]!.agentVersion = '0.114.9';
    expect(await refusal()).toMatch(/^agent_update_required: .*0\.115\.0/s);
    state.deviceRows[0]!.status = 'offline';
    expect(await refusal()).toMatch(/not online/);
    state.deviceRows = [];
    expect(await refusal()).toBe('Device not found or access denied');
  });

  it('a pin from another conversation is not a preview run here', async () => {
    pin();
    storedRun();
    expect(await refusal({}, auth({ aiOrigin: { kind: 'ai_assistant', sessionId: 'other' } } as never))).toMatch(/^cleanup_run_required: /);
  });
});

describe('disk_cleanup execute — what the check lets through', () => {
  it('paths the pinned preview lists, or an explicit run', async () => {
    storedRun();
    expect(await check({ cleanupRunId: RUN_ID })).toEqual({ ok: true });
    pin();
    expect(await check()).toEqual({ ok: true });
  });

  it('leaves preview, and an execute with no paths, to the schema and the handler', async () => {
    expect(await check({ action: 'preview', paths: undefined })).toEqual({ ok: true });
    expect(await check({ paths: [] })).toEqual({ ok: true });
    expect(state.runWhere).toEqual([]);
  });

  it('a failed read is not a refusal: it propagates, and the gate asks for approval as before', async () => {
    pin();
    state.deviceRows = new Proxy([], { get() { throw new Error('db down'); } });
    await expect(check()).rejects.toThrow('db down');
  });
});

describe('disk_cleanup execute — the check is read-only and bounded', () => {
  it('writes nothing, claims nothing, dispatches nothing', async () => {
    pin();
    storedRun();
    await check();
    await check({ paths: NAMED });
    expect(state.writes).toBe(0);
    expect(executeCommand).not.toHaveBeenCalled();
    expect(executeCommandWithSystemPrecheck).not.toHaveBeenCalled();
  });

  it('reads the run only for this device and its org', async () => {
    storedRun();
    await check({ cleanupRunId: RUN_ID });
    const query = new PgDialect().sqlToQuery(state.runWhere[0] as SQL);
    expect(query.params).toEqual([RUN_ID, DEVICE_ID, ORG_ID]);
  });

  it('200 long paths give a short refusal, uncut, that still names the first files', async () => {
    pin();
    storedRun();
    const long = Array.from({ length: 199 }, (_, i) => `/data/${'x'.repeat(3000)}/file-${i}.iso`);
    const error = await refusal({ paths: [JUNK, ...long] });
    expect(error).toMatch(/199 of 200 paths/);
    expect(error).toContain('file-0.iso');
    expect(error).toMatch(/and 196 more/);
    expect(error).toContain('permanent: true');
  });
});

describe('disk_cleanup execute — every refusal agrees with the handler', () => {
  // The handler, asked the same question, must not succeed on what the check refuses.
  it('no preview run: the handler still refuses on its own', async () => {
    const out = JSON.parse(await tool.handler({ deviceId: DEVICE_ID, action: 'execute', paths: NAMED }, auth()));
    expect(out.error).toBe('cleanup_run_required');
  });
});

describe('the tool descriptions say which tool deletes a named file (#11287)', () => {
  it('disk_cleanup names its categories, its preview rule and the other tool', () => {
    const d = tool.definition.description!;
    expect(d).toMatch(/temp files/i);
    expect(d).toMatch(/caches/i);
    expect(d).toMatch(/only paths .*preview/i);
    expect(d).toMatch(/file_operations delete.*permanent: true/);
  });

  it('file_operations offers permanent: true for a named file, and disk_cleanup only for its categories', () => {
    const d = registry.get('file_operations')!.definition.description!;
    expect(d).toMatch(/permanent: true/);
    expect(d).not.toMatch(/to free space use disk_cleanup/);
    expect(d).toMatch(/disk_cleanup (covers|handles) only/);
  });
});
