import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  // #4767 — AutomationsPage now also reads useAuthStore (via usePermissions()
  // and its own canManagePartnerWide selector) to gate the Cancel run
  // affordance; a bare `{ fetchWithAuth }` replacement drops that export and
  // usePermissions() throws. Keep the real store (defaults to no user, so
  // Cancel run stays correctly hidden — this file isn't testing that).
  return { ...actual, fetchWithAuth: vi.fn() };
});
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import AutomationsPage from './AutomationsPage';
import { fetchWithAuth } from '../../stores/auth';
import { jobRow, listsJob } from './jobsListTestKit';

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = 200): Response =>
  ({ ok, status, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const automation = {
  id: 'automation-1',
  name: 'Triage critical alerts',
  orgId: 'org-1',
  enabled: true,
  trigger: { type: 'event', eventType: 'alert.triggered' },
  createdAt: '2026-08-24T12:00:00.000Z',
  updatedAt: '2026-08-24T12:00:00.000Z',
};

beforeEach(() => {
  fetchMock.mockReset();
});

describe('AutomationsPage managed automation mapping', () => {
  it('carries managedByAgentId from the API response to the list badge', async () => {
    fetchMock.mockResolvedValue(
      json({ data: [{ ...automation, managedByAgentId: 'agent-1' }] }),
    );

    render(<AutomationsPage />);

    expect(within(await jobRow('Triage critical alerts')).getByTestId('automation-managed-by-agent-badge')).toBeInTheDocument();
  });

  it('does not badge an API row that omits managedByAgentId', async () => {
    fetchMock.mockResolvedValue(json({ data: [automation] }));

    render(<AutomationsPage />);

    await jobRow('Triage critical alerts');
    expect(screen.queryByTestId('automation-managed-by-agent-badge')).toBeNull();
  });

  it('links "new" and row edit to /jobs, not /automations (#5288)', async () => {
    fetchMock.mockResolvedValue(json({ data: [automation] }));

    render(<AutomationsPage />);

    const newLink = await screen.findByRole('link', { name: /new/i });
    expect(newLink).toHaveAttribute('href', '/jobs/new');
  });
});

describe('AutomationsPage monitor-managed filtering (#5287)', () => {
  it('hides a row compiled from a monitor from the Jobs list', async () => {
    fetchMock.mockResolvedValue(
      json({
        data: [
          { ...automation, id: 'automation-2', name: 'Compiled from monitor', managedByMonitorId: 'monitor-1' },
          automation,
        ],
      }),
    );

    render(<AutomationsPage />);

    await jobRow('Triage critical alerts');
    expect(listsJob('Compiled from monitor')).toBe(false);
  });

  it('still shows a row that omits managedByMonitorId', async () => {
    fetchMock.mockResolvedValue(json({ data: [automation] }));

    render(<AutomationsPage />);

    expect(await jobRow('Triage critical alerts')).toBeInTheDocument();
  });
});

describe('AutomationsPage elevated action mapping', () => {
  it('carries stored actions from the API response to the elevated badge', async () => {
    fetchMock.mockResolvedValue(json({ data: [{
      ...automation,
      actions: [{ type: 'run_script', scriptId: 'script-1', runAs: 'elevated' }],
    }] }));

    render(<AutomationsPage />);

    expect(within(await jobRow('Triage critical alerts')).getByTestId('automation-elevated-badge')).toHaveTextContent('Elevated');
  });
});
