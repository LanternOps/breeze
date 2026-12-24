import { describe, expect, it } from 'vitest';
import { backupJobKind } from './backupJobKind';

describe('backupJobKind', () => {
  it.each([
    [{ backupMode: 'file', backupType: 'file' }, 'file'],
    [{ backupMode: null, backupType: 'file' }, 'file'],
    [{ backupMode: null, backupType: null }, 'file'],
    [{ backupMode: 'mssql', backupType: 'file' }, 'mssql'],
    [{ backupMode: null, backupType: 'database' }, 'mssql'],
    [{ backupMode: 'hyperv', backupType: 'file' }, 'hyperv'],
    [{ backupMode: null, backupType: 'application' }, 'hyperv'],
    [{ backupMode: 'system_image', modeTargets: { wholeMachine: true } }, 'system_image'],
    [{ backupMode: 'system_image', modeTargets: { includeSystemState: true, wholeMachine: false } }, 'system_state'],
    [{ backupMode: 'system_image', modeTargets: null }, 'system_image'],
    [{ backupMode: null, backupType: 'system_image' }, 'system_image'],
  ])('%o is %s', (job, kind) => {
    expect(backupJobKind({ backupMode: null, backupType: null, modeTargets: null, ...job })).toBe(kind);
  });
});
