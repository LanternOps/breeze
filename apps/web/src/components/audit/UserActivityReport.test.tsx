import { Profiler } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import UserActivityReport from './UserActivityReport';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (payload: unknown) => ({ ok: true, status: 200, json: async () => payload }) as unknown as Response;

const refused = (status: number) => ({ ok: false, status, json: async () => ({}) }) as unknown as Response;
const LIST = '/audit-logs?limit=100';
const DANA = '11111111-1111-4111-8111-111111111111';
const LEE = '22222222-2222-4222-8222-222222222222';
const PEOPLE = { users: [{ id: DANA, name: 'Dana Admin' }, { id: LEE, name: 'Lee Tech' }] };
/** Who an entry of `GET /audit-logs` names: never by id. */
const lee = { user: { name: 'Lee Tech', email: 'lee@example.com', role: 'user' } };

let minute = 0;
const entry = (id: string, over: Record<string, unknown> = {}) => ({
  id, timestamp: new Date(Date.UTC(2026, 11, 27, 10, minute++)).toISOString(), action: 'device.update', resource: 'WS-01',
  ipAddress: '', result: 'success', user: { name: 'Dana Admin', email: 'dana@example.com', role: 'user' }, correction: null, corrects: null, ...over,
});
const corrected = (id: string, outcome = 'not_saved', over = {}) => entry(id, { correction: { id: `${id}-c`, outcome, part: 'request' }, ...over });
const correcting = (id: string, over = {}) => entry(`${id}-c`, {
  action: 'audit.entry.corrected', result: 'failure', corrects: { id, action: 'device.update', outcome: 'not_saved' }, ...over,
});

async function show(...entries: unknown[]) {
  fetchMock.mockImplementation(async (url) => answer(String(url).startsWith('/users')
    ? PEOPLE
    : { entries }));
  render(<UserActivityReport timezone="UTC" />);
  await screen.findByTestId('user-activity-total');
}
/** Answers each audit log request by its URL, and shows the report with all people chosen. */
async function showByUrl(answers: Record<string, () => Response | Promise<Response>>, onCommit: () => void = () => {}) {
  fetchMock.mockImplementation(async (url) => {
    if (String(url).startsWith('/users')) return answer(PEOPLE);
    const found = answers[String(url)];
    if (!found) throw new Error(`unexpected request ${String(url)}`);
    return found();
  });
  render(<Profiler id="report" onRender={onCommit}><UserActivityReport timezone="UTC" /></Profiler>);
  await screen.findByTestId('user-activity-total');
}
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox'), { target: { value } });
const requests = (start: string) => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(start));
const text = (id: string) => screen.getByTestId(id).textContent;

beforeEach(() => { minute = 0; fetchMock.mockReset(); vi.mocked(navigateTo).mockReset(); });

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
    await showByUrl({
      [LIST]: () => answer({ entries: [corrected('a'), correcting('a'), entry('b', lee), correcting('q', lee)] }),
      [`${LIST}&userId=${LEE}`]: () => answer({ entries: [entry('b', lee), correcting('q', lee)] }),
      [`${LIST}&userId=${DANA}`]: () => answer({ entries: [corrected('a'), correcting('a')] }),
    });
    choose(LEE);
    await waitFor(() => expect(text('user-activity-total')).toBe('1'));
    choose(DANA);
    await waitFor(() => expect(text('user-activity-total')).toBe('1, 1 corrected'));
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

