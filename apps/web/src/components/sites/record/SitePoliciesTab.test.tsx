import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SitePoliciesTab from './SitePoliciesTab';
import { fetchWithAuth } from '@/stores/auth';

vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ASSIGNMENT = {
  assignment: { id: 'as-1', configPolicyId: 'pol-1', level: 'site', targetId: SITE_ID, priority: 3 },
  policyName: 'Baseline',
  policyStatus: 'active',
  policyOrgId: 'org',
};
const json = (status: number, body: unknown): Response =>
  ({ ok: status < 300, status, json: async () => body }) as Response;

describe('SitePoliciesTab (moved unchanged)', () => {
  beforeEach(() => fetchMock.mockReset());

  it('lists the site-level assignments with a link to each policy', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('assignments/target') ? json(200, { data: [ASSIGNMENT] }) : json(200, { data: [] }),
    );
    render(<SitePoliciesTab siteId={SITE_ID} />);
    expect(await screen.findByText('Baseline')).toHaveAttribute('href', '/configuration-policies/pol-1');
  });

  it('a failed assignment read says so with its own Retry, and the assign form stays', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('assignments/target') ? json(500, {}) : json(200, { data: [] }),
    );
    render(<SitePoliciesTab siteId={SITE_ID} />);
    expect(await screen.findByTestId('site-policies-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('site-policy-assign')).toBeInTheDocument();

    fetchMock.mockImplementation(async (url) =>
      String(url).includes('assignments/target') ? json(200, { data: [ASSIGNMENT] }) : json(200, { data: [] }),
    );
    fireEvent.click(screen.getByTestId('site-policies-load-retry'));
    await waitFor(() => expect(screen.queryByTestId('site-policies-load-error')).toBeNull());
    expect(screen.getByText('Baseline')).toBeInTheDocument();
  });
});
