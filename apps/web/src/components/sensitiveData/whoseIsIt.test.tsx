/** With all organizations in view, 200 customers have the same names: the policies and the window of a new scan say whose each is. */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { answer, serve } from '../security/readStatesTestKit';
import CreateScanModal from './CreateScanModal';
import PoliciesTab from './PoliciesTab';

const policy = (id: string, orgId: string | null) => ({
  id, orgId, name: 'Personal data', detectionClasses: ['pii'], scope: {}, schedule: { type: 'manual' }, isActive: true, createdAt: null, updatedAt: null,
});
const device = (id: string, siteName: string) => ({ id, hostname: 'FRONTDESK-01', displayName: null, status: 'online', osType: 'windows', siteId: id, siteName });
const view = (all: boolean) => useOrgStore.setState({
  organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }] as never, organizationsLoaded: true,
  allOrgs: all, currentOrgId: all ? null : 'org-1', error: null,
});
const before = useOrgStore.getState();

beforeEach(() => {
  localStorage.clear();
  window.location.hash = '#policies';
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] }, preferencesUnread: false } as never);
  serve(fetchWithAuth, {
    '/sensitive-data/policies': () => answer({ data: [policy('p1', 'org-1'), policy('p2', 'org-2'), policy('p3', null)] }),
    '/devices/options': () => answer({
      data: [device('d1', 'Main office'), device('d2', 'Warehouse')],
      page: { nextCursor: null, returned: 2, total: 2, hasMore: false, observedAt: '2026-03-01T12:00:00.000Z' },
    }),
  });
});
afterEach(() => useOrgStore.setState(before, true));

describe('scan policies', () => {
  const rows = async () => within(await screen.findByRole('table')).getAllByRole('row').slice(1);
  const ask = async (at: number) => {
    render(<PoliciesTab />);
    fireEvent.click(within((await rows())[at]!).getByRole('button', { name: 'Actions for Personal data' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Policy' }));
    return screen.findByRole('dialog');
  };

  it('each row names its customer, in a column that sorts', async () => {
    view(true);
    render(<PoliciesTab />);
    const [first, second, third] = await rows();
    expect(within(first!).getByRole('link', { name: 'Northwind' })).toBeInTheDocument();
    expect(within(second!).getByRole('link', { name: 'Contoso' })).toBeInTheDocument();
    expect(within(third!).getByText('Not applicable')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Organization' }));
    expect(within((await rows())[0]!).getByRole('link', { name: 'Contoso' })).toBeInTheDocument();
  });

  it('the question before the delete names the customer', async () => {
    view(true);
    expect(await ask(1)).toHaveAccessibleDescription(/Organization: Contoso$/);
  });

  it('the question says when the policy is for all of them', async () => {
    view(true);
    expect(await ask(2)).toHaveAccessibleDescription(/Organization: All organizations$/);
  });

  it('nothing is added with one organization', async () => {
    view(false);
    expect(await ask(0)).not.toHaveAccessibleDescription(/Organization:/);
    expect(screen.queryByRole('columnheader', { name: /Organization/ })).toBeNull();
  });
});

describe('the window of a new scan', () => {
  const open = async () => {
    render(<CreateScanModal onClose={() => {}} onCreated={() => {}} />);
    await screen.findAllByRole('option', { name: /Personal data/ });
    return screen.findAllByRole('checkbox', { name: /FRONTDESK-01/ });
  };
  const policies = () => screen.getAllByRole('option').slice(1).map((option) => option.textContent);

  it('names the customer behind each policy, and the site of each device', async () => {
    view(true);
    const devices = await open();
    expect(policies()).toEqual(['Personal data · Northwind', 'Personal data · Contoso', 'Personal data · All organizations']);
    expect(devices[0]!.closest('label')).toHaveTextContent('Main office');
    expect(devices[1]!.closest('label')).toHaveTextContent('Warehouse');
  });

  it('stays as it is with one organization', async () => {
    view(false);
    const devices = await open();
    expect(policies()).toEqual(['Personal data', 'Personal data', 'Personal data']);
    expect(devices[0]!.closest('label')).not.toHaveTextContent('Main office');
  });
});
