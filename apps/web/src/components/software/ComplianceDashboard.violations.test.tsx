import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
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
const perms = vi.hoisted(() => ({ can: (_resource: string, _action: string): boolean => true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: perms.can }) }));

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: (toast: unknown) => showToast(toast),
}));

import ComplianceDashboard from './ComplianceDashboard';
import { findInlineAction, inlineAction, pressPolicyAction } from "./policyListTestkit";
import { fetchWithAuth } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const policy = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id, name, mode: 'blocklist', isActive: true, enforceMode: false, orgId: 'org-1', managedByLinkId: null, ...over,
});
const violation = (n: number, policyId = 'pol-1', violations: unknown[] = [{ type: 'unauthorized', software: { name: `App ${n}` } }]) => ({
  device: { id: `d${n}`, hostname: `host-${n}` },
  compliance: { policyId, violations, lastChecked: '2026-10-22T10:00:00Z' },
});

let stored: unknown[];
let overview: { total: number; compliant: number; violations: number; unknown: number };
let active: { data: unknown[]; pagination: { total: number } };
let inactive: () => Response;
let onePolicy: (id: string) => Response | Promise<Response>;
let violationsAnswer: (limit: number) => Response | Promise<Response>;

beforeEach(() => {
  fetchMock.mockReset();
  showToast.mockReset();
  perms.can = () => true;
  window.history.replaceState(null, '', '/software-policies');
  stored = Array.from({ length: 3 }, (_, i) => violation(i));
  overview = { total: 9, compliant: 6, violations: 3, unknown: 0 };
  active = { data: [policy('pol-1', 'No Games')], pagination: { total: 1 } };
  inactive = () => json({ data: [policy('pol-off', 'Stopped Policy', { isActive: false })], pagination: { total: 1 } });
  violationsAnswer = (limit) => json({ data: stored.slice(0, limit), total: Math.min(limit, stored.length) });
  onePolicy = (id) => json({ data: [...active.data, policy('pol-off', 'Stopped Policy', { isActive: false })].find((p) => (p as { id: string }).id === id) });
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('/software-policies/compliance/overview')) return json(overview);
    if (url.startsWith('/software-policies/violations')) return violationsAnswer(Number(new URLSearchParams(url.split('?')[1]).get('limit')));
    // As the route: without `isActive` it lists the active ones only.
    if (url.startsWith('/software-policies?')) {
      if (url.includes('isActive=false')) return inactive();
      const limit = Number(new URLSearchParams(url.split('?')[1]).get('limit'));
      return json({ ...active, data: active.data.slice(0, limit) });
    }
    const one = /^\/software-policies\/(pol-[a-z0-9]+)$/.exec(url);
    if (one) return onePolicy(one[1]!);
    return json({ data: [] });
  });
});

const urls = (part: string) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes(part));
const rows = () => screen.queryAllByTestId(/^violation-row-/);
const note = () => screen.getByTestId('violations-note');

describe('Recent violations: how many are shown (#14905)', () => {
  it('says that all are shown when the server had no more', async () => {
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('violations-note')).toHaveTextContent('All entries are shown: 3.');
    expect(screen.queryByTestId('violations-load-more')).toBeNull();
  });

  it('loads more up to the limit of the server, and says when it is reached', async () => {
    stored = Array.from({ length: 700 }, (_, i) => violation(i));
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('violations-note')).toHaveTextContent('The newest entries are shown: 25. There can be more.');
    for (const shown of [100, 250, 500]) {
      fireEvent.click(screen.getByTestId('violations-load-more'));
      await waitFor(() => expect(note()).toHaveTextContent(`The newest entries are shown: ${shown}.`));
    }
    expect(note()).toHaveTextContent('This list cannot show more than that.');
    expect(screen.queryByTestId('violations-load-more')).toBeNull();
    expect(urls('/violations').map((url) => url.split('?')[1])).toEqual(['limit=25', 'limit=100', 'limit=250', 'limit=500']);
  });

  it('keeps the rows when loading more fails, and tries again', async () => {
    stored = Array.from({ length: 40 }, (_, i) => violation(i));
    const answer = violationsAnswer;
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    violationsAnswer = () => json({}, 500);
    fireEvent.click(screen.getByTestId('violations-load-more'));
    const retry = await screen.findByTestId('violations-error-retry');
    expect(rows()).toHaveLength(25);
    violationsAnswer = answer;
    fireEvent.click(retry);
    await waitFor(() => expect(rows()).toHaveLength(40));
    expect(screen.queryByTestId('violations-error')).toBeNull();
  });

  it('shows a failed first read as an error, not as "no violations", and keeps the rest of the page', async () => {
    violationsAnswer = () => json({}, 500);
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('violations-error')).toBeInTheDocument();
    expect(screen.queryByText('No current software violations.')).toBeNull();
    expect(screen.getByTestId('software-policy-count')).toHaveTextContent('1');
  });

  it('reads as many again on Refresh, and an older answer does not replace a newer one', async () => {
    stored = Array.from({ length: 40 }, (_, i) => violation(i));
    const answer = violationsAnswer;
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    let late!: (response: Response) => void;
    violationsAnswer = () => new Promise((resolve) => { late = resolve; });
    fireEvent.click(screen.getByTestId('violations-load-more'));
    await waitFor(() => expect(late).toBeDefined());
    violationsAnswer = answer;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(rows()).toHaveLength(40));
    late(json({ data: [violation(99)] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rows()).toHaveLength(40);
  });
});

