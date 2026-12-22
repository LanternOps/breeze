import { describe, expect, it, vi } from 'vitest';

vi.mock('./toolSources/resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./toolSources/resolver')>();
  return { ...actual, resolveTenantToolsForOwner: vi.fn(async () => []) };
});
vi.mock('./flows/ownedReferences', () => ({
  findOwnedScriptIds: vi.fn(async () => new Set()),
  findOwnedDeviceGroupIds: vi.fn(async () => new Set()),
  findOwnedDeviceIds: vi.fn(async () => new Set()),
  findOwnedNotificationChannel: vi.fn(),
}));

import { FLOW_LIMITS } from '@breeze/shared';
import { validateFlowDocument } from './flowValidator';

const ORG_OWNER = { owner: { orgId: '11111111-1111-4111-8111-111111111111', partnerId: '22222222-2222-4222-8222-222222222222' } };
const DEVICE = '44444444-4444-4444-8444-444444444444';

describe('validateFlowDocument — pattern checks across many steps', () => {
  it('validates a flow whose every step carries a slow output pattern within a bounded time', async () => {
    const steps = Array.from({ length: FLOW_LIMITS.maxSteps }, (_, i) => ({
      id: `s${i}`,
      tool: 'propose_script',
      input: {
        language: 'powershell',
        content: 'Get-Service',
        goal: 'check',
        expectedEffect: 'none',
        deviceIds: [DEVICE],
        verification: { kind: 'output_matches', regex: `(?<g${i}>a|[a])+$` },
      },
    }));
    await new Promise((resolve) => setImmediate(resolve));
    const started = Date.now();
    const result = await validateFlowDocument(
      { version: 1, name: 'Many patterns', trigger: { type: 'manual' }, steps },
      ORG_OWNER,
    );
    const elapsed = Date.now() - started;
    expect(result.valid).toBe(false);
    expect(result.issues.filter((i) => i.code === 'input_invalid').length).toBe(FLOW_LIMITS.maxSteps);
    expect(elapsed).toBeLessThan(1_500);
  }, 60_000);
});
