import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceEventLogViewer from './DeviceEventLogViewer';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);

const SENTENCE = 'Corrects device.update (first): the request that recorded this did not save its database changes.';
const base = {
  timestamp: '2026-12-27T10:00:00.000Z',
  action: 'device.update',
  message: 'Device updated — WS-01',
  category: 'device',
  result: 'success',
  actor: { type: 'user', name: 'Dana Admin', email: null },
  resource: { type: 'device', id: 'dev-1', name: 'WS-01' },
  initiatedBy: 'manual',
  details: null,
  errorMessage: null,
  ipAddress: null,
  correction: null,
  corrects: null,
};
const corrected = (outcome = 'not_saved') => ({ ...base, id: 'first', correction: { id: 'second', outcome, part: 'request' } });
const correcting = (outcome = 'not_saved') => ({
  ...base, id: 'second', action: 'audit.entry.corrected', message: 'Correction of an earlier entry — WS-01', result: 'failure',
  errorMessage: SENTENCE, corrects: { id: 'first', action: 'device.update', outcome },
});
const failed = { ...base, id: 'failed', result: 'failure', errorMessage: 'The device refused it' };

async function show(...data: unknown[]) {
  fetchMock.mockResolvedValue({
    ok: true, status: 200,
    json: async () => ({ data, pagination: { page: 1, limit: 50, total: data.length, totalIsLowerBound: false } }),
  } as unknown as Response);
  render(<DeviceEventLogViewer deviceId="dev-1" />);
  return screen.findAllByTestId('event-log-row');
}

beforeEach(() => vi.clearAllMocks());

describe('DeviceEventLogViewer: corrected and correcting audit entries', () => {
  it.each(['not_saved', 'unknown'])('marks a corrected entry (%s)', async (outcome) => {
    const [row] = await show(corrected(outcome));
    expect(within(row!).getByTestId('audit-correction-mark')).toHaveAttribute('data-outcome', outcome);
    expect(within(row!).queryByTestId('audit-corrects-note')).toBeNull();
  });

  it('opens the sentence of the mark without opening the row, and stands in no other button', async () => {
    const [row] = await show(corrected());
    const mark = within(row!).getByRole('button', {
      name: 'Request not saved', description: 'The request that recorded this did not save its database changes.',
    });
    expect(mark.parentElement!.closest('button, a')).toBeNull();
    // After each step, since two that reach the row would open and close it.
    const rowIsClosed = () => expect(within(row!).queryByTestId('event-log-detail-result')).toBeNull();
    fireEvent.click(mark);
    rowIsClosed();
    fireEvent.click(screen.getByTestId('audit-correction-popover'));
    rowIsClosed();
    mark.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByTestId('audit-correction-popover')).toBeNull();
    rowIsClosed();
    await userEvent.keyboard(' ');
    expect(screen.getByTestId('audit-correction-popover')).toBeInTheDocument();
    rowIsClosed();

    // The row's own button still opens and closes it, also by keyboard, and so does the space beside the mark.
    fireEvent.click(within(row!).getByText('Updated device'));
    expect(within(row!).getByTestId('event-log-detail-result')).toBeInTheDocument();
    within(row!).getByText('Updated device').closest('button')!.focus();
    await userEvent.keyboard('{Enter}');
    expect(within(row!).queryByTestId('event-log-detail-result')).toBeNull();
    fireEvent.click(mark.parentElement!);
    expect(within(row!).getByTestId('event-log-detail-result')).toBeInTheDocument();
  });

  it('draws the focus ring of the row around the whole row, inside the card, and leaves the mark its own', async () => {
    const [row] = await show(corrected());
    const button = within(row!).getByText('Updated device').closest('button')!;
    const mark = within(row!).getByTestId('audit-correction-mark');
    const head = button.parentElement!;
    // Only the row's own button is a direct child: `>button` does not match the mark.
    expect(head).toContainElement(mark);
    expect(mark.parentElement).not.toBe(head);
    expect(head).toHaveClass(
      'has-[>button:focus-visible]:outline-2', 'has-[>button:focus-visible]:-outline-offset-2', 'has-[>button:focus-visible]:outline-ring',
    );
    expect(button).toHaveClass('focus-visible:outline-hidden');
    expect(mark).toHaveClass('focus-visible:ring-2');
  });

  it('says what a correcting entry corrects in place of "Failed"', async () => {
    const [row] = await show(correcting());
    expect(within(row!).getByText('Correction of an earlier entry')).toBeInTheDocument();
    expect(within(row!).getByTestId('audit-corrects-note')).toHaveTextContent(/^Corrects the entry: Updated device$/);
    expect(within(row!).queryByTestId('event-log-result-badge-second')).toBeNull();
    expect(within(row!).getByTestId('event-log-result-dot')).toHaveClass('bg-warning-strong');
    expect(within(row!).queryByText('Failed')).toBeNull();
    expect(within(row!).queryByText(/^Corrects device\.update/)).toBeNull();
    expect(row!.innerHTML).not.toMatch(/(bg|text|border)-red-/);
  });

  it.each([
    ['not_saved', 'Request not saved'],
    ['unknown', 'Request outcome unknown'],
  ])('keeps the failure words and colours out of its open details as well (%s)', async (outcome, label) => {
    const [row] = await show(correcting(outcome));
    fireEvent.click(within(row!).getByRole('button'));
    expect(within(row!).getByTestId('event-log-detail-result')).toHaveTextContent(label);
    expect(within(row!).getByTestId('event-log-correction-sentence')).toHaveTextContent(SENTENCE);
    expect(within(row!).queryByText('Failed')).toBeNull();
    expect(within(row!).queryByText('Error')).toBeNull();
    expect(row!.innerHTML).not.toMatch(/(bg|text|border)-red-/);
  });

  it.each([
    ['with the fields', (e: object) => e],
    ['without the fields (an older server)', (e: object) => {
      const { correction: _a, corrects: _b, ...old } = e as Record<string, unknown>;
      return old;
    }],
  ])('shows a failed entry as failed and a success unmarked, %s', async (_name, shape) => {
    const [bad, good] = await show(shape(failed), shape({ ...base, id: 'ok' }));
    expect(within(bad!).getByTestId('event-log-result-badge-failed')).toHaveTextContent('Failed');
    expect(within(bad!).getByText('The device refused it')).toBeInTheDocument();
    fireEvent.click(within(bad!).getByRole('button'));
    expect(within(bad!).getByTestId('event-log-detail-result')).toHaveTextContent('Failed');
    expect(within(bad!).getByText('Error')).toBeInTheDocument();
    expect(within(good!).queryByTestId('event-log-result-badge-ok')).toBeNull();
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });
});
