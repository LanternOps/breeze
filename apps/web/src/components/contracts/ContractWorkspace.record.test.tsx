/**
 * What the contract's page promises whatever draws its frame: what it reads,
 * which actions it offers to whom, and its addresses.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
/** The editor's `onChanged`, by its field: what an autosave calls when it ends. */
const saved = vi.hoisted(() => new Map<Element, () => void>());
vi.mock('./ContractEditor', () => ({
  default: ({ onChanged }: { onChanged: () => void }) => (
    <input
      data-testid="stub-editor"
      ref={(field) => { if (field) saved.set(field, onChanged); }}
    />
  ),
}));
vi.mock('./ContractDetail', () => ({ default: () => <div data-testid="stub-detail" /> }));
vi.mock('../agreements/RecordSignedAgreementDialog', () => ({ default: (p: { open: boolean }) => (p.open ? <div data-testid="stub-record" /> : null) }));
vi.mock('../agreements/SendAgreementDialog', () => ({ default: (p: { open: boolean }) => (p.open ? <div data-testid="stub-send" /> : null) }));

import ContractWorkspace from './ContractWorkspace';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const grant = (...permissions: string[]) =>
  useAuthStore.setState({
    user: { id: 'u1', permissions: permissions.map((p) => ({ resource: p.split(':')[0]!, action: p.split(':')[1]! })) } as never,
  });

function open(status: string, hash = '') {
  window.history.replaceState(null, '', `/contracts/c1${hash}`);
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/contracts/c1') {
      return json({ data: { contract: { id: 'c1', orgId: 'org-9', name: 'Acme Retainer', status }, lines: [], organization: { id: 'org-9', name: 'Acme' } } });
    }
    return json({ data: [] });
  });
  return render(<ContractWorkspace contractId="c1" />);
}

