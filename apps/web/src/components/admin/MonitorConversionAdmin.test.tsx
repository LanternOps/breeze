import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { listRow, pressRowAction } from './adminPagesTestServer';
import MonitorConversionAdmin from './MonitorConversionAdmin';

const json = (data: unknown) => new Response(JSON.stringify({ data }));
const failure = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });
const request = vi.mocked(fetchWithAuth);
const backlog = [{ partnerId: 'p1', partnerName: 'Acme', pendingRows: 3, pendingPolicies: 1 }];
const partnerPreview = { partnerId: 'p1', previewHash: 'h1', rows: 5, policies: 2, convertible: 4,
  unconvertible: [{ sourceTable: 'alert_templates', sourceId: 's1', name: 'Nested rule', reason: 'unconvertible:nested_group', policyId: null, policyName: null }] };
const preview = (id: string) => pressRowAction('monitor-conversion', id, 'preview');
const names = () => screen.getAllByTestId(/^monitor-conversion-table-row-/).map((row) => within(row).getAllByRole('cell')[0]!.textContent);
beforeEach(() => {
  request.mockReset();
  vi.mocked(showToast).mockReset();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/admin/monitor-conversion');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

it('never shows an internal wave name (W05c/W05d) to the operator', async () => {
  request.mockResolvedValueOnce(json(backlog)).mockResolvedValueOnce(json(partnerPreview));
  render(<MonitorConversionAdmin />);
  await preview('p1');
  const confirm = await screen.findByTestId('admin-conversion-confirm');
  expect(confirm.textContent).not.toMatch(/W05/);
});

// #7212: a preview with nothing convertible must not offer a no-op conversion.
it('disables "Convert reviewed scope" when the preview has no convertible rows', async () => {
  request.mockResolvedValueOnce(json(backlog)).mockResolvedValueOnce(json({ ...partnerPreview, convertible: 0 }));
  render(<MonitorConversionAdmin />);
  await preview('p1');
  const convert = await screen.findByTestId('admin-conversion-run');
  expect(convert).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(convert);
  expect(request.mock.calls.some(([url]) => String(url).endsWith('/convert'))).toBe(false);
});

it('requires a full preview before confirming and submits its hash', async () => {
  request.mockResolvedValueOnce(json(backlog))
    .mockResolvedValueOnce(json(partnerPreview))
    .mockResolvedValueOnce(json({ policies: 2, converted: 4, unconvertible: 1 }))
    .mockResolvedValueOnce(json([]));
  render(<MonitorConversionAdmin />);
  await preview('p1');
  expect(await screen.findByTestId('admin-conversion-confirm')).toHaveTextContent('5 rows across 2 policies');
  expect(screen.getByText(/Nested rule/)).toHaveTextContent('Standalone · Nested rule · nested condition group');
  expect(request.mock.calls.some(([url]) => String(url).endsWith('/convert'))).toBe(false);
  fireEvent.click(screen.getByTestId('admin-conversion-run'));
  await waitFor(() => expect(request).toHaveBeenCalledWith('/admin/monitor-conversion/partners/p1/convert', {
    method: 'POST', body: JSON.stringify({ previewHash: 'h1' }),
  }));
});

// #6644 review finding 6: the admin page had only the happy path.
it('drops the stale preview on a 409 and shows readable text, not the machine token', async () => {
  request.mockResolvedValueOnce(json(backlog))
    .mockResolvedValueOnce(json(partnerPreview))
    .mockResolvedValueOnce(failure({ error: 'preview_stale', message: 'Preview inputs changed' }, 409));
  render(<MonitorConversionAdmin />);
  await preview('p1');
  fireEvent.click(await screen.findByTestId('admin-conversion-run'));
  await waitFor(() => expect(screen.queryByTestId('admin-conversion-confirm')).toBeNull());
  expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(/preview again/i) }));
  expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'preview_stale' }));
  expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
});

it('surfaces MFA_REQUIRED (403) on preview and never opens the confirmation', async () => {
  request.mockResolvedValueOnce(json(backlog))
    .mockResolvedValueOnce(failure({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403));
  render(<MonitorConversionAdmin />);
  await preview('p1');
  await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
    type: 'error', message: expect.stringMatching(/multi-factor/i) })));
  expect(screen.queryByTestId('admin-conversion-confirm')).toBeNull();
  expect(request.mock.calls.some(([url]) => String(url).endsWith('/convert'))).toBe(false);
});

