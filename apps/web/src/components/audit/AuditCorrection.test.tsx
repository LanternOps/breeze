import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { formatAuditAction } from '@/lib/auditFormat';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import AuditLogViewer from './AuditLogViewer';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const FIRST = 'first-entry';
const CORRECTING = 'correcting-entry';
const SENTENCE = `Corrects device.update (${FIRST}): the request that recorded this did not save its database changes.`;
const base = {
  timestamp: '2026-12-27T10:00:00.000Z', resourceType: 'device', details: '{}', ipAddress: '', userAgent: '', sessionId: null,
  user: { name: 'Dana Admin', email: 'dana@example.com', role: 'user' }, changes: { before: {}, after: {} }, correction: null, corrects: null,
};
const first = (outcome = 'not_saved', part = 'request') => ({
  ...base, id: FIRST, action: 'device.update', resource: 'WS-01', result: 'success', correction: { id: CORRECTING, outcome, part },
});
const correcting = {
  ...base, id: CORRECTING, action: 'audit.entry.corrected', resource: 'WS-01', result: 'failure', errorMessage: SENTENCE,
  corrects: { id: FIRST, action: 'device.update', outcome: 'not_saved' },
};
const plain = { ...base, id: 'plain-entry', action: 'device.create', resource: 'WS-02', result: 'success' };

/** `single` answers GET /audit-logs/logs/:id. */
function serve(entries: unknown[], single: Response = response({}, 404)) {
  fetchMock.mockImplementation(async (url) => (String(url).startsWith('/audit-logs/logs/')
    ? single
    : response({ entries, pagination: { total: entries.length, totalPages: 1 } })));
}
const openDetails = async (row: number) => fireEvent.click((await screen.findAllByRole('button', { name: /view details/i }))[row]!);

beforeEach(() => {
  window.history.replaceState(null, '', '/audit');
  fetchMock.mockReset();
  vi.mocked(showToast).mockReset();
});

describe('the mark on a corrected entry', () => {
  it.each([
    ['not_saved', 'request', 'Request not saved', 'The request that recorded this did not save its database changes.'],
    ['not_saved', 'savepoint', 'Request not saved', 'The part of the request that recorded this did not save its database changes.'],
    ['unknown', 'request', 'Request outcome unknown', 'It is not known whether the request that recorded this saved its database changes.'],
  ])('%s, %s: a short label, and the full sentence for screen readers', async (outcome, part, label, sentence) => {
    serve([first(outcome, part)]);
    render(<AuditLogViewer />);
    const mark = await tableScreen.findByTestId('audit-correction-mark');
    expect(within(mark).getByText(label).getAttribute('aria-hidden')).toBe('true');
    expect(within(mark).getByText(sentence).className).toContain('sr-only');
    expect(mark).toBe(tableScreen.getByRole('button', { name: label, description: sentence }));
    expect(mark.hasAttribute('title')).toBe(false);
    // It stands beside the action, not instead of the result.
    expect(mark.closest('td')!.contains(tableScreen.getByTestId('audit-action-badge'))).toBe(true);
    expect(tableScreen.getByTestId('audit-result').dataset.result).toBe('success');
  });

  it('is not on any other entry, also when the server sends no such field', async () => {
    const { correction: _c, corrects: _d, ...old } = plain;
    serve([plain, old, correcting]);
    render(<AuditLogViewer />);
    await tableScreen.findAllByTestId('audit-action-badge');
    expect(screen.queryByTestId('audit-correction-mark')).toBeNull();
  });

  it('names the correcting entry in words', () => {
    expect(formatAuditAction('audit.entry.corrected')).toBe('Correction of an earlier entry');
  });
});

describe('the detail view links both entries', () => {
  it('goes from the corrected entry to its correction and back, inside the page that is loaded', async () => {
    serve([correcting, first()]);
    render(<AuditLogViewer />);
    await openDetails(1);
    const panel = await screen.findByTestId('audit-detail-correction');
    expect(panel.textContent).toContain('The request that recorded this did not save its database changes.');
    fireEvent.click(within(panel).getByRole('button', { name: 'Show the correcting entry' }));

    await waitFor(() => expect(screen.getByTestId('audit-detail-correction').textContent).toContain(SENTENCE));
    fireEvent.click(screen.getByRole('button', { name: 'Show the corrected entry' }));
    await screen.findByRole('button', { name: 'Show the correcting entry' });
    expect(fetchMock).toHaveBeenCalledTimes(1); // the list only
  });

  it('reads an entry that is not on the page, for the same organization', async () => {
    // The single entry has the full shape: an object resource and object details.
    serve([correcting], response({
      ...first(), resource: { type: 'device', id: 'd1', name: 'WS-99' }, resourceType: undefined, details: { a: 1 },
    }));
    render(<AuditLogViewer orgId="org-1" />);
    await openDetails(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Show the corrected entry' }));
    await screen.findByRole('button', { name: 'Show the correcting entry' });
    expect(screen.getByTestId('audit-detail-result').textContent).toContain('Succeeded');
    expect(fetchMock).toHaveBeenLastCalledWith(`/audit-logs/logs/${FIRST}`, { orgIdOverride: 'org-1' });
  });

  it('says so when the other entry cannot be read, and keeps this one open', async () => {
    serve([correcting]);
    render(<AuditLogViewer />);
    await openDetails(0);
    fireEvent.click(await screen.findByRole('button', { name: 'Show the corrected entry' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'The other entry could not be loaded.' }));
    expect(screen.getByTestId('audit-detail-correction').textContent).toContain(SENTENCE);
  });

  it('does not reopen the view when it was closed while the other entry was loading', async () => {
    let answer!: (value: Response) => void;
    serve([correcting]);
    render(<AuditLogViewer />);
    await openDetails(0);
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answer = resolve; }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show the corrected entry' }));
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    answer(response(first()));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId('audit-detail-correction')).toBeNull();
  });

  it('shows no such panel on an entry without a correction', async () => {
    serve([plain]);
    render(<AuditLogViewer />);
    await openDetails(0);
    await screen.findByTestId('audit-detail-result');
    expect(screen.queryByTestId('audit-detail-correction')).toBeNull();
  });
});
