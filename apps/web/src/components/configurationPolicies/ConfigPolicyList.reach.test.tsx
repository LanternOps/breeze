import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args) }));

import ConfigPolicyList, { type ConfigPolicy } from './ConfigPolicyList';
import { inTable, ROW } from './policyListTestUtils';

// Device counts in the policy list (#12467, plan W02c P4).

const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const id = (n: number) => `${n.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`;
const applied = {
  assignmentCount: 1,
  allOrganizations: false,
  targets: [{ assignmentId: 'a', level: 'organization', targetId: 'o', name: 'Acme', roleFilter: null, osFilter: null }],
  childPolicyCount: 0,
};
const policies = (count: number): ConfigPolicy[] =>
  Array.from({ length: count }, (_, i) => ({
    id: id(i),
    name: `Policy ${String(i).padStart(2, '0')}`,
    status: 'active',
    orgId: null,
    partnerId: 'p',
    appliesTo: applied,
  }));

const reachCalls = () => fetchWithAuth.mock.calls.filter((c) => String(c[0]).startsWith('/configuration-policies/reach'));
const askedIds = (call: unknown[]) => new URL(String(call[0]), 'http://x').searchParams.get('ids')!.split(',');

beforeEach(async () => {
  await i18n.changeLanguage('en');
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (url: string) => {
    const ids = new URL(url, 'http://x').searchParams.get('ids')!.split(',');
    return jsonResponse({ data: Object.fromEntries(ids.map((pid, i) => [pid, { direct: i + 1, throughChildren: 0, organizations: 1, ...(i === 1 ? { partial: true } : {}) }])) });
  });
});

describe('ConfigPolicyList device counts', () => {
  it('the list asks for reach once per page of rows it shows', async () => {
    const user = userEvent.setup();
    const all = policies(12);
    const { rerender } = render(<ConfigPolicyList policies={all.slice(0, 10)} total={27} page={1} pageSize={25} />);
    await waitFor(() => expect(reachCalls()).toHaveLength(1));
    expect(askedIds(reachCalls()[0]!)).toHaveLength(10);
    const rows = inTable.getAllByTestId(ROW);
    await waitFor(() => expect(within(rows[0]!).getByTestId('config-policy-applies-to-reach')).toHaveTextContent('1 device'));
    expect(within(rows[1]!).getByTestId('config-policy-applies-to-reach')).toHaveTextContent('At least 2 devices');

    // A re-render of the same page asks again only when its rows change.
    rerender(<ConfigPolicyList policies={all.slice(0, 10)} total={27} page={1} pageSize={25} />);
    // The next page is the server's answer: the parent hands down its rows.
    await user.click(screen.getByTestId('config-policy-pager-next'));
    rerender(<ConfigPolicyList policies={all.slice(10)} total={27} page={2} pageSize={25} />);
    await waitFor(() => expect(reachCalls()).toHaveLength(2));
    expect(askedIds(reachCalls()[1]!)).toEqual([id(10), id(11)]);
  });

  it.each([
    ['a server fault', async () => jsonResponse({ error: 'boom' }, 500)],
    ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
  ])('%s is said once with Retry and in each row, and the page stays usable', async (_name, failure) => {
    const user = userEvent.setup();
    const read = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(failure);
    render(<ConfigPolicyList policies={policies(3)} pageSize={25} />);
    await waitFor(() => expect(reachCalls()).toHaveLength(1));
    expect(inTable.getAllByTestId(ROW)).toHaveLength(3);
    expect(screen.queryByTestId('config-policy-applies-to-reach')).toBeNull();
    expect(inTable.getAllByTestId('config-policy-applies-to-cell')[0]).toHaveTextContent('Acme');
    const notice = await screen.findByTestId('config-policies-reach-failed');
    expect(inTable.getAllByTestId('config-policy-applies-to-reach-unknown')).toHaveLength(3);
    expect(screen.queryByText(/0 devices/)).toBeNull();
    fetchWithAuth.mockImplementation(read);
    await user.click(within(notice).getByRole('button'));
    await waitFor(() => expect(inTable.getAllByTestId('config-policy-applies-to-reach')).toHaveLength(3));
    expect(reachCalls()).toHaveLength(2);
    expect(screen.queryByTestId('config-policies-reach-failed')).toBeNull();
    expect(screen.queryByTestId('config-policy-applies-to-reach-unknown')).toBeNull();
  });

  it('refused counts say that access is missing, without Retry', async () => {
    fetchWithAuth.mockResolvedValue(jsonResponse({ error: 'Permission denied' }, 403));
    render(<ConfigPolicyList policies={policies(1)} pageSize={25} />);
    expect(within(await screen.findByTestId('config-policies-reach-denied')).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('config-policies-reach-failed')).toBeNull();
  });

  it('a later read that leaves a policy out, or fails, shows no old count for it', async () => {
    const two = policies(2);
    let answer: (ids: string[]) => Response = (ids) =>
      jsonResponse({ data: Object.fromEntries(ids.map((pid) => [pid, { direct: 5, throughChildren: 0, organizations: 1 }])) });
    fetchWithAuth.mockImplementation(async (url: string) => answer(new URL(url, 'http://x').searchParams.get('ids')!.split(',')));
    const { rerender } = render(<ConfigPolicyList policies={two} pageSize={25} />);
    await waitFor(() => expect(inTable.getAllByTestId('config-policy-applies-to-reach')).toHaveLength(2));

    // The second policy is no longer readable.
    answer = (ids) => jsonResponse({ data: { [ids[0]!]: { direct: 6, throughChildren: 0, organizations: 1 } } });
    rerender(<ConfigPolicyList policies={[two[0]!]} pageSize={25} />);
    await waitFor(() => expect(inTable.getByTestId('config-policy-applies-to-reach')).toHaveTextContent('6 devices'));
    rerender(<ConfigPolicyList policies={two} pageSize={25} />);
    await waitFor(() => expect(reachCalls()).toHaveLength(3));
    await waitFor(() => expect(inTable.getAllByTestId('config-policy-applies-to-reach')).toHaveLength(1));

    // A failed read drops the page's counts rather than keeping old ones.
    answer = () => jsonResponse({ error: 'boom' }, 500);
    rerender(<ConfigPolicyList policies={[two[0]!]} pageSize={25} />);
    await waitFor(() => expect(reachCalls()).toHaveLength(4));
    await waitFor(() => expect(screen.queryByTestId('config-policy-applies-to-reach')).toBeNull());
  });

  it('asks nothing for an empty list', () => {
    render(<ConfigPolicyList policies={[]} pageSize={25} />);
    expect(reachCalls()).toHaveLength(0);
  });
});
