import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PALETTE_VIEWS } from '../../../lib/palettePages';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';
import DeployKeysPanel from './DeployKeysPanel';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./TechnicianTriageSwitch', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const PATH = '/pre-assignment/deploy-keys';
const key = (n: number, over: Record<string, unknown> = {}) => ({
  id: `k${n}`, name: `Key ${n}`, imageLabel: `image-${n}`, status: 'active', createdAt: '2026-11-01T00:00:00.000Z',
  expiresAt: '2027-11-01T12:00:00.000Z', expired: false, maxUsage: 100, usageCount: n, maxParked: 10, parkedCount: 0,
  revokedAt: null, rotatedFromId: null, lastUsedAt: null, lastUsedIp: null, sourceCidrs: null, ...over,
});
const keysOf = (count: number) => Array.from({ length: count }, (_, i) => key(i + 1));
const answer = (deployKeys: unknown[], over: Record<string, unknown> = {}) => ({
  partnerId: 'p1', deployKeys, holdingArea: { parkedCount: 0, parkedCap: 50 },
  enrollment: { switchEnabled: true, eligible: true, reason: null },
  limits: { maxTtlDays: 365, maxUsage: 1000, maxParked: 20, maxActivePerImage: 2, maxActivePerPartner: 50 }, ...over,
});
let body: unknown;
const names = () => screen.getAllByTestId(/^deploy-keys-table-row-/).map((row) => row.getAttribute('data-focus-row'));
const hash = () => new URLSearchParams(window.location.hash.slice(1));
const open = async (at = '#deploy-keys') => {
  window.history.replaceState(null, '', `/devices/unassigned${at}`);
  render(<DeployKeysPanel />);
  await screen.findByTestId('deploy-keys-table');
};
const sortBy = (name: string) => fireEvent.click(within(screen.getByTestId('deploy-keys-table')).getByRole('button', { name: new RegExp(name) }));

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  body = answer(keysOf(3));
  fetchMock.mockImplementation(async (input) => {
    if (String(input).startsWith(PATH) && !String(input).endsWith('/revoke')) return Response.json(body);
    if (String(input).endsWith('/revoke')) return Response.json({ alreadyRevoked: false, expiry: { matched: 0, expired: 0, skipped: 0, failed: 0 } });
    return Response.json({});
  });
});

describe('the list of deploy keys', () => {
  it('sorts all keys it was sent, and keeps order, page, size and search beside the tab in the address', async () => {
    body = answer(keysOf(60));
    await open();
    expect(names()).toHaveLength(50);
    sortBy('Enrollments');
    await waitFor(() => expect(names()[0]).toBe('k1'));
    sortBy('Enrollments');
    await waitFor(() => expect(names()[0]).toBe('k60'));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(names()).toEqual(['k10', 'k9', 'k8', 'k7', 'k6', 'k5', 'k4', 'k3', 'k2', 'k1']));
    expect(window.location.hash).toMatch(/^#deploy-keys&/);
    expect(hash().get('keys.sort')).toBe('uses.desc');
    expect(hash().get('keys.page')).toBe('2');
    const link = window.location.hash;

    cleanup();
    await open(link);
    expect(names()).toEqual(['k10', 'k9', 'k8', 'k7', 'k6', 'k5', 'k4', 'k3', 'k2', 'k1']);
    expect(fetchMock.mock.calls.filter(([url]) => url === PATH)).toHaveLength(2);
  });

  it('finds a key by its name and by its image label', async () => {
    body = answer([key(1, { name: 'Front desk' }), key(2, { imageLabel: 'kiosk' }), key(3)]);
    await open();
    const search = screen.getByRole('textbox', { name: 'Search by name or image label' });
    fireEvent.change(search, { target: { value: 'FRONT' } });
    await waitFor(() => expect(names()).toEqual(['k1']));
    fireEvent.change(search, { target: { value: 'kiosk' } });
    await waitFor(() => expect(names()).toEqual(['k2']));
    fireEvent.change(search, { target: { value: 'nothing' } });
    expect(await screen.findByText('No deploy keys match')).toBeInTheDocument();
  });

  it('shows the columns of before in their order, no boxes, and a card for each key on a phone', async () => {
    await open();
    const table = within(screen.getByTestId('deploy-keys-table'));
    expect(table.getAllByRole('columnheader').map((th) => th.textContent)).toEqual([
      'Name', 'Image label', 'Status', 'Expires', 'Enrollments', 'Waiting', 'Last used', 'Source networks', expect.stringMatching(/actions/i),
    ]);
    expect(screen.queryByRole('checkbox')).toBeNull();
    const card = within(screen.getByTestId('deploy-keys-cards-card-k2'));
    expect(card.getByText('Key 2')).toBeInTheDocument();
    expect(card.getByText('image-2')).toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: 'Actions for Key 2' }));
    expect((await screen.findAllByRole('menuitem')).map((item) => item.getAttribute('data-testid'))).toEqual(['deploy-keys-action-rotate-k2', 'deploy-keys-action-revoke-k2']);
  });

  it('keeps the page, the order and the search when a key is revoked', async () => {
    body = answer(keysOf(60));
    await open('#deploy-keys&keys.sort=uses.desc&keys.page=2');
    expect(names()[0]).toBe('k10');
    fireEvent.click(screen.getAllByTestId('deploy-keys-menu-k5')[0]!);
    fireEvent.click(await screen.findByTestId('deploy-keys-action-revoke-k5'));
    body = answer(keysOf(60).map((k) => (k.id === 'k5' ? { ...k, status: 'revoked' } : k)));
    fireEvent.click(await screen.findByTestId('deploy-key-revoke-confirm'));
    await waitFor(() => expect(screen.getAllByTestId('deploy-key-state-k5')[0]).toHaveTextContent('Revoked'));
    await act(async () => {});
    expect(names()[0]).toBe('k10');
    expect(hash().get('keys.page')).toBe('2');
  });
});