describe('Recent violations: the policy and the applications of a row', () => {
  it('names both, and opens the policy of the row', async () => {
    stored = [violation(1, 'pol-1', [
      { type: 'unauthorized', software: { name: 'Steam' } },
      { type: 'missing', rule: { name: 'Backup Agent', catalogId: 'c1' } },
      { type: 'unauthorized', software: { name: 'Steam' } },
    ])];
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    expect(within(row).getByTestId('violation-applications')).toHaveTextContent('Applications: Steam, Backup Agent');
    fireEvent.click(within(row).getByRole('button', { name: 'No Games' }));
    expect(await screen.findByText('Edit Software Policy')).toBeInTheDocument();
    expect(urls('isActive=false')).toEqual([]);
  });

  it('gives the name without a button to a person who may not open policies', async () => {
    perms.can = () => false;
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    expect(row).toHaveTextContent('No Games');
    expect(within(row).queryByRole('button', { name: 'No Games' })).toBeNull();
  });

  it('reads the policies once for the names it does not have, and says when one cannot be shown', async () => {
    stored = [violation(1, 'pol-off'), violation(2, 'pol-off'), violation(3, 'pol-gone')];
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-off-d1')).toHaveTextContent('Stopped Policy'));
    expect(screen.getByTestId('violation-row-pol-gone-d3')).toHaveTextContent('This policy cannot be shown.');
    expect(urls('isActive=false')).toEqual(['/software-policies?limit=200&isActive=false']);
  });

  it('finds the name of an active policy that the table does not reach', async () => {
    active = { data: Array.from({ length: 130 }, (_, i) => policy(`pol-${i}`, `Policy ${i}`)), pagination: { total: 130 } };
    stored = [violation(1, 'pol-120')];
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-120-d1')).toHaveTextContent('Policy 120'));
  });

  it('says that the names could not be read, not that the policy cannot be shown, and reads them again', async () => {
    stored = [violation(1, 'pol-off')];
    const answer = inactive;
    inactive = () => json({}, 500);
    render(<ComplianceDashboard />);
    const retry = await screen.findByTestId('violation-policies-error-retry');
    expect(screen.queryByText('This policy cannot be shown.')).toBeNull();
    inactive = answer;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-off-d1')).toHaveTextContent('Stopped Policy'));
  });

  it('does not say that an active policy cannot be shown when the active ones could not be read', async () => {
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string) =>
      url === '/software-policies?limit=200&isActive=true' ? Promise.resolve(json({}, 500)) : serve(url));
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('violation-row-pol-1-d1')).toHaveTextContent('Name not loaded'));
    expect(screen.queryByText('This policy cannot be shown.')).toBeNull();
  });

  it('shows the first applications of a long list, and all of them on request', async () => {
    stored = [violation(1, 'pol-1', Array.from({ length: 9 }, (_, i) => ({ type: 'unauthorized', software: { name: `App ${i}` } })))];
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    expect(row).not.toHaveTextContent('App 8');
    fireEvent.click(within(row).getByRole('button', { name: 'Show all applications: 9' }));
    expect(row).toHaveTextContent('App 8');
  });
});

