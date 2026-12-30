import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchMock }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import RunReport from './RunReport';
import { ORG_A, counters, importRun, json } from './testFixtures';

const issue = (id: string, kind = 'failed') => ({ id, kind, code: null, sourceTicketKey: id, sourceTicketNumber: id, count: 1 });
const report = () => render(<RunReport run={importRun()} nameOfOrg={() => 'Acme'} />);

beforeEach(() => vi.clearAllMocks());

describe('RunReport — the issues cannot be read', () => {
  it.each([
    ['a 500', () => json(500, { error: 'boom' })],
    ['no answer', () => { throw new TypeError('Failed to fetch'); }],
  ])('says so with Retry, not "No issues" (%s)', async (_name, fail) => {
    let down = true;
    fetchMock.mockImplementation(async () => (down ? fail() : json(200, { data: [issue('i-1')], next: null })));
    report();
    expect(await screen.findByTestId('ticket-import-issues-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-issues-empty')).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ticket-import-issue-i-1')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-issues-failed')).toBeNull();
  });

  it('does not keep the rows of another kind under the failure', async () => {
    fetchMock.mockImplementation(async (url: string) => (url.includes('kind=')
      ? json(500, { error: 'boom' })
      : json(200, { data: [issue('i-1')], next: null })));
    report();
    expect(await screen.findByTestId('ticket-import-issue-i-1')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('ticket-import-issues-kind'), { target: { value: 'row_unreadable' } });
    expect(await screen.findByTestId('ticket-import-issues-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-import-issue-i-1')).toBeNull();
  });

  it('drops a slow answer for the kind chosen before', async () => {
    let releaseAll!: (r: Response) => void;
    fetchMock.mockImplementation((url: string) => (url.includes('kind=')
      ? Promise.resolve(json(200, { data: [issue('i-row', 'row_unreadable')], next: null }))
      : new Promise<Response>((resolve) => { releaseAll = resolve; })));
    report();
    await waitFor(() => expect(releaseAll).toBeDefined());
    fireEvent.change(screen.getByTestId('ticket-import-issues-kind'), { target: { value: 'row_unreadable' } });
    expect(await screen.findByTestId('ticket-import-issue-i-row')).toBeInTheDocument();
    await act(async () => { releaseAll(json(200, { data: [issue('i-late')], next: null })); });
    expect(screen.queryByTestId('ticket-import-issue-i-late')).toBeNull();
    expect(screen.getByTestId('ticket-import-issue-i-row')).toBeInTheDocument();
  });
});

it('names the organization of new contacts as a link to its record', () => {
  fetchMock.mockImplementation(async () => json(200, { data: [], next: null }));
  const c = counters();
  render(<RunReport run={importRun({ counters: { ...c, predicted: { ...c.predicted, contactsToCreate: { [ORG_A]: 3 } } } })} nameOfOrg={() => 'Acme'} />);
  expect(screen.getByTestId(`ticket-import-report-contacts-org-${ORG_A}`)).toHaveTextContent('Acme: 3 contacts');
  expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', `/organizations/${ORG_A}`);
});
