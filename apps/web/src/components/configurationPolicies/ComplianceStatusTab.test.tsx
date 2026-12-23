import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ComplianceStatusTab from './ComplianceStatusTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('ComplianceStatusTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches policy compliance and renders the summary + per-device rows', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            id: 'c1',
            configItemName: 'Disk Space Minimum',
            deviceId: 'dev-1',
            status: 'non_compliant',
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-1',
          },
          {
            id: 'c2',
            configItemName: 'OS Version',
            deviceId: 'dev-2',
            status: 'compliant',
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-2',
          },
        ],
        overall: { total: 2, compliant: 1, nonCompliant: 1, unknown: 0 },
        pagination: { page: 1, limit: 50, total: 2 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    await screen.findByText('DESKTOP-1');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/policies/pol-1/compliance');
    expect(screen.getByText('DESKTOP-2')).toBeInTheDocument();
    expect(screen.getByText('Disk Space Minimum')).toBeInTheDocument();
    // "Compliant"/"Non-compliant" appear in both the summary cards and the row
    // status badges, so assert presence via getAllByText.
    expect(screen.getAllByText('Non-compliant').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Compliant').length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('compliance-status-row')).toHaveLength(2);
    // What the numbers cover is said next to them.
    expect(screen.getByTestId('compliance-status-coverage')).toHaveTextContent(
      "last results of the policy's current rules. A device that left the policy keeps its last result here.",
    );
  });

  // Strix (PR #12184): a rule set left uncollected by the per-org probe cap is
  // stored as `pending`, and must not read as "not evaluated yet".
  it('shows "Not collected (probe limit)" instead of Pending for a probe-cap rule set', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            id: 'c1',
            configItemName: 'Firewall on',
            deviceId: 'dev-1',
            status: 'pending',
            details: {
              ruleResults: [
                { ruleType: 'registry_check', passed: null, message: 'Not assessed', data: { outcome: 'not_collected', reason: 'probe_cap' } },
              ],
            },
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-1',
          },
          {
            id: 'c2',
            configItemName: 'Firewall on',
            deviceId: 'dev-2',
            status: 'pending',
            details: {},
            lastCheckedAt: null,
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-2',
          },
        ],
        overall: { total: 2, compliant: 0, nonCompliant: 0, unknown: 2 },
        pagination: { page: 1, limit: 50, total: 2 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    await screen.findByText('DESKTOP-1');
    const rows = screen.getAllByTestId('compliance-status-row');
    expect(rows[0]).toHaveTextContent('Not collected (probe limit)');
    expect(rows[0]).not.toHaveTextContent('Pending');
    expect(rows[1]).toHaveTextContent('Pending');
    expect(screen.getAllByTestId('compliance-status-probe-limit')).toHaveLength(1);
  });

  it('says that the list is cut but the numbers cover every result', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            id: 'c1',
            configItemName: 'Disk Space Minimum',
            deviceId: 'dev-1',
            status: 'compliant',
            lastCheckedAt: '2026-06-24T10:00:00.000Z',
            updatedAt: '2026-06-24T10:00:00.000Z',
            deviceHostname: 'DESKTOP-1',
          },
        ],
        overall: { total: 120, compliant: 90, nonCompliant: 30, unknown: 0 },
        pagination: { page: 1, limit: 50, total: 120 },
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    const note = await screen.findByTestId('compliance-status-partial');
    expect(note).toHaveTextContent('The list shows the first 1 of 120 results. The numbers cover all of them.');
    expect(screen.getByText('90')).toBeInTheDocument();
  });

  // The API has no compliance status for a policy without an organization.
  it('says in words that a policy managed by the MSP has no status here, without asking the API', () => {
    render(<ComplianceStatusTab policyId="pol-1" mspManaged />);

    expect(screen.getByTestId('compliance-status-unavailable')).toHaveTextContent(
      'Compliance status is not available here for a policy managed by the MSP.'
    );
    expect(screen.queryByTestId('compliance-status-error')).toBeNull();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('links each row to its device record, naming it by id when no hostname is present', async () => {
    const base = {
      configItemName: 'OS Version',
      status: 'compliant',
      lastCheckedAt: null,
      updatedAt: '2026-06-24T10:00:00.000Z',
    };
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { ...base, id: 'c1', deviceId: 'dev-1', deviceHostname: 'DESKTOP-1' },
          { ...base, id: 'c2', deviceId: 'dev-2', deviceHostname: null },
        ],
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    expect(await screen.findByRole('link', { name: 'DESKTOP-1' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.getByRole('link', { name: 'dev-2' })).toHaveAttribute('href', '/devices/dev-2');
  });

  it('names a device by its display name, keeping the hostname fallback and the id for a gone device (#14589)', async () => {
    const base = {
      configItemName: 'OS Version',
      status: 'compliant',
      lastCheckedAt: null,
      updatedAt: '2026-06-24T10:00:00.000Z',
    };
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          { ...base, id: 'c1', deviceId: 'dev-1', deviceHostname: 'DESKTOP-1', deviceDisplayName: 'Front desk' },
          { ...base, id: 'c2', deviceId: 'dev-2', deviceHostname: 'DESKTOP-2', deviceDisplayName: null },
          { ...base, id: 'c3', deviceId: 'dev-3', deviceHostname: null, deviceDisplayName: null },
        ],
      })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    expect(await screen.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(screen.queryByRole('link', { name: 'DESKTOP-1' })).toBeNull();
    expect(screen.getByText('DESKTOP-1')).toHaveAttribute('title', 'DESKTOP-1');
    expect(screen.getByRole('link', { name: 'DESKTOP-2' })).toHaveAttribute('href', '/devices/dev-2');
    expect(screen.getByRole('link', { name: 'dev-3' })).toHaveAttribute('href', '/devices/dev-3');
  });

  it('renders an empty state when there are no compliance results', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({ data: [], overall: { total: 0, compliant: 0, nonCompliant: 0, unknown: 0 } })
    );

    render(<ComplianceStatusTab policyId="pol-1" />);

    expect(await screen.findByTestId('compliance-status-empty')).toBeInTheDocument();
  });

  it('renders an error state when the request fails', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({}, false, 500));

    render(<ComplianceStatusTab policyId="pol-1" />);

    await waitFor(() => {
      expect(screen.getByTestId('compliance-status-error')).toBeInTheDocument();
    });
  });
});