describe('Recent violations: opening a policy', () => {
  const answers = new Map<string, (response: Response) => void>();
  const button = (rowId: string, name: string) => within(screen.getByTestId(rowId)).getByRole('button', { name });
  const nameField = () => screen.getByDisplayValue(/^(No Games|No Torrents)/);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  beforeEach(() => {
    answers.clear();
    active = { data: [policy('pol-1', 'No Games'), policy('pol-2', 'No Torrents')], pagination: { total: 2 } };
    stored = [violation(1, 'pol-1'), violation(2, 'pol-2')];
    onePolicy = (id) => new Promise((resolve) => { answers.set(id, resolve); });
  });
  const answer = async (id: string, name: string, over: Record<string, unknown> = {}) => {
    answers.get(id)!(json({ data: policy(id, name, over) }));
    await settle();
  };

  it('opens only the policy that was pressed last, and shows which one is loading', async () => {
    render(<ComplianceDashboard />);
    await screen.findByTestId('violation-row-pol-2-d2');
    fireEvent.click(button('violation-row-pol-1-d1', 'No Games'));
    expect(button('violation-row-pol-1-d1', 'No Games')).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(button('violation-row-pol-2-d2', 'No Torrents'));
    expect(button('violation-row-pol-1-d1', 'No Games')).toHaveAttribute('aria-busy', 'false');
    expect(button('violation-row-pol-2-d2', 'No Torrents')).toHaveAttribute('aria-busy', 'true');
    await answer('pol-2', 'No Torrents');
    expect(nameField()).toHaveValue('No Torrents');
    fireEvent.change(nameField(), { target: { value: 'No Torrents at all' } });
    await answer('pol-1', 'No Games');
    expect(nameField()).toHaveValue('No Torrents at all');
  });

  it('does not open a form after it was closed, or over another one', async () => {
    render(<ComplianceDashboard />);
    await screen.findByTestId('violation-row-pol-2-d2');
    fireEvent.click(button('violation-row-pol-1-d1', 'No Games'));
    fireEvent.click(button('violation-row-pol-2-d2', 'No Torrents'));
    await answer('pol-2', 'No Torrents');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await answer('pol-1', 'No Games');
    expect(screen.queryByText('Edit Software Policy')).toBeNull();

    fireEvent.click(button('violation-row-pol-1-d1', 'No Games'));
    pressPolicyAction('deactivate', 'pol-2');
    await screen.findByTestId('confirm-deactivate-policy');
    await answer('pol-1', 'No Games');
    expect(screen.queryByText('Edit Software Policy')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(button('violation-row-pol-1-d1', 'No Games'));
    fireEvent.click(inlineAction('remediate', 'pol-2'));
    await screen.findByRole('dialog');
    await answer('pol-1', 'No Games');
    expect(screen.queryByText('Edit Software Policy')).toBeNull();
  });

  it('keeps the question open until the policy is switched off, and a form opened after it keeps what is typed', async () => {
    let deactivated!: (response: Response) => void;
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'DELETE' ? new Promise((resolve) => { deactivated = resolve; }) : serve(url, init));
    render(<ComplianceDashboard />);
    await screen.findByTestId('violation-row-pol-2-d2');
    pressPolicyAction('deactivate', 'pol-1');
    const confirm = await screen.findByTestId('confirm-deactivate-policy');
    fireEvent.click(confirm);
    fireEvent.keyDown(confirm, { key: 'Escape' });
    expect(screen.getByTestId('confirm-deactivate-policy')).toBeInTheDocument();
    deactivated(json({ success: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(button('violation-row-pol-2-d2', 'No Torrents'));
    await answer('pol-2', 'No Torrents');
    fireEvent.change(nameField(), { target: { value: 'No Torrents at all' } });
    await settle();
    expect(nameField()).toHaveValue('No Torrents at all');
  });

  it('asks nothing about switching on when another policy was pressed after it', async () => {
    window.history.replaceState(null, '', '/software-policies#policyStatus=all');
    render(<ComplianceDashboard />);
    fireEvent.click(await findInlineAction('switch-on', 'pol-off'));
    await screen.findByTestId('violation-row-pol-1-d1');
    fireEvent.click(button('violation-row-pol-1-d1', 'No Games'));
    answers.get('pol-off')!(json({ data: policy('pol-off', 'Stopped Policy', { isActive: false }) }));
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    await answer('pol-1', 'No Games');
    expect(nameField()).toHaveValue('No Games');
  });

  it('shows a policy that a configuration policy manages, without a way to change it', async () => {
    active = { data: [policy('pol-1', 'No Games', { managedByLinkId: 'link-1' })], pagination: { total: 1 } };
    stored = [violation(1, 'pol-1')];
    render(<ComplianceDashboard />);
    const row = await screen.findByTestId('violation-row-pol-1-d1');
    fireEvent.click(within(row).getByRole('button', { name: 'No Games' }));
    await answer('pol-1', 'No Games', { managedByLinkId: 'link-1' });
    expect(await screen.findByTestId('software-policy-read-only')).toHaveTextContent('Change it in Configuration Policies.');
    expect(nameField()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Update Policy' })).toBeNull();
  });

  describe('of a policy whose name the reads did not reach', () => {
    beforeEach(() => {
      inactive = () => json({ data: [policy('pol-off', 'Stopped Policy', { isActive: false })], pagination: { total: 300 } });
      stored = [violation(1, 'pol-far')];
    });
    const pressIt = async () => {
      render(<ComplianceDashboard />);
      await waitFor(() => expect(screen.getByTestId('violation-row-pol-far-d1')).toHaveTextContent('Name not loaded'));
      expect(screen.queryByText('This policy cannot be shown.')).toBeNull();
      fireEvent.click(button('violation-row-pol-far-d1', 'Name not loaded'));
    };

    it('reads it by its id and opens it', async () => {
      onePolicy = (id) => json({ data: policy(id, 'No Torrents Far') });
      await pressIt();
      expect(await screen.findByText('Edit Software Policy')).toBeInTheDocument();
      expect(nameField()).toHaveValue('No Torrents Far');
      expect(screen.getByTestId('violation-row-pol-far-d1')).toHaveTextContent('No Torrents Far');
    });

    it('shows the new name after it was changed in the form', async () => {
      onePolicy = (id) => json({ data: policy(id, 'No Torrents Far', { rules: { software: [{ name: 'Torrent' }] } }) });
      await pressIt();
      await screen.findByText('Edit Software Policy');
      fireEvent.change(nameField(), { target: { value: 'Renamed' } });
      fireEvent.click(screen.getByRole('button', { name: /^Update Policy$/i }));
      await waitFor(() => expect(screen.queryByText('Edit Software Policy')).toBeNull());
      await waitFor(() => expect(screen.getByTestId('violation-row-pol-far-d1')).toHaveTextContent('Renamed'));
    });

    it('says that it cannot be shown when the server does not have it for this person', async () => {
      onePolicy = () => json({ error: 'Policy not found' }, 404);
      await pressIt();
      await waitFor(() => expect(screen.getByTestId('violation-row-pol-far-d1')).toHaveTextContent('This policy cannot be shown.'));
      expect(screen.queryByText('Edit Software Policy')).toBeNull();
    });

    it('opens no empty form when the read fails, and can be pressed again', async () => {
      onePolicy = () => json({}, 500);
      await pressIt();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The policy could not be read.' }));
      expect(screen.queryByText('Edit Software Policy')).toBeNull();
      expect(button('violation-row-pol-far-d1', 'Name not loaded')).toHaveAttribute('aria-busy', 'false');
    });

    it('shows one that a configuration policy manages, without a way to change it', async () => {
      onePolicy = (id) => json({ data: policy(id, 'Generated', { managedByLinkId: 'link-1' }) });
      await pressIt();
      await waitFor(() => expect(screen.getByTestId('violation-row-pol-far-d1')).toHaveTextContent('Generated'));
      expect(await screen.findByTestId('software-policy-read-only')).toBeInTheDocument();
      expect(screen.queryByText('Edit Software Policy')).toBeNull();
    });

    it('is text for a person who may not open policies', async () => {
      perms.can = () => false;
      render(<ComplianceDashboard />);
      await waitFor(() => expect(screen.getByTestId('violation-row-pol-far-d1')).toHaveTextContent('Name not loaded'));
      expect(within(screen.getByTestId('violation-row-pol-far-d1')).queryByRole('button')).toBeNull();
    });
  });
});

describe('The four numbers', () => {
  const target = (id: string) => screen.getByTestId(id);

  it('opens the lists that show exactly the number, and leaves the others text', async () => {
    window.history.replaceState(null, '', '/software-policies#policyStatus=inactive');
    render(<ComplianceDashboard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Show the devices with violations: 3' }));
    expect(target('recent-violations')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Show the active policies: 1' }));
    expect(target('policy-definitions')).toHaveFocus();
    expect(target('software-policy-status-filter')).toHaveValue('active');
    expect(window.location.hash).toMatch(/^(#size=50)?$/);
    expect(target('software-devices-checked')).toHaveTextContent('9');
    expect(within(target('software-devices-checked')).queryByRole('button')).toBeNull();
    expect(within(target('software-devices-compliant')).queryByRole('button')).toBeNull();
  });

  it('reads the rest of the violations when its number is pressed, then shows exactly those devices', async () => {
    stored = Array.from({ length: 130 }, (_, i) => violation(i));
    overview = { ...overview, violations: 130 };
    active = { data: [policy('pol-1', 'No Games'), policy('pol-2', 'No Toolbars')], pagination: { total: 120 } };
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    // The active policies: the server has more than it listed.
    expect(screen.queryByRole('button', { name: /Show the active policies/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the devices with violations: 130' }));
    await waitFor(() => expect(rows()).toHaveLength(130));
    await waitFor(() => expect(target('recent-violations')).toHaveFocus());
    expect(note()).toHaveTextContent('All entries are shown: 130.');
    // Narrowed to one policy, the number still leads back to all of them.
    fireEvent.change(screen.getByTestId('violations-policy'), { target: { value: 'pol-1' } });
    await waitFor(() => expect(urls('/violations').at(-1)).toContain('policyId=pol-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the devices with violations: 130' }));
    await waitFor(() => expect(screen.getByTestId('violations-policy')).toHaveValue(''));
    await waitFor(() => expect(rows()).toHaveLength(130));
  });

  it('leaves the number of violations text when it is more than the list can hold', async () => {
    stored = Array.from({ length: 700 }, (_, i) => violation(i));
    overview = { ...overview, violations: 700 };
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    expect(target('software-devices-violating')).toHaveTextContent('700');
    expect(screen.queryByRole('button', { name: /Show the devices with violations/ })).toBeNull();
  });

  it('says how many of the checked devices have an unknown status, and nothing when none has', async () => {
    overview = { total: 9, compliant: 4, violations: 3, unknown: 2 };
    render(<ComplianceDashboard />);
    expect(await screen.findByTestId('software-devices-unknown')).toHaveTextContent('Status unknown: 2');
    overview = { total: 9, compliant: 6, violations: 3, unknown: 0 };
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByTestId('software-devices-unknown')).toBeNull());
  });

  it('shows the violations of one policy, also those that are older than the newest 500 of all', async () => {
    active = { data: [policy('pol-1', 'No Games'), policy('pol-2', 'Default Blocklist')], pagination: { total: 2 } };
    stored = [...Array.from({ length: 600 }, (_, i) => violation(i)), violation(900, 'pol-2')];
    const serve = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes('&policyId=pol-2') ? json({ data: stored.slice(-1) }) : serve(url, init));
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(25));
    fireEvent.change(screen.getByRole('combobox', { name: 'Policy of the violations' }), { target: { value: 'pol-2' } });
    expect(await screen.findByTestId('violation-row-pol-2-d900')).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
    expect(window.location.hash).toContain('violationsOf=pol-2');
  });

  it('opens the violations of the policy that the address names, and says when it has none', async () => {
    window.history.replaceState(null, '', '/software-policies#violationsOf=pol-9');
    violationsAnswer = () => json({ data: [] });
    render(<ComplianceDashboard />);
    expect(await screen.findByText('No current violations of this policy.')).toBeInTheDocument();
    expect(urls('/violations').at(-1)).toContain('policyId=pol-9');
  });

  it('names an inactive policy that the address chooses, also without a violation', async () => {
    window.history.replaceState(null, '', '/software-policies#violationsOf=pol-off');
    violationsAnswer = () => json({ data: [] });
    render(<ComplianceDashboard />);
    await waitFor(() => expect(screen.getByTestId('violations-policy')).toHaveDisplayValue('Stopped Policy'));
  });

  it('leaves the number of violations text after a failed read', async () => {
    render(<ComplianceDashboard />);
    await screen.findByRole('button', { name: 'Show the devices with violations: 3' });
    violationsAnswer = () => json({}, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByTestId('violations-error');
    // The rows of the earlier read stay, as rows of an earlier read.
    expect(rows()).toHaveLength(3);
    await waitFor(() => expect(target('software-policy-count')).toHaveTextContent('1'));
    expect(screen.queryByRole('button', { name: /Show the devices with violations/ })).toBeNull();
  });

  it.each([2, 4])('leaves the number of violations text when it is %d and the rows are of 3 devices', async (violations) => {
    overview = { ...overview, violations };
    render(<ComplianceDashboard />);
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(await screen.findByRole('button', { name: /Show the active policies/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show the devices with violations/ })).toBeNull();
  });
});
