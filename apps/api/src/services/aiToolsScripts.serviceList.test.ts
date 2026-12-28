import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Both tools that list services run without an approval card and give the
 * assistant the same fixed set of fields.
 */

const mocks = vi.hoisted(() => ({
  executeCommand: vi.fn(async (..._args: unknown[]): Promise<Record<string, unknown>> => ({ status: 'completed' })),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  hasDbAccessContext: vi.fn(() => true),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: { select: vi.fn() },
}));
vi.mock('./aiRemoteToolsPolicy', () => ({
  REMOTE_TOOLS_DISABLED_BY_POLICY: 'REMOTE_TOOLS_DISABLED_BY_POLICY',
  checkAiRemoteToolsPolicy: vi.fn(async () => ({ allowed: true })),
  assertAiRemoteToolsAllowed: vi.fn(async () => undefined),
}));
vi.mock('./commandQueue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./commandQueue')>();
  return { ...actual, executeCommand: mocks.executeCommand };
});

import { db } from '../db';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { registerScriptTools } from './aiToolsScripts';

const DEVICE_ID = '33333333-3333-3333-3333-333333333333';
const OTHER = 'example-other-field';
const LISTED = {
  services: [
    {
      name: 'VendorSync', displayName: 'Vendor Sync', status: 'Running', startupType: 'Automatic', account: 'LocalSystem',
      description: 'Keeps files in step', path: `C:\\Vendor\\sync.exe -user svc -p ${OTHER}`,
    },
    { name: 'Spooler', displayName: 'Print Spooler', status: 'Stopped', startupType: 'Manual', commandLine: `x ${OTHER}` },
  ],
  total: 2, page: 1, limit: 50, totalPages: 1,
};

const auth = {
  user: { id: 'u1', email: 'tech@example.com', name: 'A', isPlatformAdmin: false },
  token: {}, partnerId: null, orgId: 'org-1', scope: 'organization', accessibleOrgIds: ['org-1'],
  orgCondition: () => undefined, canAccessOrg: () => true, canAccessSite: () => true,
  aiOrigin: { kind: 'ai_assistant', sessionId: 'test-session' },
} as unknown as AuthContext;

const tools = new Map<string, AiTool>();
registerScriptTools(tools);

const LISTS: [string, string, Record<string, unknown>][] = [
  ['execute_command list_services', 'execute_command', { deviceId: DEVICE_ID, commandType: 'list_services' }],
  ['manage_services list', 'manage_services', { deviceId: DEVICE_ID, action: 'list' }],
];

const run = async (tool: string, input: Record<string, unknown>, result: Record<string, unknown>) => {
  mocks.executeCommand.mockResolvedValueOnce(result);
  const text = await tools.get(tool)!.handler(input, auth) as string;
  return { text, out: JSON.parse(text) };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.select).mockReturnValue({
    from: () => ({ where: () => ({ limit: async () => [{ id: DEVICE_ID, hostname: 'dev1', siteId: null, status: 'online', orgId: 'org-1' }] }) }),
  } as never);
});

describe.each(LISTS)('%s', (_label, tool, input) => {
  it('keeps what identifies a service and leaves every other field out', async () => {
    const { text, out } = await run(tool, input, { status: 'completed', exitCode: 0, commandId: 'cmd-1', stdout: JSON.stringify(LISTED) });
    expect(text).not.toContain(OTHER);
    expect(out).toMatchObject({ status: 'completed', exitCode: 0, commandId: 'cmd-1' });
    const listed = JSON.parse(out.stdout);
    expect(listed.services).toEqual([
      { name: 'VendorSync', displayName: 'Vendor Sync', status: 'Running', startupType: 'Automatic', account: 'LocalSystem', description: 'Keeps files in step' },
      { name: 'Spooler', displayName: 'Print Spooler', status: 'Stopped', startupType: 'Manual' },
    ]);
    expect(listed).toMatchObject({ total: 2, page: 1, limit: 50, totalPages: 1 });
  });

  it.each([
    ['cut-off JSON', `{"services":[{"name":"VendorSync","path":"sync.exe -p ${OTHER}`],
    ['plain text', `VendorSync sync.exe -p ${OTHER}`],
    ['another shape', JSON.stringify({ items: [{ path: `sync.exe -p ${OTHER}` }] })],
    ['a bare list', JSON.stringify([{ path: `sync.exe -p ${OTHER}` }])],
  ])('withholds an answer it cannot read: %s', async (_shape, stdout) => {
    const { text, out } = await run(tool, input, { status: 'completed', stdout, data: { path: OTHER } });
    expect(text).not.toContain(OTHER);
    expect(out.status).toBe('completed');
    expect(out.error).toMatch(/could not be read/i);
  });

  it('passes a failure through', async () => {
    const { out } = await run(tool, input, { status: 'failed', error: 'Device is offline', provenance: 'refused_before_send' });
    expect(out).toMatchObject({ status: 'failed', error: 'Device is offline' });
  });
});

it('leaves the output of every other command alone', async () => {
  const stdout = JSON.stringify({ processes: [{ name: 'a', path: 'C:\\a.exe' }] });
  const { out } = await run('execute_command', { deviceId: DEVICE_ID, commandType: 'list_processes' }, { status: 'completed', stdout });
  expect(out.stdout).toBe(stdout);
});
