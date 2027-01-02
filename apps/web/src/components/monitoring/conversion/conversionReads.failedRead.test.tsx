import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Somebody with every permission; what the others see is in the permission tests.
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import ConversionLedger from './ConversionLedger';
import PendingPoliciesList from './PendingPoliciesList';

const request = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const entry = (id: string) => ({
  id, sourceTable: 'alert_templates', sourceId: 's1', sourceName: `Template ${id}`, policyId: null, convertedBy: null,
  convertedAt: '2026-09-19T00:00:00Z', revertedAt: null, revertable: true, outputs: [],
});
const FAULTS = [
  ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a 500', () => Promise.resolve(json({}, 500))],
  ['an answer without a list', () => Promise.resolve(json({}))],
] as const;

beforeEach(() => {
  request.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('PendingPoliciesList when the read fails', () => {
  it.each(FAULTS)('%s is said with Retry, and Retry shows the policies', async (_name, fail) => {
    request.mockImplementationOnce(fail);
    render(<PendingPoliciesList orgId="org-1" />);
    expect(await screen.findByTestId('pending-policies-error')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-policies-empty')).toBeNull();

    request.mockResolvedValueOnce(json({ data: { policies: 1, rows: 1, pendingPolicies: [{ id: 'p-1', name: 'Servers' }] } }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('pending-policy-p-1')).toBeInTheDocument();
    expect(screen.queryByTestId('pending-policies-error')).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    request.mockResolvedValue(json({ error: 'Forbidden' }, 403));
    render(<PendingPoliciesList orgId="org-1" />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('ConversionLedger when the read fails', () => {
  it.each(FAULTS)('%s is said in words with Retry, without "No conversion history."', async (_name, fail) => {
    request.mockImplementationOnce(fail);
    render(<ConversionLedger />);
    expect(await screen.findByText('The conversion history could not be loaded.')).toBeInTheDocument();
    expect(screen.queryByText('No conversion history.')).toBeNull();

    request.mockResolvedValueOnce(json({ items: [entry('c1')], nextCursor: null }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ledger-undo-c1')).toBeEnabled();
    expect(screen.queryByText('The conversion history could not be loaded.')).toBeNull();
  });

  it('a further page that fails keeps the rows under a notice, and Retry reads that page', async () => {
    request.mockResolvedValueOnce(json({ items: [entry('c1')], nextCursor: 'next' })).mockResolvedValueOnce(json({}, 500));
    render(<ConversionLedger />);
    fireEvent.click(await screen.findByTestId('ledger-more'));
    expect(await screen.findByText(/The conversion history could not be loaded\./)).toBeInTheDocument();
    expect(screen.getByTestId('ledger-undo-c1')).toBeInTheDocument();

    request.mockResolvedValueOnce(json({ items: [entry('c2')], nextCursor: null }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('ledger-undo-c2')).toBeInTheDocument();
    expect(screen.getByTestId('ledger-undo-c1')).toBeInTheDocument();
    expect(String(request.mock.calls[2]![0])).toContain('cursor=next');
  });

  it('a failed read of another organization leaves no "Load more" of the one before', async () => {
    request.mockResolvedValueOnce(json({ items: [entry('c1')], nextCursor: 'next' })).mockResolvedValueOnce(json({}, 500));
    const { rerender } = render(<ConversionLedger orgId="org-1" />);
    await screen.findByTestId('ledger-more');
    rerender(<ConversionLedger orgId="org-2" />);
    await screen.findByText('The conversion history could not be loaded.');
    expect(screen.queryByTestId('ledger-undo-c1')).toBeNull();
    expect(screen.queryByTestId('ledger-more')).toBeNull();
  });

  it('a refusal says that access is missing and offers no Retry', async () => {
    request.mockResolvedValue(json({ error: 'Forbidden' }, 403));
    render(<ConversionLedger />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull());
  });
});
