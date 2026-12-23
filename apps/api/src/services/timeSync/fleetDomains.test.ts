import { expect, it, vi } from 'vitest';
import type { TimeSyncFindingCode } from '@breeze/shared';
vi.mock('../../db', () => ({ db: { select: vi.fn() } }));
import { managementFindings, readEnforcement } from './enforcement';
import { healthForFindings } from './findings';
import { healthWithoutPolicy } from './fleetDomains';
import { storedFindings } from './view';

const result = (outcome: string, reason: string | null = null) => ({
  resultId: '11111111-1111-4111-8111-111111111111',
  outcome,
  reason,
  error: null,
  attemptedAt: '2026-09-28T10:00:00Z',
});
const reports = [
  {},
  { ntp: result('failed') },
  { ntp: result('skipped', 'role_unknown') },
  { ntp: result('skipped', 'conflict_gpo') },
  { timezone: result('failed') },
];
const findings: TimeSyncFindingCode[][] = [
  [],
  ['sync_stale'],
  ['source_local_clock'],
  // Codes that a policy decides count only through the live policy.
  ['policy_not_applied'],
  ['timezone_mismatch'],
];

it('knows the health of a device without a report', () => {
  expect(healthWithoutPolicy(null)).toBe('unknown');
});

it('does not count a finding that a policy decides because it is in the stored report', () => {
  const row = {
    findings: ['policy_not_applied', 'policy_conflict_gpo', 'timezone_mismatch'] as TimeSyncFindingCode[],
    findingDetails: {},
    statusMethod: 'provider_api' as const,
    enforcement: {} as never,
    policyManagedValues: [],
  };
  expect(storedFindings(row)).toEqual([]);
  expect(healthWithoutPolicy(row)).toBe('healthy');
});

it('gives a health only where every policy gives that same health', () => {
  let known = 0;
  let open = 0;
  for (const enforcement of reports)
    for (const codes of findings)
      for (const statusMethod of ['provider_api', 'unavailable'] as const) {
        const row = {
          findings: codes,
          findingDetails: {},
          statusMethod,
          enforcement: enforcement as never,
          policyManagedValues: [],
        };
        const all = new Set(
          [true, false].flatMap((enforceNtp) =>
            [true, false].flatMap((timezoneAutoFix) =>
              [true, false].map((timezoneMismatch) =>
                healthForFindings(
                  [
                    ...storedFindings(row),
                    ...managementFindings(readEnforcement(enforcement), [], {
                      enforceNtp,
                      timezoneAutoFix,
                    }),
                    ...(timezoneMismatch
                      ? [{ code: 'timezone_mismatch' as const, severity: 'info' as const, detail: {} }]
                      : []),
                  ],
                  statusMethod,
                ),
              ),
            ),
          ),
        );
        const health = healthWithoutPolicy(row);
        if (health === null) {
          open += 1;
          expect(all.size).toBeGreaterThan(1);
        } else {
          known += 1;
          expect([...all]).toEqual([health]);
        }
      }
  expect(known).toBeGreaterThan(0);
  expect(open).toBeGreaterThan(0);
});
