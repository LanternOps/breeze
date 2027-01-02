import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';
import { tableScreen } from '../shared/history/tableScreen.testUtils';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: null }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);

/** As an older server sends it: without `correction` and `corrects`. */
const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  timestamp: '2026-12-27T10:00:00.000Z',
  user: { name: `Person ${id}`, email: `${id}@example.com`, role: 'user' },
  action: 'device.update',
  resource: `Item ${id}`,
  resourceType: 'device',
  details: '{}',
  ipAddress: '',
  userAgent: '',
  sessionId: '',
  changes: { before: {}, after: {} },
  ...extra,
});

const correcting = (outcome: 'not_saved' | 'unknown' = 'not_saved') => entry('correcting', {
  action: 'audit.entry.corrected',
  result: 'failure',
  errorMessage: 'Corrects device.update (first): the request that recorded this did not save its database changes.',
  correction: null,
  corrects: { id: 'first', action: 'device.update', outcome },
});

async function renderRow(row: ReturnType<typeof entry>) {
  fetchMock.mockImplementation(async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).startsWith('/audit-logs')
      ? { data: [row], pagination: { total: 1, totalPages: 1 } }
      : { data: [] }),
  }) as unknown as Response);
  render(<AuditLogViewer />);
  const tr = (await tableScreen.findByText(`Person ${row.id}`)).closest('tr')!;
  const column = tableScreen.getAllByRole('columnheader').findIndex((header) => header.textContent === 'Result');
  return { tr, resultCell: within(tr).getAllByRole('cell')[column]! };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/audit');
  fetchMock.mockReset();
});

describe('the result column of the audit log table', () => {
  it.each(['not_saved', 'unknown'] as const)('says what a correcting entry corrects, and not that it failed (%s)', async (outcome) => {
    const { tr, resultCell } = await renderRow(correcting(outcome));
    const note = within(resultCell).getByTestId('audit-corrects-note');
    expect(note).toHaveTextContent(/^Corrects the entry: Updated device$/);
    expect(within(tr).queryByTestId('audit-result')).toBeNull();
    expect(tr).not.toHaveTextContent('Failed');
    // A width of its own: a table cell without one grows to hold the note on one line.
    expect(note.className).toMatch(/\bmax-w-\d/);
  });

  it('keeps the result of a corrected first entry', async () => {
    const { resultCell } = await renderRow(entry('first', {
      result: 'success',
      correction: { id: 'correcting', outcome: 'not_saved', part: 'request' },
      corrects: null,
    }));
    expect(within(resultCell).getByTestId('audit-result')).toHaveTextContent('Succeeded');
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });

  it('shows an ordinary failed entry as failed', async () => {
    const { resultCell } = await renderRow(entry('plain', { result: 'failure', correction: null, corrects: null }));
    expect(within(resultCell).getByTestId('audit-result')).toHaveTextContent('Failed');
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });

  it('shows the result of an entry from a server that sends neither field', async () => {
    const { resultCell } = await renderRow(entry('old', { result: 'failure' }));
    expect(within(resultCell).getByTestId('audit-result')).toHaveTextContent('Failed');
    expect(screen.queryByTestId('audit-corrects-note')).toBeNull();
  });
});
