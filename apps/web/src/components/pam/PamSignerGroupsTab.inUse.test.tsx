import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth,
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import PamSignerGroupsTab from './PamSignerGroupsTab';
import { answer, deferred, FAULTS, serve, type Handler } from '../security/readStatesTestKit';

const GROUP = '/pam/signer-groups/g1';
const groups = () => answer({ signerGroups: [{ id: 'g1', name: 'Trusted vendors', signers: ['Acme'] }] });
const rule = (id: string, name: string, matchSignerGroupId: string | null) => ({ id, orgId: 'o', name, enabled: false, priority: 1, matchSignerGroupId, verdict: 'auto_approve' });
let routes: Record<string, Handler>;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.location.hash = '';
  // The first route whose prefix fits serves, so the group itself stands before the list.
  routes = { [GROUP]: () => answer({ success: true }), '/pam/signer-groups': groups, '/pam/rules': () => answer({ rules: [] }) };
  serve(fetchWithAuth, routes);
});

const deletions = () => fetchWithAuth.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'DELETE');
async function ask() {
  render(<PamSignerGroupsTab />);
  fireEvent.click(await screen.findByTestId('pam-signer-group-delete-g1'));
  return screen.findByRole('dialog');
}

describe('Deleting a signer group', () => {
  it('names the rules that use it, links to the rules, and does not offer the deletion', async () => {
    routes['/pam/rules'] = () => answer({ rules: [rule('r1', 'Allow installers', 'g1'), rule('r2', 'Other', 'g2'), rule('r3', 'Printer drivers', 'g1')] });
    const dialog = await ask();
    const list = await within(dialog).findByTestId('pam-signer-group-used-by');
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Allow installers', 'Printer drivers']);
    expect(dialog).toHaveTextContent('Trusted vendors');
    expect(dialog).toHaveTextContent('2 rules');
    const confirm = within(dialog).getByTestId('pam-signer-group-delete-confirm');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm);
    expect(deletions()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('link'));
    expect(window.location.hash).toBe('#rules');
  });

  it('waits for the rules before it offers the deletion', async () => {
    const late = deferred<Response>();
    routes['/pam/rules'] = () => late.promise;
    const dialog = await ask();
    const confirm = within(dialog).getByTestId('pam-signer-group-delete-confirm');
    expect(confirm).toHaveAttribute('aria-disabled', 'true');
    late.resolve(answer({ rules: [] }));
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    expect(dialog).toHaveTextContent('No rule that you can see uses it');
    fireEvent.click(confirm);
    await waitFor(() => expect(deletions()).toHaveLength(1));
  });

  it.each(FAULTS)('says after %s that the rules could not be read, and leaves the decision to the server', async (_name, fault) => {
    routes['/pam/rules'] = fault;
    const dialog = await ask();
    expect(await within(dialog).findByText(/could not be read/)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('No rule that you can see');
    expect(within(dialog).getByTestId('pam-signer-group-delete-confirm')).toHaveAttribute('aria-disabled', 'false');
  });

  it('names a rule that began to use it while the question was open', async () => {
    routes[GROUP] = () => {
      routes['/pam/rules'] = () => answer({ rules: [rule('r1', 'Allow installers', 'g1')] });
      return answer({ error: 'Signer group is used by 1 rule(s); remove those references first' }, 409);
    };
    const dialog = await ask();
    const confirm = within(dialog).getByTestId('pam-signer-group-delete-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    expect(await screen.findByTestId('pam-signer-group-used-by')).toHaveTextContent('Allow installers');
  });

  it('names a rule that begins to use it while the question is open, beside the one that did already', async () => {
    routes['/pam/rules'] = () => answer({ rules: [rule('r1', 'Allow installers', 'g1')] });
    const { rerender } = render(<PamSignerGroupsTab liveTick={0} />);
    fireEvent.click(await screen.findByTestId('pam-signer-group-delete-g1'));
    expect(await screen.findByTestId('pam-signer-group-used-by')).toHaveTextContent('Allow installers');
    const late = deferred<Response>();
    routes['/pam/rules'] = () => late.promise;
    rerender(<PamSignerGroupsTab liveTick={1} />);
    // The names stay while they are read again.
    expect(screen.getByTestId('pam-signer-group-used-by')).toHaveTextContent('Allow installers');
    late.resolve(answer({ rules: [rule('r1', 'Allow installers', 'g1'), rule('r2', 'Printer drivers', 'g1')] }));
    await waitFor(() => expect(screen.getByTestId('pam-signer-group-used-by')).toHaveTextContent('Printer drivers'));
    routes['/pam/rules'] = () => answer({}, 500);
    rerender(<PamSignerGroupsTab liveTick={2} />);
    expect(await screen.findByTestId('pam-signer-group-rules-failed')).toBeInTheDocument();
    expect(screen.getByTestId('pam-signer-group-used-by')).toHaveTextContent('Printer drivers');
  });

  it('reads the rules again for each question', async () => {
    const dialog = await ask();
    await within(dialog).findByText(/No rule that you can see/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    const late = deferred<Response>();
    routes['/pam/rules'] = () => late.promise;
    fireEvent.click(screen.getByTestId('pam-signer-group-delete-g1'));
    const again = await screen.findByRole('dialog');
    expect(again).not.toHaveTextContent('No rule that you can see');
    late.resolve(answer({ rules: [rule('r2', 'Printer drivers', 'g1')] }));
    expect(await within(again).findByTestId('pam-signer-group-used-by')).toHaveTextContent('Printer drivers');
  });

  it('stays open until the answer is there', async () => {
    const late = deferred<Response>();
    routes[GROUP] = () => late.promise;
    const dialog = await ask();
    const confirm = within(dialog).getByTestId('pam-signer-group-delete-confirm');
    await waitFor(() => expect(confirm).toHaveAttribute('aria-disabled', 'false'));
    fireEvent.click(confirm);
    await waitFor(() => expect(deletions()).toHaveLength(1));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toHaveTextContent('Trusted vendors');
    late.resolve(answer({ success: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the group it was opened for when the list is read again', async () => {
    const { rerender } = render(<PamSignerGroupsTab liveTick={0} />);
    fireEvent.click(await screen.findByTestId('pam-signer-group-delete-g1'));
    const dialog = await screen.findByRole('dialog');
    routes['/pam/signer-groups'] = () => answer({ signerGroups: [{ id: 'g0', name: 'Another', signers: [] }] });
    rerender(<PamSignerGroupsTab liveTick={1} />);
    await screen.findByText('Another');
    expect(dialog).toHaveTextContent('Trusted vendors');
  });
});
