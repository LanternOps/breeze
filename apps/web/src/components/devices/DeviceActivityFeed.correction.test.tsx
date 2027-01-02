import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceActivityFeed from './DeviceActivityFeed';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

const base = {
  timestamp: '2026-12-27T10:00:00.000Z',
  category: 'device',
  actor: { type: 'user', name: 'Dana Admin', email: null },
  resource: { type: 'device', id: 'dev-1', name: 'WS-01' },
  initiatedBy: 'manual',
  details: null,
  errorMessage: null,
};
const corrected = (outcome = 'not_saved', part = 'request') => ({
  ...base, id: 'first', action: 'device.maintenance.enable', result: 'success',
  message: `Maintenance mode enabled — WS-01 (${outcome === 'unknown' ? 'request outcome unknown' : 'request not saved'})`,
  correction: { id: 'second', outcome, part }, corrects: null,
});
const correcting = {
  ...base, id: 'second', action: 'audit.entry.corrected', result: 'failure', message: 'Correction of an earlier entry — WS-01',
  errorMessage: 'Corrects device.maintenance.enable (first): the request that recorded this did not save its database changes.',
  correction: null, corrects: { id: 'first', action: 'device.maintenance.enable', outcome: 'not_saved' },
};
const failed = { ...base, id: 'failed', action: 'device.maintenance.disable', result: 'failure', message: 'x (failed)', correction: null, corrects: null };
const succeeded = { ...failed, id: 'ok', result: 'success' };

function serve(events: unknown[], alerts: unknown[] = []) {
  fetchMock.mockImplementation(async (url) => answer({ data: String(url).includes('/events') ? events : alerts }));
}
const row = async (title: string) => (await screen.findByText(title)).closest('li')!;

beforeEach(() => vi.clearAllMocks());

describe('DeviceActivityFeed: corrected and correcting audit entries', () => {
  it.each([
    ['not_saved', 'request', 'The request that recorded this did not save its database changes.'],
    ['not_saved', 'savepoint', 'The part of the request that recorded this did not save its database changes.'],
    ['unknown', 'request', 'It is not known whether the request that recorded this saved its database changes.'],
  ])('marks a corrected entry (%s, %s) and keeps its title', async (outcome, part, sentence) => {
    serve([corrected(outcome, part)]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    const mark = within(await row('Turned on maintenance mode')).getByTestId('audit-correction-mark');
    expect(mark).toHaveAttribute('data-outcome', outcome);
    // The rail is narrower than the longest translations of the label, and clips what does not wrap.
    expect(mark).toHaveClass('max-w-full', 'whitespace-normal');
    expect(mark).not.toHaveClass('whitespace-nowrap');
    expect(within(mark).getByText(sentence)).toHaveClass('sr-only');
  });

  it('says what a correcting entry corrects, in the warning tone and not as a failure', async () => {
    serve([correcting]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    const li = await row('Correction of an earlier entry');
    expect(within(li).getByTestId('audit-corrects-note')).toHaveTextContent('Corrects the entry: Turned on maintenance mode');
    expect(within(li).queryByText(/Failed/)).toBeNull();
    expect(li.innerHTML).not.toContain('destructive');
    expect(within(li).getByTestId('activity-row-icon')).toHaveClass('text-warning-ink');
    expect(within(li).queryByTestId('audit-correction-mark')).toBeNull();
  });

  it('leaves a correcting entry out of the count of the collapsed rail', async () => {
    serve([correcting, corrected(), failed]);
    render(<DeviceActivityFeed deviceId="dev-1" collapsed />);
    expect(await screen.findByTestId('activity-rail-count')).toHaveTextContent(/^2$/);
    expect(screen.getByTestId('activity-rail-collapsed')).toHaveAccessibleName('Activity, 2 recent actions');
  });

  it('announces no recent actions when only a correcting entry is listed', async () => {
    serve([correcting]);
    render(<DeviceActivityFeed deviceId="dev-1" collapsed />);
    expect(await screen.findByTestId('activity-rail-count')).toHaveTextContent(/^0$/);
    expect(screen.getByTestId('activity-rail-collapsed')).toHaveAccessibleName('Activity, No recent actions on this device.');
  });

  it.each([
    ['with the fields', (e: object) => e],
    ['without the fields (an older server)', (e: object) => {
      const { correction: _a, corrects: _b, ...old } = e as Record<string, unknown>;
      return old;
    }],
  ])('shows a failed entry as failed and a success unmarked, %s', async (_name, shape) => {
    serve([shape(failed), shape({ ...succeeded, action: 'device.maintenance.enable' })]);
    render(<DeviceActivityFeed deviceId="dev-1" />);
    const bad = await row('Turned off maintenance mode');
    expect(within(bad).getByText('· Failed')).toBeInTheDocument();
    expect(within(bad).getByTestId('activity-row-icon')).toHaveClass('text-destructive');
    expect(within(await row('Turned on maintenance mode')).queryByText('· Failed')).toBeNull();
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });
});
