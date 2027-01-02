import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { fetchWithAuth } from '../../stores/auth';
import RecommendedMonitors from './RecommendedMonitors';
import { useOrgStore } from '../../stores/orgStore';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

const monitor = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Device offline',
  builtinKey: 'shipped-key',
  orgId: null,
  partnerId: '22222222-2222-4222-8222-222222222222',
  attachmentCount: 0,
};
const disk = { ...monitor, id: '44444444-4444-4444-8444-444444444444', name: 'Disk full' };
const policyId = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  vi.resetAllMocks();
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json({ data: { configPolicyId: policyId } }, 201);
    if (input.endsWith('/features')) return json({ data: [] });
    return json({ data: input.startsWith('/configuration-policies') ? [{ id: policyId, name: 'Servers', orgId: null }] : [] });
  });
});

it('labels the opener as an action, not the noun phrase used for the select (sweep D6)', () => {
  render(<RecommendedMonitors rows={[monitor]} onAttached={vi.fn()} />);
  const opener = screen.getByTestId('recommended-open');
  expect(opener).not.toHaveTextContent('Configuration policy');
  expect(opener.textContent).toMatch(/attach/i);
});

it('opens the dialog that every monitor is attached with, for all of them, and attaches them', async () => {
  const onAttached = vi.fn();
  render(<RecommendedMonitors rows={[monitor, disk]} onAttached={onAttached} />);
  expect(screen.queryByTestId('deploy-monitor-dialog')).toBeNull();
  fireEvent.click(screen.getByTestId('recommended-open'));
  const dialog = await screen.findByTestId('deploy-monitor-dialog');
  expect(dialog).toHaveTextContent('2 monitors');
  expect(dialog).toHaveTextContent('Device offline, Disk full');
  expect(screen.getByTestId('deploy-monitor-mode-new')).toBeInTheDocument();
  await screen.findByRole('option', { name: /Servers/ });
  fireEvent.change(screen.getByTestId('deploy-monitor-existing-select'), { target: { value: policyId } });
  fireEvent.click(screen.getByTestId('deploy-monitor-submit'));
  await waitFor(() => expect(onAttached).toHaveBeenCalledOnce());
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => url)).toEqual(
    [monitor, disk].map(({ id }) => `/monitor-definitions/${id}/attachments`),
  );
  expect(screen.queryByTestId('deploy-monitor-dialog')).toBeNull();
});

it('names the one monitor when there is only one', async () => {
  render(<RecommendedMonitors rows={[monitor]} onAttached={vi.fn()} />);
  fireEvent.click(screen.getByTestId('recommended-open'));
  expect(await screen.findByTestId('deploy-monitor-dialog')).toHaveTextContent('Device offline');
});

it('keeps the dialog on the monitors it was opened for while the list is read again', async () => {
  const view = render(<RecommendedMonitors rows={[monitor, disk]} onAttached={vi.fn()} />);
  fireEvent.click(screen.getByTestId('recommended-open'));
  view.rerender(<RecommendedMonitors rows={[{ ...monitor, attachmentCount: 1 }, { ...disk, attachmentCount: 1 }]} onAttached={vi.fn()} />);
  expect(screen.getByTestId('deploy-monitor-dialog')).toHaveTextContent('2 monitors');
});

it('hides deployed or unknown-count built-ins and never uses ordinary definitions', () => {
  const { container } = render(
    <RecommendedMonitors
      rows={[
        { ...monitor, attachmentCount: 1 },
        { ...monitor, attachmentCount: undefined },
        { ...monitor, builtinKey: null },
      ]}
      onAttached={vi.fn()}
    />,
  );
  expect(container).toBeEmptyDOMElement();
});

it('says how many it attaches when the filter hides some of them, and attaches them all', async () => {
  const others = ['a', 'b'].map((id) => ({ ...monitor, id }));
  const strip = (isShown?: (row: { id: string }) => boolean, rows = [monitor, ...others]) =>
    <RecommendedMonitors rows={rows} isShown={isShown} onAttached={vi.fn()} />;
  const view = render(strip((row) => row.id === 'a'));
  expect(screen.getByTestId('recommended-hidden')).toHaveTextContent('Attaches 3 monitors, 2 of them hidden by the filter.');
  view.rerender(strip(() => false, [monitor]));
  expect(screen.getByTestId('recommended-hidden')).toHaveTextContent('Attaches 1 monitor, hidden by the filter.');
  view.rerender(strip(() => true));
  expect(screen.queryByTestId('recommended-hidden')).toBeNull();
  view.rerender(strip());
  expect(screen.queryByTestId('recommended-hidden')).toBeNull();
  fireEvent.click(screen.getByTestId('recommended-open'));
  expect(await screen.findByTestId('deploy-monitor-dialog')).toHaveTextContent('3 monitors');
});

