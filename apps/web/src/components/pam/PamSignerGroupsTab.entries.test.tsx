import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PamSignerGroupsTab from './PamSignerGroupsTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (pick: (s: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;

const A = 'a1'.repeat(32);
const B = 'b2'.repeat(32);
/** The three forms in which the API answers a signer. */
const mixed = ['Acme Corp', { subjectCn: 'Pinned Vendor', thumbprint: A }, { thumbprint: B }];
const group = (signers: unknown[]) => ({
  id: 'g1', orgId: 'org-1', name: 'Vendors', description: null, signers,
  createdAt: '2026-06-10T00:00:00.000Z', updatedAt: '2026-06-10T00:00:00.000Z',
});

/** What each save sent. */
let sent: { signers: unknown[] }[];
let saveAnswer: () => Response;
const open = async (signers: unknown[]) => {
  fetchMock.mockImplementation(async (_url, init) => {
    if (init?.method !== 'PATCH') return answer({ signerGroups: [group(signers)] });
    sent.push(JSON.parse(init.body as string) as { signers: unknown[] });
    return saveAnswer();
  });
  const user = userEvent.setup();
  render(<PamSignerGroupsTab />);
  await user.click(await screen.findByTestId('pam-signer-group-edit-g1'));
  return user;
};
const save = async (user: ReturnType<typeof userEvent.setup>) => {
  const before = sent.length;
  await user.click(screen.getByTestId('pam-signer-group-save'));
  await waitFor(() => expect(sent).toHaveLength(before + 1));
  return sent.at(-1)!.signers;
};

beforeEach(() => {
  vi.clearAllMocks();
  sent = [];
  saveAnswer = () => answer({ success: true });
});

describe('A signer group with entries that are more than a name', () => {
  it('the list writes each entry as text: the name, with the thumbprint behind it', async () => {
    fetchMock.mockResolvedValue(answer({ signerGroups: [group(mixed)] }));
    render(<PamSignerGroupsTab />);
    const cell = await screen.findByTestId('pam-signer-group-signers-g1');
    expect(cell).toHaveTextContent(`3Acme Corp, Pinned Vendor (${A}), ${B}`);
    expect(cell).toHaveAttribute('title', `Acme Corp, Pinned Vendor (${A}), ${B}`);
  });

  it('a save of a group that nobody touched sends every entry exactly as it was read', async () => {
    const user = await open(mixed);
    expect(await save(user)).toEqual(mixed);
  });

  it('a name alone that came as an object stays an object', async () => {
    const user = await open([{ subjectCn: 'Acme Corp' }]);
    expect(await save(user)).toEqual([{ subjectCn: 'Acme Corp' }]);
  });

  it('only the text entries can be edited, and the window says why', async () => {
    await open(mixed);
    const entries = screen.getByRole('group', { name: 'Signers' });
    expect(within(entries).getAllByRole('textbox')).toEqual([screen.getByRole('textbox', { name: 'Signer 1' })]);
    expect(screen.getByTestId('pam-signer-group-signer-1')).toHaveTextContent(`Pinned Vendor (${A})`);
    expect(screen.getByTestId('pam-signer-group-signer-2')).toHaveTextContent(B);
    expect(entries).toHaveAccessibleDescription(/can only be removed here/);
  });

  it('a group of names alone says nothing about fixed entries', async () => {
    await open(['Acme Corp']);
    expect(screen.queryByTestId('pam-signer-group-fixed-help')).toBeNull();
  });

  it('an edit, a removal and a new entry leave the other thumbprints as they are', async () => {
    const user = await open(mixed);
    await user.type(screen.getByRole('textbox', { name: 'Signer 1' }), ' Ltd');
    await user.click(screen.getByRole('button', { name: `Remove signer: Pinned Vendor (${A})` }));
    await user.click(screen.getByTestId('pam-signer-group-add-signer'));
    await user.type(screen.getByRole('textbox', { name: 'Signer 3' }), 'New Vendor');
    expect(await save(user)).toEqual(['Acme Corp Ltd', { thumbprint: B }, 'New Vendor']);
  });

  it('the last entry can be removed, and a name typed in its place', async () => {
    const user = await open([{ thumbprint: B }]);
    await user.click(screen.getByRole('button', { name: `Remove signer: ${B}` }));
    expect(screen.queryByTestId('pam-signer-group-fixed-help')).toBeNull();
    await user.type(screen.getByRole('textbox', { name: 'Signer 1' }), 'Acme Corp');
    expect(await save(user)).toEqual(['Acme Corp']);
  });

  it('a refused save keeps the window, and the next one still sends the thumbprints', async () => {
    saveAnswer = () => answer({ error: 'No access' }, 403);
    const user = await open(mixed);
    expect(await save(user)).toEqual(mixed);
    expect(await screen.findByRole('alert')).toHaveTextContent('No access');
    saveAnswer = () => answer({ success: true });
    expect(await save(user)).toEqual(mixed);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
