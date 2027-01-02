import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() };
});
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import WebhooksPage from './WebhooksPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const toast = vi.mocked(showToast);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: 'X', json: async () => payload }) as unknown as Response;
const hook = (id: string, name: string, over: object = {}) => ({
  id, orgId: 'org-1', name, url: `https://hooks.example.com/${id}`, events: ['alert.triggered'], headers: [], status: 'active', hasSecret: true, ...over,
});

let rows: unknown[];
/** Answers of the list that the test gives when it wants to; the first read is answered at once. */
let heldReads: Array<(rows: unknown[]) => void>;
let hold: boolean;
let write: (method: string, url: string, body: Record<string, unknown>) => Response | Promise<Response>;
const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method);

beforeEach(() => {
  fetchMock.mockReset();
  toast.mockReset();
  window.location.hash = '';
  rows = [hook('wh-1', 'Alert relay'), hook('wh-2', 'Other relay')];
  heldReads = [];
  hold = false;
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method) return write(init.method, url, init.body ? JSON.parse(String(init.body)) : {});
    if (url.startsWith('/webhooks?')) {
      if (!hold) return json({ data: rows });
      return new Promise((resolve) => { heldReads.push((data) => resolve(json({ data }))); });
    }
    return json({ data: [], pagination: { total: 0 } });
  });
});

const form = () => screen.queryByRole('dialog');
async function open() {
  render(<WebhooksPage />);
  await screen.findAllByText('Alert relay');
  hold = true;
}
async function edit(name: string, newName: string) {
  const row = screen.getAllByText(name)[0]!.closest('tr')!;
  const button = within(row).getByTitle('Edit webhook');
  button.focus();
  fireEvent.click(button);
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByDisplayValue(name), { target: { value: newName } });
  return within(dialog).getByRole('button', { name: 'Save Changes' });
}

describe('a webhook is saved and the list is still being read', () => {
  it('an edited one: the window is gone, the message is there, and the focus is back', async () => {
    write = (_method, _url, body) => json(hook('wh-1', String(body.name)));
    await open();
    const save = await edit('Alert relay', 'Renamed relay');
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(form()).toBeNull());
    expect(heldReads).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(writes()).toHaveLength(1);
    await waitFor(() => expect(screen.getAllByTitle('Edit webhook')[0]).toHaveFocus());

    // The same row opens with what was saved, without waiting for the read.
    fireEvent.click(screen.getAllByTitle('Edit webhook')[0]!);
    expect(within(await screen.findByRole('dialog')).getByDisplayValue('Renamed relay')).toBeInTheDocument();
    // The read that ends now leaves that window alone.
    await act(async () => { heldReads[0]!([hook('wh-1', 'Renamed relay'), hook('wh-2', 'Other relay')]); });
    expect(form()).not.toBeNull();
  });

  it('a refused one keeps the window, its text and the reason', async () => {
    write = () => json({ error: 'Name is taken' }, 409);
    await open();
    fireEvent.click(await edit('Alert relay', 'Other relay 2'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Name is taken' })));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByDisplayValue('Other relay 2')).toBeInTheDocument();
    expect(within(dialog).getByText('Name is taken')).toBeInTheDocument();
    expect(heldReads).toHaveLength(0);
  });

  it('a read from before a switch was turned does not turn it back', async () => {
    write = (_method, _url, body) => json(hook('wh-1', String(body.name ?? 'Renamed relay'), body));
    await open();
    fireEvent.click(await edit('Alert relay', 'Renamed relay'));
    await waitFor(() => expect(form()).toBeNull());
    const row = screen.getAllByText('Renamed relay')[0]!.closest('tr')!;
    const control = within(row).getByRole('button', { name: 'Active' });
    fireEvent.click(control);
    await waitFor(() => expect(writes()).toHaveLength(2));
    await waitFor(() => expect(control).toHaveTextContent('Disabled'));
    await act(async () => { heldReads[0]!([hook('wh-1', 'Renamed relay'), hook('wh-2', 'Other relay')]); });
    expect(control).toHaveTextContent('Disabled');
    expect(heldReads).toHaveLength(2);
  });
});

describe('a webhook is deleted and the list is still being read', () => {
  async function confirmDelete() {
    const button = screen.getAllByTitle('Delete webhook')[0]!;
    button.focus();
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    return within(dialog).getByRole('button', { name: 'Delete' });
  }

  it('the question and the row are gone, the message is there, and nothing is sent twice', async () => {
    write = () => json({ success: true });
    await open();
    const confirm = await confirmDelete();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(form()).toBeNull());
    expect(heldReads).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.queryByText('Alert relay')).toBeNull();
    expect(writes()).toHaveLength(1);
    // The focus does not fall out of the list with the row.
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('one that was gone already closes as well', async () => {
    write = () => json({ error: 'Webhook not found' }, 404);
    await open();
    fireEvent.click(await confirmDelete());
    await waitFor(() => expect(form()).toBeNull());
    expect(heldReads).toHaveLength(1);
    expect(screen.queryByText('Alert relay')).toBeNull();
  });
});

it('a webhook is created and the list is still being read: the window is gone, the next one opens at once', async () => {
  write = () => json(hook('wh-3', 'New relay'), 201);
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'New Webhook' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(document.getElementById('webhook-name')!, { target: { value: 'New relay' } });
  fireEvent.change(document.getElementById('webhook-url')!, { target: { value: 'https://hooks.example.com/wh-3' } });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Device Online/ }));
  fireEvent.change(document.getElementById('webhook-secret')!, { target: { value: 'signing-secret' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create Webhook' }));
  await waitFor(() => expect(form()).toBeNull());
  expect(heldReads).toHaveLength(1);
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  fireEvent.click(screen.getByRole('button', { name: 'New Webhook' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
});
