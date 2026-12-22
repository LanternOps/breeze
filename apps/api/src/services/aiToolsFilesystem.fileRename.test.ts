import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * file_operations `rename` sent `{ path, newPath }`, but the agent reads the
 * source from `oldPath` (RenameFile, agent/internal/remote/tools/fileops.go;
 * the File Manager's bulk move sends it), so every approved rename failed with
 * "oldPath is required".
 *
 * A rename that works moves a real file, so the approver has to see where it
 * goes and that a file already there is replaced.
 */

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
  },
}));

vi.mock('./commandQueue', () => ({
  CommandTypes: new Proxy({}, { get: (_t, prop) => String(prop) }),
}));

vi.mock('./aiDispatch', () => ({
  aiExecuteCommand: vi.fn(),
  aiExecuteCommandWithSystemPrecheck: vi.fn(),
  requireAiOrigin: vi.fn(),
}));

vi.mock('./filesystemAnalysis', () => ({
  buildCleanupPreview: vi.fn(),
  getLatestFilesystemSnapshot: vi.fn(),
  getLatestFilesystemCleanupSnapshot: vi.fn(),
  parseFilesystemAnalysisStdout: vi.fn(),
  saveFilesystemSnapshot: vi.fn(),
  setFilesystemScanGeneration: vi.fn(),
  clearFilesystemScanGeneration: vi.fn(),
  findInFlightFilesystemScan: vi.fn(),
  readPlanPreviewCandidates: vi.fn(),
  safeCleanupCategories: [],
}));

import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { aiExecuteCommand } from './aiDispatch';
import { registerFilesystemTools } from './aiToolsFilesystem';
import { buildApprovalDescription, checkGuardrails } from './aiGuardrails';
import { validateToolInput } from './aiToolSchemas';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const OLD = '/srv/share/report.txt';
const NEW = '/srv/share/report-2026.txt';

function createQueryChain(rows: any[] = []) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.then = (resolve: (value: any[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function makeAuth(): AuthContext {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    token: {} as any,
    partnerId: null,
    orgId: ORG_ID,
    scope: 'organization',
    accessibleOrgIds: [ORG_ID],
    canAccessOrg: (orgId: string) => orgId === ORG_ID,
    orgCondition: vi.fn(() => undefined),
    aiOrigin: { kind: 'ai_assistant', sessionId: 'test-session' },
  } as any;
}

function getFileOperationsTool(): AiTool {
  const aiTools = new Map<string, AiTool>();
  registerFilesystemTools(aiTools);
  const tool = aiTools.get('file_operations');
  if (!tool) throw new Error('file_operations tool not registered');
  return tool;
}

function deviceWithAgent(agentVersion: string | null) {
  vi.mocked(db.select).mockImplementation(
    () =>
      createQueryChain([
        { id: DEVICE_ID, orgId: ORG_ID, siteId: null, hostname: 'host-1', status: 'online', osType: 'linux', agentVersion },
      ]) as any,
  );
}

const validate = (input: Record<string, unknown>) =>
  validateToolInput('file_operations', { deviceId: DEVICE_ID, path: OLD, ...input });

describe('file_operations rename', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deviceWithAgent('0.133.0');
    vi.mocked(aiExecuteCommand).mockResolvedValue({ status: 'completed', stdout: '{"renamed":true}', durationMs: 5 } as any);
  });

  const run = async (input: Record<string, unknown>) =>
    JSON.parse(await getFileOperationsTool().handler({ deviceId: DEVICE_ID, path: OLD, ...input }, makeAuth()));

  it('sends the source under the name the agent reads', async () => {
    const result = await run({ action: 'rename', newPath: NEW });
    const call = vi.mocked(aiExecuteCommand).mock.calls[0]!;
    expect(call[3]).toBe('file_rename');
    expect(call[4]).toEqual({ oldPath: OLD, newPath: NEW });
    expect(result.status).toBe('completed');
  });

  it('leaves the payload of the other actions as it was', async () => {
    await run({ action: 'write', content: 'x' });
    expect(vi.mocked(aiExecuteCommand).mock.calls[0]![4]).toMatchObject({ path: OLD, content: 'x' });
    expect(vi.mocked(aiExecuteCommand).mock.calls[0]![4]).not.toHaveProperty('oldPath');
  });

  // validateToolInput runs before an approval card is filed, so nobody is
  // asked to approve a rename that cannot work.
  it.each([
    ['no new path', {}],
    ['a bare file name', { newPath: 'report-2026.txt' }],
  ])('refuses %s before anyone is asked', (_name, over) => {
    const checked = validate({ action: 'rename', ...over });
    expect(checked.success).toBe(false);
    expect(JSON.stringify(checked)).toMatch(/newPath/);
  });

  it.each([NEW, 'C:\\Share\\report.txt'])('accepts a full path: %s', (newPath) => {
    expect(validate({ action: 'rename', newPath }).success).toBe(true);
  });

  it('does not ask the other actions for a new path', () => {
    expect(validate({ action: 'list' }).success).toBe(true);
    expect(validate({ action: 'mkdir' }).success).toBe(true);
  });

  it('the card says where the file goes and that a file there is replaced', () => {
    const input = { deviceId: DEVICE_ID, action: 'rename', path: OLD, newPath: NEW };
    const text = buildApprovalDescription('file_operations', 'rename', input);
    expect(text).toContain(OLD);
    expect(text).toContain(NEW);
    expect(text).toMatch(/replaces any file already there/i);
    expect(checkGuardrails('file_operations', input).tier).toBe(3);
  });
});
