/** Whose a row is, with several organizations in view and with one. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
}));

import PamAuditTab from './PamAuditTab';
import PamOverviewTab from './PamOverviewTab';
import PamRulesTab from './PamRulesTab';
import PamSignerGroupsTab from './PamSignerGroupsTab';
import { useOrgStore } from '../../stores/orgStore';
import { answer, serve, type Handler } from '../security/readStatesTestKit';

const request = (id: string, orgId: string, status: string) => ({
  id, orgId, deviceId: `dev-${id}`, deviceHostname: `PC-${id}`, flowType: 'uac_intercept', subjectUsername: 'jdoe', reason: '',
  targetExecutablePath: 'C:\\setup.exe', status, requestedAt: '2026-06-10T12:00:00Z', updatedAt: '2026-06-10T12:00:00Z',
});
const list = (...requests: unknown[]) => answer({ requests, pagination: { page: 1, limit: 50, total: requests.length } });
const rule = (id: string, orgId: string | null) => ({
  id, orgId, name: `Rule ${id}`, enabled: true, priority: 1, matchSigner: 'Acme', verdict: 'auto_approve', createdAt: '', updatedAt: '',
});
const ORGS = [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Globex' }];
let routes: Record<string, Handler>;

beforeEach(() => {
  window.location.hash = '';
  routes = {
    '/pam/active': () => answer({ active: [request('a', 'org-a', 'approved'), request('b', 'org-b', 'approved')] }),
    '/pam/elevation-requests?status=denied': () => list(request('d', 'org-b', 'denied')),
    '/pam/elevation-requests?status=': () => list(),
    '/pam/elevation-requests': () => list(request('a', 'org-a', 'denied'), request('b', 'org-b', 'denied')),
    '/pam/rules': () => answer({ rules: [rule('a', 'org-a'), rule('b', 'org-b'), rule('all', null)] }),
    '/pam/signer-groups': () => answer({ signerGroups: ['a', 'b'].map((id) => ({ id, orgId: `org-${id}`, name: `Group ${id}`, signers: ['Acme'] })) }),
  };
  serve(fetchWithAuth, routes);
  useOrgStore.setState({ organizations: ORGS, currentOrgId: null, allOrgs: true, organizationsLoaded: true } as never);
});

const CASES: [string, () => ReactElement, string][] = [
  ['an active elevation', () => <PamOverviewTab liveTick={0} />, 'pam-active-row-b'],
  ['a recent decision', () => <PamOverviewTab liveTick={0} />, 'pam-decision-d'],
  ['an entry of the audit', () => <PamAuditTab liveTick={0} />, 'pam-audit-row-b'],
  ['a rule', () => <PamRulesTab />, 'pam-rule-row-b'],
  ['a signer group', () => <PamSignerGroupsTab />, 'pam-signer-group-row-b'],
];

describe.each(CASES)('%s', (_what, el, testId) => {
  const organization = (row: HTMLElement) => within(row).queryByRole('link', { name: 'Globex' });

  it('names its organization while several are in view', async () => {
    render(el());
    expect(organization(await screen.findByTestId(testId))).toHaveAttribute('href', '/organizations/org-b');
  });

  it('does not repeat the organization that the header names', async () => {
    useOrgStore.setState({ currentOrgId: 'org-b', allOrgs: false } as never);
    render(el());
    expect(organization(await screen.findByTestId(testId))).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Organization' })).toBeNull();
  });

  it('does not name the only organization there is', async () => {
    useOrgStore.setState({ organizations: [ORGS[1]] } as never);
    render(el());
    expect(organization(await screen.findByTestId(testId))).toBeNull();
  });
});

// A column of its own pushed the status out of view.
it.each([
  ['the overview', () => <PamOverviewTab liveTick={0} />, 'pam-active-row-b', 0],
  ['the audit', () => <PamAuditTab liveTick={0} />, 'pam-audit-row-b', 1],
])('%s names the organization under the device', async (_what, el, testId, column) => {
  render(el());
  const cell = within(await screen.findByTestId(testId)).getAllByRole('cell')[column]!;
  expect(within(cell).getByRole('link', { name: 'PC-b' })).toBeInTheDocument();
  expect(within(cell).getByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/organizations/org-b');
  expect(screen.queryByRole('columnheader', { name: 'Organization' })).toBeNull();
});

it('a rule for all organizations says so', async () => {
  render(<PamRulesTab />);
  expect(within(await screen.findByTestId('pam-rule-row-all')).getByText('All organizations')).toBeInTheDocument();
  expect(within(screen.getByTestId('pam-rule-row-a')).queryByText('All organizations')).toBeNull();
});

it.each([
  ['several organizations', { currentOrgId: null, allOrgs: true }],
  ['one organization', { currentOrgId: 'org-b', allOrgs: false }],
])('the exported audit names the organization of each entry, with %s in view', async (_what, view) => {
  useOrgStore.setState(view as never);
  const made: Blob[] = [];
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  URL.createObjectURL = (blob) => { made.push(blob as Blob); return 'blob:x'; };
  URL.revokeObjectURL = () => {};
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  try {
    render(<PamAuditTab liveTick={0} />);
    await screen.findByTestId('pam-audit-row-b');
    fireEvent.click(screen.getByTestId('pam-audit-export-btn'));
    await waitFor(() => expect(made).toHaveLength(1));
    const csv = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(made[0]!);
    });
    expect(csv.split('\n').map((line) => line.split(',').at(-1))).toEqual(['"Organization"', '"Acme"', '"Globex"']);
  } finally {
    URL.createObjectURL = original.create;
    URL.revokeObjectURL = original.revoke;
    click.mockRestore();
  }
});
