import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ({ isPartnerScope: false, defaultOwnerScope: 'organization' }),
}));

import { fetchWithAuth } from '@/stores/auth';
import CisBaselinesTab from './CisBaselinesTab';
import CisComplianceTab from './CisComplianceTab';
import CisRemediationsTab from './CisRemediationsTab';

const baseline = (i: number) => ({
  id: `b${i}`, name: `Baseline ${i}`, orgId: 'o', partnerId: null, osType: 'windows', level: 'l1',
  benchmarkVersion: '1', isActive: true, scanSchedule: null,
});
const remediation = (i: number) => ({
  id: `r${i}`, deviceId: `d${i}`, deviceHostname: `Host ${i}`, checkId: '1.1.1', status: 'completed',
  approvalStatus: 'approved', createdAt: '2026-10-01T00:00:00.000Z',
});
const compliance = (i: number) => ({
  result: { id: `c${i}`, score: 50, failedChecks: 1, totalChecks: 2, passedChecks: 1, checkedAt: '2026-10-01T00:00:00.000Z', findings: [] },
  baseline: { id: 'b1', name: 'Baseline 1', osType: 'windows', level: 'l1' },
  device: { id: `d${i}`, hostname: `Host ${i}`, displayName: null, osType: 'windows' },
});

describe.each([
  ['baselines', () => <CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />, baseline, 'Baseline 1', false],
  ['compliance', () => <CisComplianceTab refreshKey={0} />, compliance, 'Host 1', true],
  ['remediations', () => <CisRemediationsTab refreshKey={0} />, remediation, 'Host 1', false],
] as const)('the CIS %s list', (_name, draw, row, first, searches) => {
  const serve = (total: number) =>
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true, status: 200, statusText: 'OK',
      json: async () => ({ data: [row(1), row(2)], pagination: { page: 1, limit: 200, total } }),
    } as unknown as Response);
  beforeEach(() => vi.mocked(fetchWithAuth).mockReset());

  it('says that it stops before the end', async () => {
    serve(540);
    render(draw());
    const notice = await screen.findByTestId('cis-list-cap');
    expect(notice).toHaveTextContent('Showing 2 of 540');
    if (searches) expect(notice).toHaveTextContent(/search.*only these rows/i);
  });

  it('says nothing when it holds all rows', async () => {
    serve(2);
    render(draw());
    await waitFor(() => expect(screen.getAllByText(first).length).toBeGreaterThan(0));
    expect(screen.queryByTestId('cis-list-cap')).toBeNull();
  });
});
