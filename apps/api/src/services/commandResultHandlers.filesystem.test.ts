import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// §13 row 9. filesystem_analysis is dispatched with preferHeartbeat: false, so
// its result normally arrives over the WebSocket — and the WS leg dispatches
// ONLY this registry. Without an entry here the scan completes, the agent's
// payload is discarded, and the Disk Cleanup tab stays empty with no error.

const read = (p: string) => readFileSync(join(__dirname, p), 'utf8');

/**
 * Extract the literal entries of a `const <name> = new Set([...])` declaration
 * from source. Copied from scriptCancellation.registration.test.ts — see that
 * file for why this is a source-text extraction rather than an import: the Set
 * is module-private in a route file whose static import graph is deliberately
 * too heavy for a unit test to pull in.
 */
function setLiteralEntries(source: string, name: string): string[] {
  const start = source.indexOf(`const ${name} = new Set([`);
  if (start === -1) throw new Error(`${name} declaration not found — did it move or get renamed?`);
  const stripped = source.slice(source.indexOf('[', start) + 1).replace(/\/\/[^\n]*/g, '');
  const close = stripped.indexOf(']');
  if (close === -1) throw new Error(`${name} literal is not a single flat array`);
  const entries = [...stripped.slice(0, close).matchAll(/'([^']+)'/g)].map(m => m[1]!);
  if (entries.length === 0) throw new Error(`${name} parsed to zero entries — the extractor is broken, not the list`);
  return entries;
}

vi.mock('../routes/agents/helpers', () => ({
  handleFilesystemAnalysisCommandResult: vi.fn(async () => {}),
}));

vi.mock('./sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

vi.mock('../db', () => ({
  runOutsideDbContext: (fn: () => unknown) => fn(),
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({ limit: vi.fn(async () => [{ orgId: 'org-123' }]) })),
      })),
    })),
  },
}));

import { db } from '../db';
import { commandResultHandlers } from './commandResultHandlers';
import { handleFilesystemAnalysisCommandResult } from '../routes/agents/helpers';
import { captureException, captureMessage } from './sentry';

describe('filesystem_analysis result handler registration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is registered, so the WebSocket leg persists the snapshot', () => {
    expect(commandResultHandlers['filesystem_analysis']).toBeTypeOf('function');
  });

  // §13 row 9's fix is specifically that the WS leg (this registry) handles
  // filesystem_analysis. It is dispatched with preferHeartbeat: false, so it
  // must stay OFF the HTTP-polling registry too — being in both would run the
  // result handler twice for an HTTP-polling agent (double snapshot writes).
  it('is not ALSO in REGISTRY_DISPATCHED_COMMAND_TYPES (HTTP-polling leg)', () => {
    const entries = setLiteralEntries(read('../routes/agents/commands.ts'), 'REGISTRY_DISPATCHED_COMMAND_TYPES');
    expect(entries).not.toContain('filesystem_analysis');
  });

  it('forwards the command and the device org to the existing handler', async () => {
    const command = {
      id: 'cmd-1',
      deviceId: 'dev-1',
      type: 'filesystem_analysis',
      payload: { path: '/', trigger: 'on_demand', scanMode: 'baseline' },
    } as never;
    const result = { status: 'completed', stdout: '{"path":"/"}' } as never;

    await commandResultHandlers['filesystem_analysis']!({
      agentId: 'agent-1',
      command,
      commandId: 'cmd-1',
      result,
      resolvedDeviceId: 'dev-1',
      stdout: '{"path":"/"}',
    });

    expect(handleFilesystemAnalysisCommandResult).toHaveBeenCalledWith(command, result, 'org-123', 'agent-1');
  });

  it('returns the delivery the handler owes, so the WebSocket transport runs it after commit (#14401)', async () => {
    const owed = { kind: 'afterCommit' as const, label: 'continuation', run: async () => {} };
    vi.mocked(handleFilesystemAnalysisCommandResult).mockResolvedValueOnce(owed);
    await expect(commandResultHandlers['filesystem_analysis']!({
      agentId: 'agent-1',
      command: { id: 'cmd-1', deviceId: 'dev-1', type: 'filesystem_analysis', payload: {} } as never,
      commandId: 'cmd-1',
      result: { status: 'completed', stdout: '{"path":"/"}' } as never,
      resolvedDeviceId: 'dev-1',
      stdout: '{"path":"/"}',
    })).resolves.toBe(owed);
  });

  // An unknown device was warned about and silently dropped, with no Sentry
  // trail — an on-call engineer had only the console log (which most
  // deployments don't ship) to notice a scan result was orphaned.
  it('reports an unknown device to Sentry, not just a console warning', async () => {
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
      }),
    } as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const command = {
      id: 'cmd-2',
      deviceId: 'dev-missing',
      type: 'filesystem_analysis',
      payload: { path: '/', trigger: 'on_demand', scanMode: 'baseline' },
    } as never;
    const result = { status: 'completed', stdout: '{"path":"/"}' } as never;

    await commandResultHandlers['filesystem_analysis']!({
      agentId: 'agent-1',
      command,
      commandId: 'cmd-2',
      result,
      resolvedDeviceId: 'dev-missing',
      stdout: '{"path":"/"}',
    });

    expect(handleFilesystemAnalysisCommandResult).not.toHaveBeenCalled();
    // #8024: an exception's value and these untagged ids were scrubbed, so the
    // drop reached Sentry contentless. A registered event code survives.
    expect(captureException).not.toHaveBeenCalled();
    expect(captureMessage).toHaveBeenCalledWith(expect.any(String), {
      eventCode: 'filesystem_analysis_result_unknown_device',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cmd-2'));
    warn.mockRestore();
  });
});

