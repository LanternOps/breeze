import { describe, expect, it } from 'vitest';
import { failureHintKey, outcomeFromCommand, uninstallKey } from './softwareUninstallOutcome';

describe('outcomeFromCommand', () => {
  it('treats pending and sent as running', () => {
    expect(outcomeFromCommand({ id: 'a', status: 'pending' })?.state).toBe('running');
    expect(outcomeFromCommand({ id: 'a', status: 'sent' })?.state).toBe('running');
  });
  it('treats completed as succeeded', () => {
    expect(outcomeFromCommand({ id: 'a', status: 'completed', result: { status: 'completed' } })?.state).toBe('succeeded');
  });
  it('treats completed with result.status failed as failed, keeping the reason', () => {
    const o = outcomeFromCommand({ id: 'a', status: 'completed', result: { status: 'failed', error: 'boom' } });
    expect(o).toMatchObject({ state: 'failed', error: 'boom' });
  });
  it('treats failed / timeout as failed', () => {
    expect(outcomeFromCommand({ id: 'a', status: 'failed', result: { error: 'x' } })?.error).toBe('x');
    expect(outcomeFromCommand({ id: 'a', status: 'timeout' })?.hintKey).toBe('timeout');
  });
  it('returns null for rows without id or status', () => {
    expect(outcomeFromCommand(null)).toBeNull();
    expect(outcomeFromCommand({ status: 'failed' })).toBeNull();
  });
});

describe('failureHintKey', () => {
  it('maps known agent errors and ignores unrelated numbers', () => {
    expect(failureHintKey('msiexec exit code 1618', 'failed')).toBe('anotherInstall');
    expect(failureHintKey('msiexec exited with 1602', 'failed')).toBe('cancelledOrInUse');
    expect(failureHintKey('refusing to guess silent switches', 'failed')).toBe('noSilentMode');
    expect(failureHintKey('path C:\\build1603\\x timeout.exe missing', 'failed')).toBeUndefined();
  });
});

it('uninstallKey separates name and version', () => {
  expect(uninstallKey('a', 'b c')).not.toBe(uninstallKey('a b', 'c'));
});