const many = Array.from({ length: 60 }, (_, n) => ({
  partnerId: `p${n}`, partnerName: `Partner ${String(n).padStart(2, '0')}`, pendingRows: n, pendingPolicies: 60 - n,
}));

it('shows a page of the partners and says how many there are; search and sort cover all of them', async () => {
  request.mockResolvedValue(json(many));
  render(<MonitorConversionAdmin />);
  await listRow('monitor-conversion', 'p0');
  expect(names()).toHaveLength(50);
  expect(screen.getByTestId('monitor-conversion-pager-range')).toHaveTextContent('60');

  fireEvent.click(screen.getByTestId('monitor-conversion-table-sort-pendingPolicies'));
  await waitFor(() => expect(names()[0]).toBe('Partner 59'));
  fireEvent.change(screen.getByLabelText('Search partners by name'), { target: { value: ' partner 5' } });
  await waitFor(() => expect(names()).toHaveLength(10));
  // All of it in the browser: the endpoint sends every partner. The list keeps the
  // chosen order on the account a moment later; that is not another read of it.
  const reads = request.mock.calls.map(([url]) => String(url)).filter((url) => !url.startsWith('/users/me/preferences/'));
  expect(reads).toEqual(['/admin/monitor-conversion/partners']);
});

it('keeps the result in the row, and the search, when the list was read again after a conversion', async () => {
  window.history.replaceState(null, '', '/admin/monitor-conversion#q=partner%205');
  request.mockResolvedValueOnce(json(many)).mockResolvedValueOnce(json(partnerPreview))
    .mockResolvedValueOnce(json({ policies: 2, converted: 4, unconvertible: 1 }))
    .mockResolvedValueOnce(json(many.map((row) => (row.partnerId === 'p55' ? { ...row, pendingRows: 1 } : row))));
  render(<MonitorConversionAdmin />);
  await preview('p55');
  expect(await screen.findByRole('dialog', { name: 'Convert the legacy alerts of Partner 55?' })).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('admin-conversion-run'));
  const row = await listRow('monitor-conversion', 'p55');
  await waitFor(() => expect(within(row).getAllByRole('cell').slice(1, 4).map((cell) => cell.textContent)).toEqual(['1', '5', 'Converted 4 · 1 unconvertible']));
  expect(names()).toHaveLength(10);
});

it('a failed read after a conversion keeps the partners and the result, and says so', async () => {
  request.mockResolvedValueOnce(json(backlog)).mockResolvedValueOnce(json(partnerPreview))
    .mockResolvedValueOnce(json({ policies: 2, converted: 4, unconvertible: 1 }))
    .mockResolvedValueOnce(failure({ error: 'Down' }, 503));
  render(<MonitorConversionAdmin />);
  await preview('p1');
  fireEvent.click(await screen.findByTestId('admin-conversion-run'));
  expect(await screen.findByTestId('monitor-conversion-stale')).toBeInTheDocument();
  expect(await listRow('monitor-conversion', 'p1')).toHaveTextContent('Converted 4 · 1 unconvertible');
});

it('a failed first read is an error with Retry, not "no partners"', async () => {
  request.mockResolvedValueOnce(failure({ error: 'Down' }, 503)).mockResolvedValueOnce(json(backlog));
  render(<MonitorConversionAdmin />);
  expect(await screen.findByTestId('monitor-conversion-state-error')).toHaveTextContent('Down');
  expect(screen.queryByTestId('monitor-conversion-empty')).toBeNull();
  fireEvent.click(screen.getByTestId('monitor-conversion-state-retry'));
  expect(await listRow('monitor-conversion', 'p1')).toBeInTheDocument();
});

it('the bare address of the sidebar and the command palette opens every partner', async () => {
  request.mockResolvedValue(json(many));
  render(<MonitorConversionAdmin />);
  await listRow('monitor-conversion', 'p0');
  expect(screen.getByLabelText('Search partners by name')).toHaveValue('');
  expect(names()[0]).toBe('Partner 00');
});
