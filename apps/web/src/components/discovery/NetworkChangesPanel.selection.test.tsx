import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./NetworkChangeDetailModal', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const change = (n: number, acknowledged = false) => ({
  id: `evt-${n}`, orgId: 'org-1', siteId: 'site-1', eventType: 'new_device', ipAddress: `192.0.2.${n}`, hostname: `host-${n}`,
  acknowledged, detectedAt: '2026-12-01T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z',
});

// Event 3 is acknowledged: it lies between events that are not.
let rows = [1, 2, 3, 4, 5].map((n) => change(n, n === 3));
let releaseAck: (() => void) | null = null;

const table = () => within(screen.getByTestId('responsive-table-desktop'));
const tableRow = (n: number) => screen.getByTestId('responsive-table-desktop').querySelector<HTMLElement>(`tr[data-focus-row="evt-${n}"]`);
const box = (n: number) => within(tableRow(n)!).getByRole('checkbox') as HTMLInputElement;
const all = () => table().getAllByRole('checkbox')[0] as HTMLInputElement;
const sent = () => fetchMock.mock.calls
  .filter(([url]) => String(url).endsWith('/bulk-acknowledge'))
  .map(([, init]) => (JSON.parse(String(init?.body)) as { eventIds: string[] }).eventIds);
const press = async () => { await act(async () => { fireEvent.click(screen.getByText('Acknowledge Selected')); }); };
const settled = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

beforeEach(async () => {
  window.location.hash = '#changes&changes.ack=all';
  rows = [1, 2, 3, 4, 5].map((n) => change(n, n === 3));
  releaseAck = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/bulk-acknowledge')) {
      const { eventIds } = JSON.parse(String(init?.body)) as { eventIds: string[] };
      if (releaseAck) await new Promise<void>((done) => { releaseAck = done; });
      rows = rows.map((row) => (eventIds.includes(row.id) ? { ...row, acknowledged: true } : row));
      return json({ success: true, acknowledgedCount: eventIds.length });
    }
    if (url.startsWith('/network/changes')) return json({ data: rows });
    return json({ data: [] });
  });
  render(<NetworkChangesPanel currentOrgId="org-1" siteOptions={[]} timezone="UTC" />);
  await waitFor(() => expect(box(1)).toBeEnabled());
});

describe('changes that are acknowledged together', () => {
  it('sends the one that is ticked', async () => {
    fireEvent.click(box(4));
    await press();
    expect(sent()).toEqual([['evt-4']]);
  });

  it('sends all that are not acknowledged yet', async () => {
    fireEvent.click(all());
    expect(box(3)).not.toBeChecked();
    expect(screen.getByText('4 unacknowledged event(s) selected')).toBeInTheDocument();
    await press();
    expect(sent()).toEqual([['evt-1', 'evt-2', 'evt-4', 'evt-5']]);
  });

  it('leaves out one whose tick was taken away again', async () => {
    fireEvent.click(all());
    fireEvent.click(box(2));
    await press();
    expect(sent()).toEqual([['evt-1', 'evt-4', 'evt-5']]);
  });

  it('leaves out one that is gone or was acknowledged elsewhere', async () => {
    fireEvent.click(all());
    rows = rows.filter((row) => row.id !== 'evt-1').map((row) => (row.id === 'evt-2' ? { ...row, acknowledged: true } : row));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(tableRow(1)).toBeNull());
    await press();
    expect(sent()).toEqual([['evt-4', 'evt-5']]);
  });
});

describe('one tick for all changes', () => {
  it('shows the mixed state', () => {
    fireEvent.click(box(1));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(all()).toBeChecked();
    fireEvent.click(all());
    expect(box(1)).not.toBeChecked();
  });

  it('ticks a range with Shift, without the acknowledged one in it', async () => {
    fireEvent.click(box(2));
    fireEvent.click(box(5), { shiftKey: true });
    await press();
    expect(sent()).toEqual([['evt-2', 'evt-4', 'evt-5']]);
  });

  it('is offered above the cards of a phone too', () => {
    const cards = within(screen.getByTestId('responsive-table-cards'));
    fireEvent.click(cards.getByRole('checkbox', { name: 'Select all' }));
    expect(all()).toBeChecked();
  });

  it('unticks an event that was acknowledged elsewhere', async () => {
    fireEvent.click(box(1));
    rows = rows.map((row) => (row.id === 'evt-1' ? { ...row, acknowledged: true } : row));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(box(1)).toBeDisabled());
    expect(box(1)).not.toBeChecked();
  });

  it('keeps no tick under another filter', async () => {
    fireEvent.click(box(1));
    expect(box(1)).toBeChecked();
    window.location.hash = '#changes&changes.ack=all&changes.type=new_device';
    await waitFor(() => expect(box(1)).not.toBeChecked());
  });

  it('keeps a tick that was made while others were being acknowledged', async () => {
    releaseAck = () => {};
    fireEvent.click(box(1));
    await press();
    fireEvent.click(box(5));
    releaseAck!();
    await settled();
    await waitFor(() => expect(box(1)).toBeDisabled());
    expect(box(5)).toBeChecked();
  });

  it('names the event of each tick', () => {
    expect(box(2)).toHaveAccessibleName('Select host-2');
  });
});

it('until the answer for the present filter is there, nothing of the former one can be ticked or acknowledged', async () => {
  fireEvent.click(box(1));
  const usual = fetchMock.getMockImplementation()!;
  let answer!: () => void;
  const held = new Promise<void>((done) => { answer = done; });
  fetchMock.mockImplementation(async (input, init) => {
    if (String(input).includes('eventType=new_device')) await held;
    return usual(input, init);
  });
  window.location.hash = '#changes&changes.ack=all&changes.type=new_device';
  await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('eventType=new_device'));
  expect(box(1)).toBeDisabled();
  expect(all()).toBeDisabled();
  fireEvent.click(box(1));
  expect(screen.getByText('0 unacknowledged event(s) selected')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Acknowledge Selected' })).toBeDisabled();
  for (const name of ['Ack', 'Link']) {
    for (const button of within(tableRow(1)!).getAllByRole('button', { name })) expect(button).toBeDisabled();
  }
  await act(async () => { answer(); await held; });
  await waitFor(() => expect(box(1)).toBeEnabled());
  expect(within(tableRow(1)!).getByRole('button', { name: 'Ack' })).toBeEnabled();
  fireEvent.click(box(1));
  await press();
  expect(sent()).toEqual([['evt-1']]);
});
