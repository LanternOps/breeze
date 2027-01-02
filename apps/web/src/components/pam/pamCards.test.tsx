/** On a phone each row is a card that names what a person decides by, with the same buttons. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth, person } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), person: { permissions: [] as { resource: string; action: string }[] } }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: Object.assign((pick: (s: unknown) => unknown) => pick({ user: person }), { getState: () => ({ tokens: null }) }),
}));

import { formatDateTime } from '@/lib/dateTimeFormat';
import { useOrgStore } from '../../stores/orgStore';
import { answer, serve, type Handler } from '../security/readStatesTestKit';
import PamAuditTab from './PamAuditTab';
import PamOverviewTab from './PamOverviewTab';
import PamRequestsTab from './PamRequestsTab';
import PamRulesTab from './PamRulesTab';

const AT = '2026-06-10T12:00:00Z';
const PATH = 'C:\\Program Files\\Example\\setup.exe';
const request = (id: string, over: object = {}) => ({
  id, orgId: 'org-b', deviceId: `dev-${id}`, deviceHostname: `PC-${id}`, flowType: 'uac_intercept', subjectUsername: 'jdoe', reason: 'Month end',
  targetExecutablePath: PATH, status: 'pending', requestedAt: AT, updatedAt: AT, ...over,
});
const live = (id: string) => request(id, { status: 'approved', expiresAt: new Date(Date.now() + 30.2 * 60_000).toISOString(), approvedByName: 'Jane Admin' });
const rule = {
  id: 'r1', orgId: 'org-b', name: 'Installers', enabled: true, priority: 7, matchSigner: 'Acme', verdict: 'require_approval',
  suspendedVerdict: 'auto_approve', createdAt: '', updatedAt: '',
};
let routes: Record<string, Handler>;
const list = (rows: unknown[]) => answer({ requests: rows, pagination: { page: 1, limit: 50, total: rows.length } });

beforeEach(() => {
  window.location.hash = '';
  person.permissions = [{ resource: '*', action: '*' }];
  routes = {
    '/pam/active': () => answer({ active: [live('a')] }),
    '/pam/elevation-requests': (url) => list(String(url).includes('status=pending') || !String(url).includes('status=') ? [request('p'), live('a')] : []),
    '/pam/rules': () => answer({ rules: [rule] }),
    '/pam/config': () => answer({ config: { defaultUnmatchedVerdict: 'require_approval' } }),
  };
  serve(fetchWithAuth, routes);
  useOrgStore.setState({
    organizations: [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Globex' }], currentOrgId: null, allOrgs: true, organizationsLoaded: true,
  } as never);
});

const TIME = formatDateTime(AT);

describe('a card names the device, the organization, who asked, the target, the time and the status', () => {
  it.each([
    ['the overview', () => <PamOverviewTab liveTick={0} />, 'pam-active-card-a', ['PC-a', 'Globex', 'jdoe', PATH, '30m', 'Approved'], ['Revoke']],
    ['the requests', () => <PamRequestsTab liveTick={0} />, 'pam-request-card-p', ['PC-p', 'Globex', 'jdoe', PATH, 'Month end', TIME, 'Pending'], ['Respond', 'Rule…']],
    ['the audit', () => <PamAuditTab liveTick={0} />, 'pam-audit-card-a', ['PC-a', 'Globex', 'jdoe', PATH, TIME, 'Approved', 'by Jane Admin'], []],
    ['the rules', () => <PamRulesTab />, 'pam-rule-card-r1', ['Installers', 'Globex', '7', 'Acme', 'Org-wide', 'Require approval'], ['', 'Re-approve', 'Edit', 'Delete']],
  ] as const)('%s', async (_tab, el, testId, words, buttons) => {
    render(el());
    const card = await screen.findByTestId(testId);
    for (const word of words) expect(card).toHaveTextContent(word);
    const buttonsOf = (el: HTMLElement) => [...el.querySelectorAll('button')];
    expect(buttonsOf(card).map((b) => b.textContent)).toEqual(buttons);
    const inRow = buttonsOf(screen.getByTestId(testId.replace('-card-', '-row-')));
    expect(buttonsOf(card).map((b) => b.getAttribute('aria-label'))).toEqual(inRow.map((b) => b.getAttribute('aria-label')));
    // Only one of the two is drawn at a time.
    expect(card.closest('[data-testid="responsive-table-cards"]')).toHaveClass('sm:hidden');
  });
});

it.each([
  ['the overview', () => <PamOverviewTab liveTick={0} />, 'pam-active-card-a'],
  ['the requests', () => <PamRequestsTab liveTick={0} />, 'pam-request-card-p'],
] as const)('who may not decide has no button on a card of %s, and no empty bar', async (_tab, el, testId) => {
  person.permissions = [{ resource: 'pam', action: 'read' }];
  render(el());
  const card = await screen.findByTestId(testId);
  expect(within(card).queryAllByRole('button')).toEqual([]);
  expect(card.querySelector('.border-t')).toBeNull();
});

it('who may not change the rules has only the locked switch on the card of a rule', async () => {
  person.permissions = [{ resource: 'pam', action: 'read' }];
  render(<PamRulesTab />);
  const buttons = [...(await screen.findByTestId('pam-rule-card-r1')).querySelectorAll('button')];
  expect(buttons).toHaveLength(1);
  expect(buttons[0]).toHaveRole('switch');
  expect(buttons[0]).toBeDisabled();
});

it('the buttons of a card open the window for its own request', async () => {
  render(<PamRequestsTab liveTick={0} />);
  fireEvent.click(within(await screen.findByTestId('pam-request-card-p')).getByRole('button', { name: /^Respond/ }));
  expect(await screen.findByTestId('pam-respond-device')).toHaveTextContent('PC-p');
});

it('after the button of a card the focus stays in the list', async () => {
  routes['/pam/elevation-requests'] = () => list([request('p'), request('q')]);
  render(<PamRequestsTab liveTick={0} />);
  // The table is not drawn on a phone, so nothing in it can take the focus.
  const hide = () => screen.getByTestId('responsive-table-desktop').querySelectorAll<HTMLElement>('a,button').forEach((el) => { el.focus = () => {}; });
  const button = within(await screen.findByTestId('pam-request-card-p')).getByRole('button', { name: /^Respond/ });
  act(() => button.focus());
  hide();
  routes['/pam/elevation-requests'] = (_url, init) => (init?.method === 'POST' ? answer({ success: true, status: 'denied' }) : list([request('q')]));
  fireEvent.click(button);
  fireEvent.click(await screen.findByTestId('pam-respond-deny-toggle'));
  fireEvent.click(await screen.findByTestId('pam-respond-submit'));
  await waitFor(() => expect(screen.queryByTestId('pam-request-card-p')).toBeNull());
  hide();
  await waitFor(() => expect(within(screen.getByTestId('pam-request-card-q')).getByRole('button', { name: /^Respond/ })).toHaveFocus());
});
