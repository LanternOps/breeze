import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const state = vi.hoisted(() => ({
  owner: { isPartnerScope: false, defaultOwnerScope: 'organization' },
  org: { currentOrgId: null as string | null, allOrgs: true, organizations: [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }] },
  user: { canManagePartnerWide: true },
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: state.user }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: (selector: (s: unknown) => unknown) => selector(state.org) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/hooks/useDefaultOwnerScope', () => ({ useDefaultOwnerScope: () => state.owner }));

import MonitorEditor from './MonitorEditor';
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response => ({ ok: true, status: 200, statusText: 'OK', json: async () => payload }) as unknown as Response;
const partner = () => screen.findByTestId('monitor-editor-owner-partner');
const org = () => screen.getByTestId('monitor-editor-owner-org');
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const save = () => {
  fireEvent.change(screen.getByTestId('monitor-editor-name'), { target: { value: 'CPU' } });
  fireEvent.click(screen.getByTestId('monitor-editor-save'));
};

/** The session is read after the form was made, as on a page load. */
function open() {
  state.owner = { isPartnerScope: false, defaultOwnerScope: 'organization' };
  const view = render(<MonitorEditor />);
  state.owner = { isPartnerScope: true, defaultOwnerScope: state.org.allOrgs ? 'partner' : 'organization' };
  view.rerender(<MonitorEditor />);
  return view;
}

describe('MonitorEditor: the owner a new monitor opens with (#15365)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/alerts/monitors/new');
    state.user = { canManagePartnerWide: true };
    state.org = { ...state.org, currentOrgId: null, allOrgs: true };
    fetchMock.mockReset().mockImplementation(async (input, init) => {
      if (init?.method === 'POST') return json({ data: { id: 'm-1' } });
      if (String(input).startsWith('/monitor-definitions/kinds')) {
        return json({ data: [{ kind: 'cpu', overridableKeys: ['value'], defaultSeverity: 'high', agentDelivered: false }] });
      }
      return json({ data: [], inherited: [] });
    });
  });

  it('is all organizations in the All organizations view, and saves', async () => {
    open();
    expect(await partner()).toBeChecked();
    expect(screen.queryByTestId('monitor-editor-owner-problem')).toBeNull();
    save();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0][1]?.body))).toMatchObject({ ownerScope: 'partner' });
  });

  it('is the organization while one is selected', async () => {
    state.org = { ...state.org, currentOrgId: 'org-1', allOrgs: false };
    open();
    await partner();
    expect(org()).toBeChecked();
    expect(screen.queryByTestId('monitor-editor-owner-problem')).toBeNull();
  });

  it('"this organization" without one says what to do, and sends nothing', async () => {
    open();
    await partner();
    fireEvent.click(org());
    expect(await screen.findByTestId('monitor-editor-owner-problem')).toHaveTextContent('Select an organization first.');
    save();
    await waitFor(() => expect(org()).toHaveFocus());
    expect(posts()).toHaveLength(0);
  });

  it('stays what the person chose', async () => {
    const view = open();
    await partner();
    fireEvent.click(org());
    view.rerender(<MonitorEditor />);
    expect(org()).toBeChecked();
  });

  it('is not all organizations for someone who may not manage that', async () => {
    state.user = { canManagePartnerWide: false };
    open();
    await partner();
    expect(org()).toBeChecked();
    expect(screen.getByTestId('monitor-editor-owner-problem')).toBeInTheDocument();
  });
});