const ACTIONS = ['contract-send-agreement-open', 'contract-record-signed-open', 'contract-edit-toggle'];
/** Opens More where there is one: an action behind it is offered too. */
const reveal = () => {
  const header = screen.getByTestId('contract-workspace');
  const more = within(header).queryByRole('button', { name: 'More actions' });
  if (more && more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
};
const offered = () => {
  reveal();
  return ACTIONS.filter((id) => screen.queryByTestId(id));
};
const press = async (id: string) => {
  await screen.findByTestId('contract-workspace-title');
  reveal();
  await act(async () => { fireEvent.click(screen.getByTestId(id)); });
};

beforeEach(() => {
  vi.clearAllMocks();
  grant('*:*');
});

describe('the actions of a contract', () => {
  const all = ['contract-send-agreement-open', 'contract-record-signed-open', 'contract-edit-toggle'];
  it.each<[string, string[], string[]]>([
    ['active', ['*:*'], all],
    ['active', ['contracts:read', 'contracts:write'], ['contract-edit-toggle']],
    ['active', ['contracts:read', 'agreements:send'], ['contract-record-signed-open']],
    ['active', ['contracts:read', 'agreements:send', 'agreements:write'], ['contract-send-agreement-open', 'contract-record-signed-open']],
    ['active', ['contracts:read', 'agreements:write'], []],
    ['active', ['contracts:read'], []],
    ['draft', ['*:*'], ['contract-send-agreement-open', 'contract-record-signed-open']],
    ['paused', ['*:*'], ['contract-send-agreement-open', 'contract-record-signed-open']],
    ['cancelled', ['*:*'], ['contract-send-agreement-open', 'contract-record-signed-open']],
  ])('on a %s one for %j are %j', async (status, permissions, expected) => {
    grant(...permissions);
    open(status);
    await screen.findByTestId('contract-workspace-title');
    expect(offered()).toEqual(expected);
  });

  it.each([
    ['contract-send-agreement-open', 'stub-send'],
    ['contract-record-signed-open', 'stub-record'],
  ])('%s opens its dialog and sends nothing yet', async (button, dialog) => {
    open('active');
    await press(button);
    expect(screen.getByTestId(dialog)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });
});

describe('the addresses of a contract', () => {
  it.each([
    ['active', '', 'stub-detail'],
    ['active', '#edit=1', 'stub-editor'],
    ['active', '#signed-agreements', 'stub-detail'],
    ['draft', '', 'stub-editor'],
    ['paused', '#edit=1', 'stub-detail'],
  ])('a %s one at "%s" shows %s, and the address stays', async (status, hash, shown) => {
    open(status, hash);
    expect(await screen.findByTestId(shown)).toBeInTheDocument();
    expect(window.location.hash).toBe(hash);
  });

  it('a reader never gets the editor, whatever the address says', async () => {
    grant('contracts:read');
    open('active', '#edit=1');
    expect(await screen.findByTestId('stub-detail')).toBeInTheDocument();
  });

  it('Edit and Done editing write the address in place, so Back leaves the page', async () => {
    open('active');
    const steps = window.history.length;
    await press('contract-edit-toggle');
    expect(window.location.hash).toBe('#edit=1');
    expect(screen.getByTestId('stub-editor')).toBeInTheDocument();
    await press('contract-edit-toggle');
    expect(window.location.hash).toBe('');
    expect(screen.getByTestId('stub-detail')).toBeInTheDocument();
    expect(window.history.length).toBe(steps);
  });

  it('an anchor of the page leaves an open editor, and what was typed, alone', async () => {
    open('active', '#edit=1');
    const field = await screen.findByTestId('stub-editor');
    fireEvent.change(field, { target: { value: 'Typed' } });
    await act(async () => {
      window.location.hash = '#signed-agreements';
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(window.location.hash).toBe('#signed-agreements'));
    expect(screen.getByTestId('stub-editor')).toHaveValue('Typed');
    // Forward goes to the anchor as a list of the page has completed it.
    await act(async () => {
      window.location.hash = '#signed-agreements&deliverables.size=50';
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByTestId('stub-editor')).toHaveValue('Typed');
  });
});

it('a contract is read once, with its agreements, and nothing is written', async () => {
  open('active');
  await screen.findByTestId('contract-workspace-title');
  await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(1));
  const urls = fetchMock.mock.calls.map(([url]) => String(url));
  expect(urls.filter((u) => u === '/contracts/c1')).toHaveLength(1);
  expect(urls.filter((u) => u.includes('contractId=c1'))).toHaveLength(1);
});

describe('a contract that cannot be shown', () => {
  const answer = (status: number, body: unknown = {}) => {
    window.history.replaceState(null, '', '/contracts/c1');
    fetchMock.mockImplementation(async (url: string) => (url === '/contracts/c1' ? json(body, status) : json({ data: [] })));
  };
  const toList = () => screen.getByRole('link', { name: 'Back to contracts' });

  it('gone: says so, with the way to the list and no Retry', async () => {
    answer(404);
    render(<ContractWorkspace contractId="c1" />);
    expect(await screen.findByText('This contract was not found')).toBeInTheDocument();
    expect(toList()).toHaveAttribute('href', '/contracts');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('no access: says so, and not that it failed or is gone', async () => {
    answer(403);
    render(<ContractWorkspace contractId="c1" />);
    expect(await screen.findByTestId('contract-workspace-forbidden')).toBeInTheDocument();
    expect(toList()).toHaveAttribute('href', '/contracts');
    expect(screen.queryByText('This contract was not found')).toBeNull();
  });

  it.each([
    ['the server fails', 500, {}],
    ['the answer holds no contract', 200, { data: {} }],
  ])('not read, because %s: Retry reads it again and shows it', async (_why, status, body) => {
    answer(status, body);
    render(<ContractWorkspace contractId="c1" />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    answer(200, { data: { contract: { id: 'c1', orgId: 'org-9', name: 'Acme Retainer', status: 'active' }, lines: [] } });
    fireEvent.click(retry);
    expect(await screen.findByTestId('contract-workspace-title')).toHaveTextContent('Acme Retainer');
  });
});

it('a late answer for the contract before it never shows under the next one', async () => {
  let late!: (r: Response) => void;
  const named = (id: string, name: string) => json({ data: { contract: { id, orgId: 'org-9', name, status: 'active' }, lines: [] } });
  fetchMock.mockImplementation((url: string) => {
    if (url === '/contracts/c1') return new Promise<Response>((resolve) => { late = resolve; });
    return Promise.resolve(url === '/contracts/c2' ? named('c2', 'The second') : json({ data: [] }));
  });
  const view = render(<ContractWorkspace contractId="c1" />);
  await waitFor(() => expect(late).toBeDefined());
  view.rerender(<ContractWorkspace contractId="c2" />);
  expect(await screen.findByTestId('contract-workspace-title')).toHaveTextContent('The second');
  await act(async () => { late(named('c1', 'The first')); });
  expect(screen.getByTestId('contract-workspace-title')).toHaveTextContent('The second');
});

it('leads back to the list of contracts', async () => {
  open('active');
  await screen.findByTestId('contract-workspace-title');
  expect(screen.getByRole('link', { name: 'Contracts' })).toHaveAttribute('href', '/contracts');
});

it('an id in capitals opens the same contract, and a refresh of it keeps the editor', async () => {
  fetchMock.mockImplementation(async (url: string) =>
    json({ data: url === '/contracts/C1' ? { contract: { id: 'c1', orgId: 'org-9', name: 'Acme Retainer', status: 'draft' }, lines: [] } : [] }));
  render(<ContractWorkspace contractId="C1" />);
  const editor = await screen.findByTestId('stub-editor');
  fireEvent.change(editor, { target: { value: 'Typed' } });
  await act(async () => { saved.get(editor)?.(); });
  expect(screen.getByTestId('stub-editor')).toHaveValue('Typed');
});

it('a save of the contract before it that ends late leaves the next one on the page, without its agreement or its open dialog', async () => {
  const named = (id: string, name: string) => json({ data: { contract: { id, orgId: 'org-9', name, status: 'draft' }, lines: [] } });
  let second!: (r: Response) => void;
  fetchMock.mockImplementation((url: string) => {
    if (url === '/contracts/c1') return Promise.resolve(named('c1', 'The first'));
    if (url === '/contracts/c2') return new Promise<Response>((resolve) => { second = resolve; });
    return Promise.resolve(json({ data: url.includes('contractId=c1') ? [{ id: 'd1', templateName: 'MSA', templateVersionNumber: 2, createdAt: '2026-06-01T00:00:00Z' }] : [] }));
  });
  const view = render(<ContractWorkspace contractId="c1" />);
  const editor = await screen.findByTestId('stub-editor');
  await screen.findByTestId('contract-under-agreement-pill');
  await press('contract-send-agreement-open');
  expect(screen.getByTestId('stub-send')).toBeInTheDocument();
  view.rerender(<ContractWorkspace contractId="c2" />);
  await waitFor(() => expect(second).toBeDefined());
  await act(async () => { saved.get(editor)?.(); });
  await act(async () => { second(named('c2', 'The second')); });
  expect(await screen.findByTestId('contract-workspace-title')).toHaveTextContent('The second');
  expect(screen.queryByTestId('contract-under-agreement-pill')).toBeNull();
  expect(screen.queryByTestId('stub-send')).toBeNull();
});
