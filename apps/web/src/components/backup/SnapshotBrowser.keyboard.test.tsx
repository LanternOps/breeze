import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SnapshotBrowser from './SnapshotBrowser';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: '', json: async () => payload }) as unknown as Response;

const snapshot = {
  id: 'snap-1', label: 'Nightly', createdAt: '2026-03-31T00:00:00Z', expiresAt: '2026-04-30T00:00:00Z', fileCount: 5,
  legalHold: false, isImmutable: false, immutableUntil: null, immutabilityEnforcement: null as string | null,
};
const folders: Record<string, object[]> = {
  '': [{ name: 'Data', path: '/Data', type: 'directory' }],
  '/Data': [{ name: 'Data', path: '/Data/Data', type: 'directory' }, { name: 'report.txt', path: '/Data/report.txt', type: 'file' }],
  '/Data/Data': [{ name: 'deep.txt', path: '/Data/Data/deep.txt', type: 'file' }],
};
let list: () => Response | Promise<Response>;
let change: ReturnType<typeof held<Response>>;
const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never });
  vi.clearAllMocks();
  window.location.hash = '';
  change = held<Response>();
  list = () => json({ data: [snapshot] });
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (init?.method && init.method !== 'GET') return change.promise;
    if (url.pathname === '/backup/snapshots') return list();
    return json({ data: folders[url.searchParams.get('dir') ?? ''] ?? [], nextCursor: null });
  });
});

const protectedBy: Array<[string, object, string, boolean, object]> = [
  ['Apply legal hold', {}, 'Apply legal hold', false, { legalHold: true }],
  ['Release legal hold', { legalHold: true }, 'Release legal hold', true, { legalHold: false }],
  ['Apply immutability', {}, 'Apply immutability', true, { isImmutable: true, immutabilityEnforcement: 'application' }],
  ['Release app immutability', { isImmutable: true, immutabilityEnforcement: 'application' }, 'Release app immutability', true, { isImmutable: false, immutabilityEnforcement: null }],
];

describe.each(protectedBy)('%s', (_title, before, name, asks, after) => {
  const press = async () => {
    list = () => json({ data: [{ ...snapshot, ...before }] });
    render(<SnapshotBrowser />);
    await screen.findByText(/Protection Controls/i);
    fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
    const button = screen.getByRole('button', { name });
    button.focus();
    fireEvent.click(button);
    return { button, last: asks ? screen.getByTestId('snapshot-protection-confirm') : button };
  };

  it('sends one request for two presses in one moment', async () => {
    const { last } = await press();
    if (asks) fireEvent.click(last);
    fireEvent.click(last);
    for (const each of screen.getAllByRole('button', { name: /hold|immutability|Working/i })) fireEvent.click(each);
    expect(screen.queryByTestId('snapshot-protection-dialog')).toBeNull();
    expect(sent()).toHaveLength(1);
    await act(async () => change.answer(json({ ...snapshot, ...before, ...after })));
    expect(sent()).toHaveLength(1);
  });

  it('keeps the focus while it works, and has a place for it afterwards', async () => {
    const { button, last } = await press();
    if (asks) fireEvent.click(last);
    await waitFor(() => expect(button).toHaveFocus());
    expectWaiting(button);
    await act(async () => change.answer(json({ ...snapshot, ...before, ...after })));
    // What it did is done and it is off now, so the next step has the focus: the reason of the next change.
    if (name === 'Apply immutability') expect(button).toHaveFocus();
    else {
      expect(button).toBeDisabled();
      expect(screen.getByLabelText(/^Reason/i)).toHaveFocus();
    }
  });

  it('keeps the focus when it fails', async () => {
    const { button, last } = await press();
    if (asks) fireEvent.click(last);
    await waitFor(() => expect(button).toHaveFocus());
    await act(async () => change.answer(json({ error: 'no' }, false)));
    expectReady(button);
    expect(button).toHaveFocus();
  });
});

it('leaves a person alone who pressed on an empty place while the hold was set', async () => {
  render(<SnapshotBrowser />);
  await screen.findByText(/Protection Controls/i);
  fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
  const button = screen.getByRole('button', { name: 'Apply legal hold' });
  button.focus();
  fireEvent.click(button);
  fireEvent.pointerDown(document.body);
  button.blur();
  await act(async () => change.answer(json({ ...snapshot, legalHold: true })));
  expect(button).toBeDisabled();
  expect(document.body).toHaveFocus();
});

it('leaves the focus alone when the person went on while the hold was set', async () => {
  render(<SnapshotBrowser />);
  await screen.findByText(/Protection Controls/i);
  fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
  const button = screen.getByRole('button', { name: 'Apply legal hold' });
  button.focus();
  fireEvent.click(button);
  const search = screen.getByTestId('snapshot-search-input');
  search.focus();
  await act(async () => change.answer(json({ ...snapshot, legalHold: true })));
  expect(search).toHaveFocus();
});

