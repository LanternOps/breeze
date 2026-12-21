import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: { user: null }) => unknown) => (sel ? sel({ user: null }) : { user: null }),
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => ({ scope: 'organization', partnerId: null, orgId: 'org-1' }) };
});
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, organizations: [] };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});

import ComplianceDashboard from './ComplianceDashboard';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function serveViolations(violations: unknown[], extra: Record<string, unknown> = {}) {
  fetchMock.mockImplementation((url: string) => {
    if (url.startsWith('/software-policies/compliance/overview'))
      return Promise.resolve(json({ total: 1, compliant: 0, violations: 1, unknown: 0 }));
    if (url.startsWith('/software-policies/violations'))
      return Promise.resolve(
        json({
          data: [
            {
              device: { id: 'd1', hostname: 'host-1' },
              compliance: { policyId: 'p1', violations, lastChecked: '2026-10-22T10:00:00Z', ...extra },
            },
          ],
        }),
      );
    return Promise.resolve(json({ data: [] }));
  });
}

// #14640: the automatic uninstall's status is a label, not the raw stored word.
describe('ComplianceDashboard: uninstall remediation status', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['gave_up', 'Remediation: Gave up after 5 attempts'],
    ['pending', 'Remediation: Uninstall queued'],
    ['in_progress', 'Remediation: Uninstalling…'],
    ['completed', 'Remediation: Uninstalled'],
    ['failed', 'Remediation: Uninstall failed'],
    ['none', 'Remediation: none'],
  ])('shows %s as "%s"', async (status, text) => {
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: status });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('shows an unknown status as it is stored', async () => {
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: 'something_new' });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());
    expect(screen.getByText('Remediation: something_new')).toBeInTheDocument();
  });
});