vi.mock('./filesystemCleanupRuns', () => ({ recordLateCleanupResult: vi.fn(async () => 'recorded') }));

describe('file_delete cleanup result ingestion', () => {
  it('is dispatched by both transports', () => {
    expect(commandResultHandlers.file_delete).toBeTypeOf('function');
    expect(setLiteralEntries(read('../routes/agents/commands.ts'), 'REGISTRY_DISPATCHED_COMMAND_TYPES')).toContain('file_delete');
  });

  it.each(['completed', 'failed'])('records %s with the authorized command id and payload run', async (status) => {
    const { recordLateCleanupResult } = await import('./filesystemCleanupRuns');
    vi.mocked(recordLateCleanupResult).mockClear();
    await commandResultHandlers.file_delete!({
      agentId: 'agent', resolvedDeviceId: 'dev', commandId: 'authorized-id', stdout: undefined,
      command: { type: 'file_delete', payload: { cleanupRunId: 'run', path: '/tmp/a' } } as never,
      result: { status, error: 'detail' } as never,
    });
    expect(recordLateCleanupResult).toHaveBeenCalledWith(expect.objectContaining({
      cleanupRunId: 'run', commandId: 'authorized-id', path: '/tmp/a', status, error: 'detail', completedAt: expect.any(Date),
    }));
  });

  it('ignores ordinary file deletes', async () => {
    const { recordLateCleanupResult } = await import('./filesystemCleanupRuns');
    vi.mocked(recordLateCleanupResult).mockClear();
    await commandResultHandlers.file_delete!({
      agentId: 'agent', resolvedDeviceId: 'dev', commandId: 'cmd', stdout: undefined,
      command: { type: 'file_delete', payload: { path: '/tmp/a' } } as never,
      result: { status: 'completed' } as never,
    });
    expect(recordLateCleanupResult).not.toHaveBeenCalled();
  });
});

// The websocket runs every handler of the registry. A type the HTTP route
// neither lists nor handles inline has its result dropped there without a trace.
describe('every registered result handler also runs over HTTP', () => {
  /** Handled by a branch of their own in the route, so listing them too would run them twice. */
  const INLINE = [
    'backup_verify', 'backup_test_restore', 'backup_restore', 'bmr_recover', 'vm_restore_from_backup', 'vm_instant_boot', 'vault_sync',
    'sensitive_data_scan', 'encrypt_file', 'secure_delete_file', 'quarantine_file', 'cis_benchmark', 'apply_cis_remediation',
    'security_collect_status', 'security_scan', 'security_threat_quarantine', 'security_threat_remove', 'security_threat_restore',
    'filesystem_analysis',
  ];

  it('through the route\'s list or a branch of its own, never both', () => {
    const listed = setLiteralEntries(read('../routes/agents/commands.ts'), 'REGISTRY_DISPATCHED_COMMAND_TYPES');
    expect([...listed, ...INLINE].sort()).toEqual(Object.keys(commandResultHandlers).sort());
  });
});
