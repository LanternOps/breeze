import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbAccessContext: vi.fn(),
  withDbTransactionIfHeld: vi.fn(),
  db: { select: vi.fn() },
}));

import { backupFailureFields } from './backupFailureSummary';
import { withFailureFields } from './aiToolsBackup';

// #13805: one implementation of the failure reason, shared by the jobs route
// (device Backup tab) and the AI tools.
describe('backupFailureFields', () => {
  const reason = 'file upload failed: storage session: renew rejected with status 410';
  const scanWarnings = 'walk error for C:\\Data\\locked: Access is denied.\nwalk error for C:\\Data\\other: Access is denied.';

  it('takes the last line, not the scan warnings before it', () => {
    expect(backupFailureFields({ status: 'failed', errorLog: `${scanWarnings}\n${reason}` })).toEqual({
      failureCategory: 'storage',
      failureCause: 'storage_session_expired',
      failureSummary: reason,
    });
  });

  it('drops the inline file-index note from the reason', () => {
    const note = 'snapshot file index omitted (17950 entries): the result exceeded the 4934464 byte server result budget, so per-file restore browsing is unavailable for this snapshot';
    const out = backupFailureFields({ status: 'failed', errorLog: `${scanWarnings}\n${reason} || bounded: ${note}` });
    expect(out.failureSummary).toBe(reason);
  });

  it('summarises completed_with_errors, partial and cancelled runs, which carry a category', () => {
    expect(backupFailureFields({ status: 'completed_with_errors', errorLog: 'a.txt: in use\nb.txt: in use' }).failureSummary).toBe('b.txt: in use');
    expect(backupFailureFields({ status: 'partial', errorLog: 'a.txt: in use' }).failureSummary).toBe('a.txt: in use');
    expect(backupFailureFields({ status: 'cancelled', errorLog: 'Cancelled by user' }).failureSummary).toBe('Cancelled by user');
  });

  it('is null for a run that did not fail, or has no text', () => {
    expect(backupFailureFields({ status: 'completed', errorLog: 'VSS could not be created' }).failureSummary).toBeNull();
    expect(backupFailureFields({ status: 'running', errorLog: null }).failureSummary).toBeNull();
    expect(backupFailureFields({ status: 'failed', errorLog: null })).toEqual({
      failureCategory: 'unknown',
      failureCause: null,
      failureSummary: null,
    });
  });

  it('gives the AI tools exactly the same answer', () => {
    for (const job of [
      { status: 'failed', errorLog: `${scanWarnings}\n${reason}` },
      { status: 'completed_with_errors', errorLog: 'a.txt: in use' },
      { status: 'completed', errorLog: null },
    ]) {
      const { failureCategory, failureCause, failureSummary } = withFailureFields(job);
      expect({ failureCategory, failureCause, failureSummary }).toEqual(backupFailureFields(job));
    }
  });
});

it('uses the startup marker even if an earlier line mentions storage', () => {
  const job = {status: 'failed', errorLog: 'storage session expired\nRun interrupted', agentRestarted: true};
  expect(backupFailureFields(job)).toEqual({
    failureCategory: 'cancelled', failureCause: 'agent_restarted', failureSummary: 'Run interrupted',
  });
});

it('keeps the same restart cause in assistant output and omits the internal marker', () => {
  const out = withFailureFields({status: 'failed', errorLog: 'Run interrupted', agentRestarted: true});
  expect(out.failureCause).toBe('agent_restarted');
  expect(out).not.toHaveProperty('agentRestarted');
});
