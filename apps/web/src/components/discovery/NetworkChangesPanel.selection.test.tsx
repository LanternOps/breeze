import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmLeave } from '@/lib/unsavedWork';
import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';
import { rowAction } from './rowActionsTestKit';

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
const ticked = () => screen.queryByTestId('network-changes-bulk');
/** Opens the question of the bulk bar and says yes to it. */
const ask = () => fireEvent.click(screen.getByTestId('network-changes-bulk-action-acknowledge'));
const confirm = async () => { await act(async () => { fireEvent.click(await screen.findByTestId('changes-acknowledge-confirm')); }); };
const press = async () => { ask(); await confirm(); };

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
    expect(ticked()).toHaveTextContent('4 selected');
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

  it('follows the ticks that are set on the cards of a phone', () => {
    const cards = within(screen.getByTestId('responsive-table-cards'));
    for (const n of [1, 2, 4, 5]) fireEvent.click(cards.getByRole('checkbox', { name: `Select host-${n}` }));
    expect(all()).toBeChecked();
  });

  it('unticks an event that was acknowledged elsewhere', async () => {
    fireEvent.click(box(1));
    rows = rows.map((row) => (row.id === 'evt-1' ? { ...row, acknowledged: true } : row));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(box(1)).toBeDisabled());
    await waitFor(() => expect(box(1)).not.toBeChecked());
  });

  it('keeps no tick under another filter', async () => {
    fireEvent.click(box(1));
    expect(box(1)).toBeChecked();
    window.location.hash = '#changes&changes.ack=all&changes.type=new_device';
    await waitFor(() => expect(box(1)).not.toBeChecked());
  });

  it('takes the ticks off what was acknowledged, and the bar with them', async () => {
    expect(ticked()).toBeNull();
    fireEvent.click(box(1));
    expect(ticked()).not.toBeNull();
    await press();
    await waitFor(() => expect(box(1)).toBeDisabled());
    expect(box(1)).not.toBeChecked();
    expect(ticked()).toBeNull();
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
  fireEvent.click(box(1));
  fireEvent.click(all());
  expect(ticked()).toBeNull();
  for (const name of ['Acknowledge', 'Link']) expect(rowAction(name)).toHaveAttribute('aria-disabled', 'true');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await act(async () => { answer(); await held; });
  await waitFor(() => expect(box(1)).toBeEnabled());
  expect(rowAction('Acknowledge')).not.toHaveAttribute('aria-disabled', 'true');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  fireEvent.click(box(1));
  await press();
  expect(sent()).toEqual([['evt-1']]);
});

describe('the question before several changes are acknowledged', () => {
  const question = () => within(screen.getByRole('dialog'));

  it('names them, and sends nothing until it is answered', async () => {
    fireEvent.click(box(1));
    fireEvent.click(box(4));
    ask();
    expect(await screen.findByRole('dialog')).toHaveAccessibleName('Acknowledge the ticked events (2)');
    expect(question().getByText('host-1')).toBeInTheDocument();
    expect(question().getByText('host-4')).toBeInTheDocument();
    expect(question().queryByText('host-2')).toBeNull();
    expect(sent()).toEqual([]);
    fireEvent.click(question().getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(box(1)).toBeChecked();
    expect(sent()).toEqual([]);
  });

  it('sends the note that was written in it, which outlives a closed question', async () => {
    fireEvent.click(box(1));
    ask();
    fireEvent.change(await screen.findByLabelText('Note for all of them (optional)'), { target: { value: ' planned move ' } });
    fireEvent.click(question().getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await press();
    const [, init] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/bulk-acknowledge'))!;
    expect(JSON.parse(String(init?.body))).toEqual({ eventIds: ['evt-1'], notes: 'planned move' });
    await waitFor(() => expect(box(1)).toBeDisabled());
    fireEvent.click(box(2));
    ask();
    expect(await screen.findByLabelText('Note for all of them (optional)')).toHaveValue('');
  });

  it('cannot be closed or answered twice while it is being sent', async () => {
    releaseAck = () => {};
    fireEvent.click(box(1));
    await press();
    expect(question().getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await confirm();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(sent()).toHaveLength(1);
    await act(async () => { releaseAck!(); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('leaving the page with a note that is not sent', () => {
  it('is asked while the question is open; the question itself keeps the note and asks nothing', async () => {
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(box(1));
    ask();
    expect(confirmLeave()).toBe(true);
    fireEvent.change(await screen.findByTestId('changes-acknowledge-note'), { target: { value: 'New printer' } });
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(confirmLeave()).toBe(true);
    ask();
    expect(await screen.findByTestId('changes-acknowledge-note')).toHaveValue('New printer');
    leave.mockRestore();
  });
});
