/**
 * After a removal that partly failed, the ticks decide what the next one sends:
 * a file that was queued must not go out a second time (#14905).
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

import FindingsTab from './FindingsTab';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

afterEach(() => { window.location.hash = ''; });
const fetchMock = vi.mocked(fetchWithAuth);
const finding = (id: string) => ({
  id, deviceId: 'dev-1', deviceName: 'pc', filePath: `/tmp/${id}.txt`, dataType: 'credential', patternId: 'p', risk: 'high',
  confidence: 0.9, status: 'open', lastSeenAt: '2026-05-21T00:00:00Z', createdAt: '2026-05-21T00:00:00Z',
});
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

let answers: Array<Response | Promise<Response>>;
const sent = () => fetchMock.mock.calls.filter(([url]) => url === '/sensitive-data/remediate').map(([, init]) => JSON.parse(String(init!.body)).findingIds);
const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/sensitive-data/report')).length;
const ticked = () => screen.getAllByRole('row').slice(1)
  .filter((row) => row.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked)
  .map((row) => /\/tmp\/(\w+)\.txt/.exec(row.textContent ?? '')![1]);

const partial = () => json({ data: { queued: [{ findingId: 'f1', commandId: 'c1' }], failed: [{ findingId: 'f2', error: 'Device is offline' }], updated: 2 } }, 202);

async function start(ids = ['f1', 'f2']) {
  render(<FindingsTab />);
  await screen.findAllByText('/tmp/f1.txt');
  for (const row of screen.getAllByRole('row').slice(1)) {
    if (ids.some((id) => row.textContent!.includes(`/tmp/${id}.txt`))) fireEvent.click(row.querySelector('input[type="checkbox"]')!);
  }
  submit();
}
function submit() {
  fireEvent.click(screen.getByRole('button', { name: /^Remediate/ }));
  fireEvent.click(screen.getByRole('button', { name: /Quarantine/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
}

const WAYS: Array<[string, () => void]> = [
  ['X', () => fireEvent.click(screen.getByRole('button', { name: 'Close' }))],
  ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
  ['the backdrop', () => fireEvent.click(document.querySelector('.dialog-backdrop')!)],
  ['Done', () => fireEvent.click(screen.getByRole('button', { name: 'Done' }))],
];

describe('the ticks after a removal', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'execute' }] } } as never);
    answers = [];
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url) => (url === '/sensitive-data/remediate'
      ? answers.shift()!
      : json({ data: ['f1', 'f2', 'f3'].map(finding), pagination: { page: 1, limit: 50, total: 3, totalPages: 1 } })));
  });

  it.each(WAYS)('closing with %s keeps the failed file ticked and sends only that one again', async (_name, close) => {
    answers = [partial(), json({ data: { queued: [{ findingId: 'f2', commandId: 'c2' }], failed: [], updated: 1 } }, 202)];
    await start();
    await screen.findByTestId('remediation-result');
    close();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(ticked()).toEqual(['f2']));

    submit();
    await screen.findByTestId('remediation-result');
    expect(sent()).toEqual([['f1', 'f2'], ['f2']]);
  });

  it('a file the answer does not mention keeps its tick', async () => {
    answers = [json({ data: { queued: [{ findingId: 'f1', commandId: 'c1' }], failed: [], updated: 1 } }, 202)];
    await start(['f1', 'f3']);
    await screen.findByTestId('remediation-result');
    WAYS[0]![1]();
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(ticked()).toEqual(['f3']));
  });

  it('cannot be closed while the request runs, and can be after it', async () => {
    let answer!: (r: Response) => void;
    answers = [new Promise<Response>((resolve) => { answer = resolve; })];
    await start();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled();
    for (const [, close] of WAYS.slice(0, 3)) close();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => answer(partial()));
    await screen.findByTestId('remediation-result');
    WAYS[1]![1]();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a request that failed as a whole keeps every tick', async () => {
    answers = [json({ error: 'No findings found' }, 404)];
    await start();
    await screen.findByText('No findings found');
    WAYS[1]![1]();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ticked()).toEqual(['f1', 'f2']);
    expect(reads()).toBe(1);
  });
});