describe('UserActivityReport: the chosen person', () => {
  const all = () => answer({ entries: [entry('a'), entry('b'), entry('c'), entry('d', lee)] });
  const leeOnly = () => answer({
    entries: [entry('l1', { ...lee, action: 'device.create', resource: 'LEE-01' }), entry('l2', { ...lee, action: 'device.create', resource: 'LEE-02' })],
  });
  const danaOnly = () => answer({ entries: [entry('d1', { resource: 'DANA-01' })] });

  it('asks the server for that person and shows only that answer', async () => {
    await showByUrl({ [LIST]: all, [`${LIST}&userId=${LEE}`]: leeOnly });
    expect(text('user-activity-total')).toBe('4');
    choose(LEE);
    await waitFor(() => expect(text('user-activity-total')).toBe('2'));
    expect(requests('/audit-logs')).toEqual([LIST, `${LIST}&userId=${LEE}`]);
    expect(text('user-activity-top-count')).toBe('2 occurrences');
    expect(text('user-activity-distinct')).toBe('1');
    expect(text('user-activity-type-device.create')).toBe('2');
    expect(screen.queryByTestId('user-activity-type-device.update')).toBeNull();
    for (const id of ['user-activity-timeline-entry', 'user-activity-recent-row']) {
      const rows = screen.getAllByTestId(id);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent('LEE-02');
      expect(rows[1]).toHaveTextContent('LEE-01');
    }
  });

  it('asks for the list without a person when all are chosen again, and for the people only once', async () => {
    await showByUrl({ [LIST]: all, [`${LIST}&userId=${LEE}`]: leeOnly });
    choose(LEE);
    await waitFor(() => expect(text('user-activity-total')).toBe('2'));
    choose('all');
    await waitFor(() => expect(text('user-activity-total')).toBe('4'));
    expect(requests('/audit-logs')).toEqual([LIST, `${LIST}&userId=${LEE}`, LIST]);
    expect(requests('/users')).toHaveLength(1);
  });

  it('keeps the select while it loads, and drops a late answer for an earlier choice', async () => {
    let answerLee!: (res: Response) => void;
    let answerDana!: (res: Response) => void;
    await showByUrl({
      [LIST]: all,
      [`${LIST}&userId=${LEE}`]: () => new Promise<Response>((resolve) => { answerLee = resolve; }),
      [`${LIST}&userId=${DANA}`]: () => new Promise<Response>((resolve) => { answerDana = resolve; }),
    });
    choose(LEE);
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByTestId('user-activity-total')).toBeNull();
    expect(screen.queryAllByTestId('user-activity-timeline-entry')).toHaveLength(0);
    expect(screen.getByRole('combobox')).toBeEnabled();
    choose(DANA);
    expect(screen.getByRole('combobox')).toHaveValue(DANA);

    // The earlier choice answers first: still loading, not Lee's numbers under Dana's name.
    await act(async () => answerLee(leeOnly()));
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByTestId('user-activity-total')).toBeNull();
    await act(async () => answerDana(danaOnly()));
    expect(text('user-activity-total')).toBe('1');
    expect(screen.getAllByText('DANA-01', { exact: false })).not.toHaveLength(0);
  });

  it('never draws the numbers of one choice under the name of another', async () => {
    const drawn: string[] = [];
    await showByUrl({ [LIST]: all, [`${LIST}&userId=${LEE}`]: leeOnly }, () => {
      const select = screen.queryByRole<HTMLSelectElement>('combobox');
      const total = screen.queryByTestId('user-activity-total');
      if (select && total) drawn.push(`${select.value}: ${total.textContent}`);
    });
    choose(LEE);
    await waitFor(() => expect(text('user-activity-total')).toBe('2'));
    expect([...new Set(drawn)]).toEqual(['all: 4', `${LEE}: 2`]);
  });

  it.each([
    ['answer', () => leeOnly()],
    ['failure', () => refused(500)],
    ['network error', () => Promise.reject(new Error('Failed to fetch'))],
  ])('keeps the present person when the %s for an earlier choice comes last', async (_what, late) => {
    let settleLee!: (res: Response | Promise<Response>) => void;
    await showByUrl({
      [LIST]: all,
      [`${LIST}&userId=${LEE}`]: () => new Promise<Response>((resolve) => { settleLee = resolve; }),
      [`${LIST}&userId=${DANA}`]: danaOnly,
    });
    choose(LEE);
    choose(DANA);
    await waitFor(() => expect(text('user-activity-total')).toBe('1'));
    await act(async () => settleLee(late()));
    expect(text('user-activity-total')).toBe('1');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('LEE-01', { exact: false })).toBeNull();
  });

  it('says that a person could not be read, never zero, and reads that person again on retry', async () => {
    let fails = true;
    await showByUrl({ [LIST]: all, [`${LIST}&userId=${LEE}`]: () => (fails ? refused(500) : leeOnly()) });
    choose(LEE);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch activity');
    expect(screen.queryByTestId('user-activity-total')).toBeNull();
    expect(screen.queryByText('No activity found.')).toBeNull();
    expect(screen.queryByText('No recent actions found.')).toBeNull();
    expect(screen.getByRole('combobox')).toHaveValue(LEE);

    fails = false;
    const retry = screen.getByRole('button', { name: 'Try again' });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(text('user-activity-total')).toBe('2'));
    expect(screen.queryByRole('alert')).toBeNull();
    // The button is gone; focus stays in the report.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(requests('/audit-logs')).toEqual([LIST, `${LIST}&userId=${LEE}`, `${LIST}&userId=${LEE}`]);
    expect(requests('/users')).toHaveLength(1);
  });

  it('leaves a failed person by choosing another', async () => {
    await showByUrl({ [LIST]: all, [`${LIST}&userId=${LEE}`]: () => refused(500), [`${LIST}&userId=${DANA}`]: danaOnly });
    choose(LEE);
    await screen.findByRole('alert');
    choose(DANA);
    await waitFor(() => expect(text('user-activity-total')).toBe('1'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows no numbers when the session has ended', async () => {
    await showByUrl({ [LIST]: all, [`${LIST}&userId=${LEE}`]: () => refused(401) });
    choose(LEE);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByTestId('user-activity-total')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('reads the people again on retry when only they failed', async () => {
    let fails = true;
    fetchMock.mockImplementation(async (url) => {
      if (!String(url).startsWith('/users')) return all();
      return fails ? refused(500) : answer(PEOPLE);
    });
    render(<UserActivityReport timezone="UTC" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to fetch users');
    fails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTestId('user-activity-total')).toHaveTextContent('4');
    expect(requests('/users')).toHaveLength(2);
    expect(requests('/audit-logs')).toEqual([LIST]);
  });
});
