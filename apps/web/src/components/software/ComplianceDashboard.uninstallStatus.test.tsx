import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (sel?: (s: unknown) => unknown) => {
    const state = { user: { permissions: [{ resource: 'devices', action: '*' }] } };
    return sel ? sel(state) : state;
  },
}));
vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: () => ({ scope: 'organization', partnerId: null, orgId: 'org-1' }), useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'organization', partnerId: null, orgId: 'org-1' } }) };
});
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org-1', allOrgs: false, organizations: [] };
  return { useOrgStore: (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state) };
});

import ComplianceDashboard from './ComplianceDashboard';
import { LONG_NO_SILENT_UNINSTALLER_REASON } from './removal/longReason.fixture';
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

// #14794: the last recorded reason beside a failed or given-up automatic
// uninstall, worded as the drawer's Removal column words it when it can be.
describe('ComplianceDashboard: the reason beside a failed or given-up uninstall', () => {
  beforeEach(() => vi.clearAllMocks());

  const NO_SILENT = 'Example App has no QuietUninstallString; refusing to guess silent switches';

  it('gives a recognized reason its translated hint, with the stored message on hover', async () => {
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: 'gave_up', lastRemediationError: NO_SILENT });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());

    expect(screen.getByText('Remediation: Gave up after 5 attempts')).toBeInTheDocument();
    const reason = screen.getByTestId('remediation-reason-d1');
    expect(reason).toHaveTextContent('No silent uninstaller: remove it by hand or with a script');
    expect(reason).toHaveAttribute('title', NO_SILENT);
  });

  it('gives the reason of a real agent its hint although the package manager\'s output comes first (#14839)', async () => {
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: 'failed', lastRemediationError: LONG_NO_SILENT_UNINSTALLER_REASON });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());

    expect(screen.getByTestId('remediation-reason-d1')).toHaveTextContent('No silent uninstaller: remove it by hand or with a script');
  });

  it('shows an unrecognized reason as stored, truncated, the full text on hover and reachable by focus', async () => {
    const message = 'MsiExec returned 1603: a fatal error occurred during the removal of the product';
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: 'failed', lastRemediationError: message });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());

    const reason = screen.getByTestId('remediation-reason-d1');
    expect(reason).toHaveTextContent(message);
    expect(reason).toHaveAttribute('title', message);
    expect(reason).toHaveAttribute('tabindex', '0');
    expect(reason.className).toContain('truncate');
  });

  it.each(['none', 'pending', 'completed'])('shows no reason beside %s', async (status) => {
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: status, lastRemediationError: NO_SILENT });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());
    expect(screen.queryByTestId('remediation-reason-d1')).not.toBeInTheDocument();
  });

  it('shows no reason when none was recorded', async () => {
    serveViolations([{ type: 'unauthorized' }], { remediationStatus: 'gave_up', lastRemediationError: null });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByText('host-1')).toBeInTheDocument());
    expect(screen.queryByTestId('remediation-reason-d1')).not.toBeInTheDocument();
  });
});
