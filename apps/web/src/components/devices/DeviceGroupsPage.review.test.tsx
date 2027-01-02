import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { parseListHash } from '../shared/list/useListHashState';

// Review links write the new list's keys (#13852 W3a4).
const decodeFilterFromHash = (hash: string) => parseListHash(hash).filter;
import { referencedGroupId } from './deviceGroupMenuData';
import { readAdmissionStateFromHash } from './admissions/admissionHash';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('@/hooks/useFilterPreview', () => ({ useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }) }));
const mockFetch = vi.mocked(fetchWithAuth);
const filter = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] };
const reviewed = { id: 'g-reviewed', name: 'Reviewed servers', ownerScope: 'organization', orgId: 'org-1', type: 'dynamic', deviceCount: 9, filterConditions: filter, execution: { source: 'admissions', memberCount: 9, admitted: 5, proposed: 3, removalProposed: 1 } };
const settled = { id: 'g-settled', name: 'Settled servers', ownerScope: 'organization', orgId: 'org-1', type: 'dynamic', deviceCount: 4, filterConditions: filter, execution: { source: 'admissions', memberCount: 4, admitted: 4, proposed: 0, removalProposed: 0 } };
const running = { id: 'g-members', name: 'Member servers', ownerScope: 'organization', orgId: 'org-1', type: 'static', deviceCount: 2, execution: { source: 'members', memberCount: 2 } };
const partnerReviewed = { id: 'g-partner', name: 'Partner reviewed', ownerScope: 'partner', orgId: null, type: 'dynamic', deviceCount: 3, filterConditions: filter, evaluation: { state: 'current', evaluatedAt: '2026-10-01T12:00:00Z', failedOrgs: 0 }, execution: { source: 'admissions', memberCount: 3, admitted: 1, proposed: 2, removalProposed: 0 } };
const response = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
function serve(groups: unknown[]) {
  mockFetch.mockImplementation(async (url) => {
    const path = url.split('?')[0];
    if (path === '/device-groups') return response({ data: groups });
    return response({ data: [], total: 0 });
  });
}
const hashOf = (el: HTMLElement) => (el.getAttribute('href') ?? '').slice('/devices'.length);

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/devices/groups');
  useAuthStore.setState({ user: { canManagePartnerWide: true } as never, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.x` } as never });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never] });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

describe('device group review counts', () => {
  it('shows a To review count linking to the proposed set', async () => {
    serve([reviewed]); render(<DeviceGroupsPage />);
    const link = await screen.findByTestId('group-review-count-g-reviewed');
    expect(link).toHaveTextContent('4 to review');
    expect(referencedGroupId(decodeFilterFromHash(hashOf(link)))).toBe('g-reviewed');
    expect(readAdmissionStateFromHash(hashOf(link))).toBe('proposed');
  });

  it('shows the admitted and proposed split, each linking to its set', async () => {
    serve([reviewed]); render(<DeviceGroupsPage />);
    const admitted = await screen.findByTestId('group-admitted-count-g-reviewed');
    const proposed = screen.getByTestId('group-proposed-count-g-reviewed');
    // 5 admitted rows, 1 of them proposed for removal: the card counts the 4 its link opens (#14316).
    expect(admitted).toHaveTextContent('4 admitted');
    expect(proposed).toHaveTextContent('3 proposed');
    expect(readAdmissionStateFromHash(hashOf(admitted))).toBe('admitted');
    expect(readAdmissionStateFromHash(hashOf(proposed))).toBe('proposed');
    expect(referencedGroupId(decodeFilterFromHash(hashOf(admitted)))).toBe('g-reviewed');
  });

  it('never shows a negative admitted count when removals outnumber admitted rows', async () => {
    serve([{ ...reviewed, execution: { ...reviewed.execution, admitted: 1, removalProposed: 2 } }]); render(<DeviceGroupsPage />);
    expect(await screen.findByTestId('group-admitted-count-g-reviewed')).toHaveTextContent('0 admitted');
  });

  it('links To review to removals when nothing is proposed', async () => {
    serve([{ ...reviewed, execution: { ...reviewed.execution, proposed: 0, removalProposed: 2 } }]); render(<DeviceGroupsPage />);
    expect(readAdmissionStateFromHash(hashOf(await screen.findByTestId('group-review-count-g-reviewed')))).toBe('removal_proposed');
  });

  it('shows no To review count when there is nothing to review', async () => {
    serve([settled]); render(<DeviceGroupsPage />);
    expect(await screen.findByTestId('group-admitted-count-g-settled')).toHaveTextContent('4 admitted');
    expect(screen.queryByTestId('group-review-count-g-settled')).not.toBeInTheDocument();
  });

  it('shows no review counts for a group whose members run', async () => {
    serve([running]); render(<DeviceGroupsPage />);
    await screen.findByText('Member servers');
    expect(screen.queryByTestId('group-admitted-count-g-members')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-proposed-count-g-members')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-review-count-g-members')).not.toBeInTheDocument();
  });

  it('links partner-wide counts to their sets with all organizations selected', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    serve([partnerReviewed]); render(<DeviceGroupsPage />);
    const proposed = await screen.findByTestId('group-proposed-count-g-partner');
    expect(referencedGroupId(decodeFilterFromHash(hashOf(proposed)))).toBe('g-partner');
    expect(readAdmissionStateFromHash(hashOf(proposed))).toBe('proposed');
    expect(screen.getByTestId('group-review-count-g-partner')).toHaveAttribute('href');
  });

  it('shows partner-wide counts as plain text while one organization is selected', async () => {
    serve([partnerReviewed]); render(<DeviceGroupsPage />);
    expect(await screen.findByTestId('group-proposed-count-g-partner')).toHaveTextContent('2 proposed');
    for (const count of ['admitted', 'proposed', 'review']) {
      expect(screen.getByTestId(`group-${count}-count-g-partner`)).not.toHaveAttribute('href');
    }
  });
});

describe('Needs review filter', () => {
  it('narrows the list and writes review=needs to the hash, keeping other keys', async () => {
    window.history.replaceState(null, '', '/devices/groups#other=keep');
    serve([reviewed, settled, running]); render(<DeviceGroupsPage />);
    await screen.findByText('Settled servers');
    await userEvent.click(screen.getByTestId('group-review-filter'));
    expect(screen.getByText('Reviewed servers')).toBeInTheDocument();
    expect(screen.queryByText('Settled servers')).not.toBeInTheDocument();
    expect(screen.queryByText('Member servers')).not.toBeInTheDocument();
    expect(window.location.hash).toContain('review=needs');
    expect(window.location.hash).toContain('other=keep');
    await userEvent.click(screen.getByTestId('group-review-filter'));
    expect(screen.getByText('Settled servers')).toBeInTheDocument();
    expect(window.location.hash).not.toContain('review=');
    expect(window.location.hash).toContain('other=keep');
  });

  it('reads the filter from the hash on mount', async () => {
    window.history.replaceState(null, '', '/devices/groups#review=needs');
    serve([reviewed, settled]); render(<DeviceGroupsPage />);
    await screen.findByText('Reviewed servers');
    expect(screen.queryByText('Settled servers')).not.toBeInTheDocument();
    expect(screen.getByTestId('group-review-filter')).toHaveAttribute('aria-pressed', 'true');
  });
});