it('a card of a key with nothing left to do has no empty bar for actions', async () => {
  body = answer([key(1), key(2, { status: 'revoked' })]);
  await open();
  expect(screen.getByTestId('deploy-keys-cards-card-actions-k1')).toBeInTheDocument();
  expect(screen.queryByTestId('deploy-keys-cards-card-actions-k2')).toBeNull();
});

describe('when the server has more keys than it sends', () => {
  const namesakes = [key(1, { name: 'Front desk', parkedCount: 3 }), key(2)];

  it('says so above the list, and what order and search look through', async () => {
    body = answer(namesakes, { hasMore: true });
    await open();
    expect(screen.getByTestId('deploy-keys-cut')).toHaveTextContent('There are more keys than the 2 listed here.');
    expect(screen.getByTestId('deploy-keys-cut')).toHaveTextContent('Order and search look only through the listed keys.');
  });

  it('does not link the waiting devices of a key: one of the keys left out may have the same name', async () => {
    body = answer(namesakes, { hasMore: true });
    await open();
    expect(screen.getAllByTestId('deploy-key-parked-k1')[0]).toHaveTextContent('3 / 10');
    expect(screen.queryByRole('link', { name: /waiting device/ })).toBeNull();
  });

  it.each([['says there are none', { hasMore: false }], ['is older and does not say', {}]])('says nothing when the server %s', async (_case, over) => {
    body = answer(namesakes, over);
    await open();
    expect(screen.queryByTestId('deploy-keys-cut')).toBeNull();
    expect(screen.getAllByRole('link', { name: /waiting device/ }).length).toBeGreaterThan(0);
  });
});

it('another partner starts anew: nothing of the former one stays, and its late answer is dropped', async () => {
  let late!: () => void;
  fetchMock.mockImplementation((input) => (String(input).endsWith('=p1')
    ? new Promise((resolve) => { late = () => resolve(Response.json(answer([key(1, { name: 'Former key' })]))); })
    : Promise.resolve(Response.json(answer([key(2)], { partnerId: 'p2' })))));
  window.history.replaceState(null, '', '/devices/unassigned#deploy-keys');
  const { rerender } = render(<DeployKeysPanel partnerId="p1" />);
  rerender(<DeployKeysPanel partnerId="p2" />);
  await screen.findByTestId('deploy-keys-table');
  await act(async () => { late(); });
  expect(names()).toEqual(['k2']);
  expect(screen.queryByText('Former key')).toBeNull();
});

it('the command palette leads to this tab', () => {
  expect(PALETTE_VIEWS.map((view) => view.href)).toContain('/devices/unassigned#deploy-keys');
});
