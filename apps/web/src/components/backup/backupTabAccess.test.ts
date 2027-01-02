import { describe, expect, it } from 'vitest';
import { mayReadTab } from './backupTabAccess';

const can = (...grants: string[]) => (resource: string, action: string) => grants.includes(`${resource}:${action}`);

describe('which backup tabs a role can read', () => {
  it.each([
    ['snapshots', ['backup:read'], true],
    ['snapshots', ['organizations:read'], false],
    ['profiles', ['organizations:read'], false],
    ['mssql', ['organizations:read'], true],
    ['mssql', ['backup:read'], false],
    ['sla', ['backup:read'], true],
    ['sla', ['organizations:read'], true],
    ['overview', [], false],
    // Its restore part asks for another permission than its list of machines.
    ['hyperv', ['backup:read'], true],
  ] as const)('%s with %j: %s', (tab, grants, allowed) => {
    expect(mayReadTab(tab, can(...grants))).toBe(allowed);
  });

  it.each(['overview', 'verification', 'vault', 'sla'] as const)('%s is read with backup:read only inside the own organization', (tab) => {
    expect(mayReadTab(tab, can('backup:read'), false)).toBe(false);
    expect(mayReadTab(tab, can('backup:read'), true)).toBe(true);
    expect(mayReadTab(tab, can('organizations:read'), false)).toBe(true);
  });
});