describe('Refresh', () => {
  const reads = () => fetchMock.mock.calls.filter(([url]) => url === '/backup/snapshots').length;

  it.each([['with snapshots', [snapshot]], ['without any', []]])('keeps the focus %s, and reads once', async (_name, data) => {
    list = () => json({ data });
    render(<SnapshotBrowser />);
    const button = await screen.findByRole('button', { name: 'Refresh' });
    const again = held<Response>();
    list = () => again.promise;
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    expectWaiting(button);
    expect(reads()).toBe(2);
    await act(async () => again.answer(json({ data })));
    expectReady(button);
    expect(button).toHaveFocus();
  });

  it('a failed one without any snapshot hands the focus to Try again, and that one back to Refresh', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    list = () => json({ data: [] });
    render(<SnapshotBrowser />);
    const button = await screen.findByRole('button', { name: 'Refresh' });
    list = () => json({ error: 'no' }, false);
    button.focus();
    fireEvent.click(button);
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByRole('alert')).toHaveTextContent('The snapshots could not be loaded.');
    expect(retry).toHaveFocus();
    list = () => json({ data: [snapshot] });
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus());
    spy.mockRestore();
  });
});

describe('a failed refresh with snapshots on screen', () => {
  const words = 'This could not be refreshed. What is shown may be out of date.';
  const failed = async () => {
    render(<SnapshotBrowser />);
    const refresh = await screen.findByRole('button', { name: 'Refresh' });
    await screen.findByText(/Protection Controls/i);
    list = () => json({ error: 'no' }, false);
    refresh.focus();
    fireEvent.click(refresh);
    return { refresh, alert: await screen.findByRole('alert') };
  };
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.mocked(console.error).mockRestore(); });

  it('says so above the snapshots, which stay, and leaves the focus on Refresh', async () => {
    const { refresh, alert } = await failed();
    expect(alert).toHaveTextContent(words);
    expect(screen.getByText(/Protection Controls/i)).toBeInTheDocument();
    expect(screen.queryByText('The snapshots could not be loaded.')).toBeNull();
    expect(refresh).toHaveFocus();
  });

  it('keeps the notice and the focus on Retry while it reads again, and when that fails too', async () => {
    await failed();
    const retry = screen.getByRole('button', { name: 'Retry' });
    const again = held<Response>();
    list = () => again.promise;
    retry.focus();
    fireEvent.click(retry);
    expectWaiting(retry);
    await act(async () => again.answer(json({}, false)));
    expectReady(retry);
    expect(retry).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent(words);
  });

  it('a read that succeeds takes the notice away, and Refresh has the focus', async () => {
    await failed();
    const retry = screen.getByRole('button', { name: 'Retry' });
    list = () => json({ data: [snapshot] });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('button', { name: 'Refresh' })).toHaveFocus();
  });
});

it('a result is put into a region that was there before it', async () => {
  render(<SnapshotBrowser />);
  await screen.findByText(/Protection Controls/i);
  const region = screen.getByTestId('snapshot-results');
  expect(region).toHaveAttribute('role', 'status');
  expect(region).toBeEmptyDOMElement();
  fireEvent.click(screen.getByRole('button', { name: 'Apply legal hold' }));
  await waitFor(() => expect(region).toHaveTextContent(/reason/i));
  fireEvent.change(screen.getByLabelText(/^Reason/i), { target: { value: 'Audit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply legal hold' }));
  await act(async () => change.answer(json({ ...snapshot, legalHold: true })));
  await waitFor(() => expect(region).toHaveTextContent(/legal hold/i));
  expect(screen.getByTestId('snapshot-results')).toBe(region);
});

describe('a folder opened from the table', () => {
  const path = () => screen.getByTestId('snapshot-path');
  const open = (index = -1) => {
    const button = screen.getAllByRole('button', { name: 'Data/' }).at(index)!;
    button.focus();
    fireEvent.click(button);
  };

  it('hands the focus to the path above the table, also in a folder of the same name', async () => {
    render(<SnapshotBrowser />);
    await screen.findByRole('button', { name: 'Data/' });
    open();
    expect(path()).toHaveFocus();
    expect(path()).toHaveTextContent('Path:/Data');
    await screen.findByText('report.txt');
    expect(path()).toHaveFocus();
    open();
    await screen.findByText('deep.txt');
    expect(path()).toHaveFocus();
    expect(path()).toHaveTextContent('Path:/Data/Data');
  });

  it('leaves the focus in the tree for a folder opened there', async () => {
    render(<SnapshotBrowser />);
    const inTree = await screen.findByRole('button', { name: 'Data' });
    inTree.focus();
    fireEvent.click(inTree);
    await screen.findByText('report.txt');
    expect(inTree).toHaveFocus();
  });
});