describe('an organization in view has none of them', () => {
  const attached = { ...monitor, attachmentCount: 2, enabled: true };
  const organizations = ['Delta', 'Acme', 'Echo', 'Birch', 'Cedar'].map((name) => ({ id: name.toLowerCase(), name }));
  const answers = (read: () => Response | Promise<Response>) => fetchMock.mockImplementation(async (input: string) =>
    input.startsWith('/monitor-definitions/coverage') ? read() : json({ data: [] }));
  const coverage = (rows: Record<string, string>) => json({ data: Object.entries(rows).map(([orgId, watched]) => ({ orgId, watched })) });
  const strip = (rows: object[] = [attached]) => <RecommendedMonitors rows={rows as never} onAttached={vi.fn()} />;
  const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/monitor-definitions/coverage'));

  beforeEach(() => { useOrgStore.setState({ organizations: organizations as never }); });

  it('stays, names the organization, and offers the monitors that others have', async () => {
    answers(() => coverage({ acme: 'yes', birch: 'no', cedar: 'unknown' }));
    render(strip());
    expect(await screen.findByTestId('recommended-not-attached')).toHaveTextContent(/^Not attached for: Birch$/);
    expect(asked()[0]![0]).toBe('/monitor-definitions/coverage?monitors=recommended');
    fireEvent.click(screen.getByTestId('recommended-open'));
    expect(await screen.findByTestId('deploy-monitor-dialog')).toHaveTextContent('Device offline');
  });

  it('names the first three and how many more', async () => {
    answers(() => coverage({ acme: 'no', birch: 'no', cedar: 'no', delta: 'no', echo: 'no' }));
    render(strip());
    expect(await screen.findByTestId('recommended-not-attached')).toHaveTextContent('Not attached for: Acme, Birch, Cedar and 2 more');
  });

  it('goes when every organization has one', async () => {
    answers(() => coverage({ acme: 'yes', birch: 'yes' }));
    const { container } = render(strip());
    await waitFor(() => expect(asked()).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });

  it('claims nothing when the read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answers(() => json({}, 500));
    const { container } = render(strip());
    await waitFor(() => expect(asked()).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });

  it('offers none that is switched off or attaches itself', async () => {
    answers(() => coverage({ acme: 'no' }));
    render(strip([
      attached, { ...disk, attachmentCount: 1, enabled: false },
      { ...disk, id: 'b', name: 'Backup missed', builtinKey: 'backup_missed', attachmentCount: 1, enabled: true },
    ]));
    await screen.findByTestId('recommended-not-attached');
    fireEvent.click(screen.getByTestId('recommended-open'));
    const dialog = await screen.findByTestId('deploy-monitor-dialog');
    expect(dialog).toHaveTextContent('Device offline');
    expect(dialog).not.toHaveTextContent(/Backup missed|Disk full/);
  });

  it('asks again when the attachments changed, and not when the rows are only drawn again', async () => {
    answers(() => coverage({ acme: 'no' }));
    const view = render(strip());
    await screen.findByTestId('recommended-not-attached');
    view.rerender(strip([{ ...attached }]));
    expect(asked()).toHaveLength(1);
    answers(() => coverage({ acme: 'yes' }));
    view.rerender(strip([{ ...attached, attachmentCount: 3 }]));
    await waitFor(() => expect(screen.queryByTestId('library-recommended')).toBeNull());
    expect(asked()).toHaveLength(2);
  });
});

describe('the names of the organizations are not known', () => {
  const attached = { ...monitor, attachmentCount: 2, enabled: true };
  const withoutThem = (...ids: string[]) => fetchMock.mockImplementation(async (input: string) =>
    json({ data: input.startsWith('/monitor-definitions/coverage') ? ids.map((orgId) => ({ orgId, watched: 'no' })) : [] }));
  const line = () => screen.findByTestId('recommended-not-attached');

  it('says how many there are when the list could not be read, and no "Unknown organization"', async () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: 'failed' });
    withoutThem('a', 'b');
    const view = render(<RecommendedMonitors rows={[attached]} onAttached={vi.fn()} />);
    expect(await line()).toHaveTextContent('Not attached for 2 organizations; their names could not be loaded.');
    view.unmount();
    withoutThem('a');
    render(<RecommendedMonitors rows={[attached]} onAttached={vi.fn()} />);
    expect(await line()).toHaveTextContent('Not attached for 1 organization; its name could not be loaded.');
  });

  it('names those it knows and counts the others', async () => {
    useOrgStore.setState({ organizations: [{ id: 'a', name: 'Alpha' }] as never, organizationsLoaded: false, organizationsFailure: 'failed' });
    withoutThem('a', 'b', 'c');
    render(<RecommendedMonitors rows={[attached]} onAttached={vi.fn()} />);
    expect(await line()).toHaveTextContent('Not attached for: Alpha and 2 more');
  });

  it('says nothing yet while the list is being read', async () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false, organizationsFailure: null });
    withoutThem('a');
    render(<RecommendedMonitors rows={[attached]} onAttached={vi.fn()} />);
    expect(await screen.findByTestId('library-recommended')).toBeInTheDocument();
    expect(screen.queryByTestId('recommended-not-attached')).toBeNull();
  });
});
