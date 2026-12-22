import { describe, expect, it } from 'vitest';
import { preApprovalToolInputRefusal } from './aiToolSchemas';

// #14490: the check a background agent proposal passes before an approval is filed.
describe('preApprovalToolInputRefusal', () => {
  const deviceId = '00000000-0000-4000-8000-000000000001';

  it('refuses a disk_cleanup execute that names categories but no paths', () => {
    const refusal = preApprovalToolInputRefusal('disk_cleanup', {
      action: 'execute', deviceId, categories: ['trash'], maxCandidates: 20,
    });
    expect(refusal).toMatch(/^Invalid input: /);
    expect(refusal).toContain('paths are required for execute action');
  });

  it('admits a disk_cleanup execute with explicit paths', () => {
    expect(preApprovalToolInputRefusal('disk_cleanup', {
      action: 'execute', deviceId, cleanupRunId: '00000000-0000-4000-8000-000000000002', paths: ['/tmp/old.log'],
    })).toBeNull();
  });

  it('refuses a manage_services restart with no service name', () => {
    expect(preApprovalToolInputRefusal('manage_services', { action: 'restart', deviceId }))
      .toMatch(/^Invalid input: .*serviceName is required/);
  });

  it('leaves a tool with no registered schema to its own path', () => {
    for (const name of ['flow__fixit', 'mcp__tenant__tool', 'toString', 'constructor', '__proto__']) {
      expect(preApprovalToolInputRefusal(name, {}), name).toBeNull();
    }
  });
});
