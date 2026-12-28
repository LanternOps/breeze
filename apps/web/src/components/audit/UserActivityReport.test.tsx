import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import UserActivityReport from './UserActivityReport';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

let minute = 0;
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  id, timestamp: new Date(Date.UTC(2026, 11, 27, 10, minute++)).toISOString(), action: 'device.update', resource: 'WS-01',
  ipAddress: '', result: 'success', user: { id: 'u1', name: 'Dana Admin' }, correction: null, corrects: null, ...over,
});
const corrected = (id: string, outcome = 'not_saved', over = {}) => entry(id, { correction: { id: `${id}-c`, outcome, part: 'request' }, ...over });
const correcting = (id: string, over = {}) => entry(`${id}-c`, {
  action: 'audit.entry.corrected', result: 'failure', corrects: { id, action: 'device.update', outcome: 'not_saved' }, ...over,
});

async function show(...entries: unknown[]) {
  fetchMock.mockImplementation(async (url) => answer(String(url).startsWith('/users')
    ? { users: [{ id: 'u1', name: 'Dana Admin' }, { id: 'u2', name: 'Lee Tech' }] }
    : { entries }));
  render(<UserActivityReport timezone="UTC" />);
  await screen.findByTestId('user-activity-total');
}
const text = (id: string) => screen.getByTestId(id).textContent;

beforeEach(() => { minute = 0; fetchMock.mockReset(); });

describe('UserActivityReport: corrected and correcting audit entries', () => {
  it('counts plainly when no entry was corrected', async () => {
    await show(entry('a'), entry('b', { result: 'failure' }), entry('c', { action: 'device.create' }));
    expect(text('user-activity-total')).toBe('3');
    expect(text('user-activity-top-count')).toBe('2 occurrences');
    expect(text('user-activity-distinct')).toBe('2');
    expect(text('user-activity-type-device.update')).toBe('2');
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
  });

  it('says how many of the counted entries were corrected and leaves the correcting ones out', async () => {
    await show(corrected('a'), correcting('a'), corrected('b', 'unknown'), correcting('b'), entry('c'), entry('d', { action: 'device.create' }));
    expect(text('user-activity-total')).toBe('4, 2 corrected');
    expect(text('user-activity-top-count')).toBe('3 occurrences, 2 corrected');
    expect(text('user-activity-distinct')).toBe('2');
    expect(text('user-activity-type-device.update')).toBe('3, 2 corrected');
    // No entry of this kind was corrected.
    expect(text('user-activity-type-device.create')).toBe('1');
    expect(screen.queryByText('Correction of an earlier entry')).toBeNull();
  });

  it('never makes corrections the most frequent action', async () => {
    await show(correcting('x'), correcting('y'), correcting('z'), entry('a'));
    expect(text('user-activity-total')).toBe('1');
    expect(text('user-activity-top-count')).toBe('1 occurrence');
    expect(screen.getAllByTestId('user-activity-timeline-entry')).toHaveLength(1);
  });

  it('counts per person in the same way', async () => {
    const lee = { user: { id: 'u2', name: 'Lee Tech' } };
    await show(corrected('a'), correcting('a'), entry('b', lee), correcting('q', lee));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'u2' } });
    expect(text('user-activity-total')).toBe('1');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'u1' } });
    expect(text('user-activity-total')).toBe('1, 1 corrected');
  });

  it.each(['not_saved', 'unknown'])('marks a corrected entry in both lists (%s) and lists no correcting one', async (outcome) => {
    await show(corrected('a', outcome), correcting('a'), entry('b', { resource: 'WS-02' }));
    for (const id of ['user-activity-timeline-entry', 'user-activity-recent-row']) {
      const [newest, older, ...more] = screen.getAllByTestId(id);
      expect(more).toHaveLength(0);
      expect(newest).toHaveTextContent('WS-02');
      expect(within(newest!).queryByTestId('audit-correction-mark')).toBeNull();
      expect(within(older!).getByTestId('audit-correction-mark')).toHaveAttribute('data-outcome', outcome);
    }
  });

  it('reads entries of an older server, which sends neither field', async () => {
    const { correction: _a, corrects: _b, ...old } = entry('a');
    await show(old);
    expect(text('user-activity-total')).toBe('1');
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
  });
});
