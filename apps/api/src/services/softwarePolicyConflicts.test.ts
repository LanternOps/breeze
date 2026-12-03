import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolveMock, whereMock } = vi.hoisted(() => ({
  resolveMock: vi.fn(async (_deviceIds: readonly string[]) => new Map<
    string, { legacy: null; additive: string[]; additiveEnabled: boolean }
  >()),
  whereMock: vi.fn(async (_condition: unknown) => [] as Array<{ id: string; mode: string; rules: unknown }>),
}));
vi.mock('./featureConfigResolver', () => ({ resolveSoftwarePolicyAssignmentsForDevices: resolveMock }));
vi.mock('../db', () => ({ db: { select: () => ({ from: () => ({ where: whereMock }) }) } }));

import { getSoftwarePolicyEvaluationRulesForDevices } from './softwarePolicyConflicts';
import { PgDialect } from 'drizzle-orm/pg-core';

describe('additive software policy rule scope', () => {
  beforeEach(() => vi.clearAllMocks());

  it('leaves legacy assignments under the single-policy evaluation', async () => {
    resolveMock.mockResolvedValueOnce(new Map([
      ['legacy-device', { legacy: null, additive: ['org-default-blocklist'], additiveEnabled: false }],
    ]));
    expect(await getSoftwarePolicyEvaluationRulesForDevices(['legacy-device'])).toEqual(new Map());
    expect(whereMock).not.toHaveBeenCalled();
  });

  it('loads matched active policies in one batch and keeps each device’s rule set scoped', async () => {
    const deviceIds = ['device-1', 'device-2'];
    resolveMock.mockResolvedValueOnce(new Map([
      ['device-1', { legacy: null, additive: ['partner-allowlist', 'org-default-blocklist', 'audit'], additiveEnabled: true }],
      ['device-2', { legacy: null, additive: ['partner-allowlist'], additiveEnabled: true }],
    ]));
    whereMock.mockResolvedValueOnce([
      { id: 'partner-allowlist', mode: 'allowlist', rules: { software: [{ name: 'Required' }] } },
      { id: 'org-default-blocklist', mode: 'blocklist', rules: { software: [{ name: 'Prohibited*' }] } },
      { id: 'audit', mode: 'audit', rules: { software: [{ name: 'Audited' }] } },
    ]);

    expect(await getSoftwarePolicyEvaluationRulesForDevices(deviceIds)).toEqual(new Map([
      ['device-1', {
        activePolicyIds: ['partner-allowlist', 'org-default-blocklist', 'audit'],
        peerAllowRules: [{ name: 'Required' }],
        blockedRules: [{ name: 'Prohibited*' }],
      }],
      ['device-2', {
        activePolicyIds: ['partner-allowlist'],
        peerAllowRules: [{ name: 'Required' }],
        blockedRules: [],
      }],
    ]));
    expect(resolveMock).toHaveBeenCalledExactlyOnceWith(deviceIds);
    expect(whereMock).toHaveBeenCalledTimes(1);
    const query = new PgDialect().sqlToQuery(whereMock.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0]);
    expect(query.params).toEqual(['partner-allowlist', 'org-default-blocklist', 'audit', true]);
  });
});
