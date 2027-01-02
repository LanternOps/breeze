import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AuditLogViewer from './AuditLogViewer';
import { fetchWithAuth } from '../../stores/auth';
import { downloadBlob } from '@/lib/downloadBlob';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('@/lib/downloadBlob', () => ({ downloadBlob: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const request = vi.mocked(fetchWithAuth);
const LIST = JSON.stringify({ data: [], pagination: { total: 0, totalPages: 1 } });
/** Answers the export, which waits until then. */
let answer: (response: Response | Error) => void;
const exportReads = () => request.mock.calls.filter(([url]) => String(url).includes('/audit-logs/export')).length;
const button = () => screen.getByRole('button', { name: 'Export Logs' });
const region = () => screen.getByTestId('audit-export-status');
const csv = (...lines: string[]) => new Response(['timestamp,action,details', ...lines].join('\n'));

describe('what Export Logs did is read out', () => {
  beforeEach(async () => {
    window.history.replaceState(null, '', '/audit');
    request.mockReset().mockImplementation((url) => (String(url).includes('/audit-logs/export')
      ? new Promise((resolve, reject) => { answer = (r) => (r instanceof Error ? reject(r) : resolve(r)); })
      : Promise.resolve(new Response(LIST))));
    render(<AuditLogViewer />);
    await screen.findByTestId('audit-empty');
  });
  afterEach(() => vi.clearAllMocks());

  it('in a region that is there before its text: that it is made, then how many lines it holds', async () => {
    const status = region();
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toBeEmptyDOMElement();

    fireEvent.click(button());
    expect(status).toHaveTextContent('Preparing the export…');
    // A line break inside a quoted value starts no line.
    await act(async () => answer(csv('2026-10-01,login,"{""a"":1}"', '2026-10-02,logout,"two\nlines"')));
    await waitFor(() => expect(status).toHaveTextContent('Exported 2 lines.'));
    expect(region()).toBe(status);
    expect(downloadBlob).toHaveBeenCalledTimes(1);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('does not count the note at the end of a file that was cut', async () => {
    fireEvent.click(button());
    await act(async () => answer(csv('2026-10-01,login,', 'INCOMPLETE: this file holds the newest 1 of 9 matching lines. Export a shorter date range to get the rest.,,')));
    await waitFor(() => expect(region()).toHaveTextContent('Exported 1 line.'));
  });

  it.each([
    ['a refusal', () => new Response(JSON.stringify({ error: 'Export exploded' }), { status: 500 }), 'Export exploded'],
    ['no answer', () => new Error('offline'), 'Failed to export audit logs'],
  ])('%s is said once, by the toast', async (_what, failure, message) => {
    fireEvent.click(button());
    await act(async () => answer(failure()));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message }));
    expect(region()).toBeEmptyDOMElement();
    expect(button()).not.toHaveAttribute('aria-disabled');
  });

  it('a second press while it is made asks for no second file, and the button keeps the focus', async () => {
    button().focus();
    fireEvent.click(button());
    fireEvent.click(button());
    expect(exportReads()).toBe(1);
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveFocus();
    await act(async () => answer(csv('2026-10-01,login,')));
    await waitFor(() => expect(button()).not.toHaveAttribute('aria-disabled'));
    fireEvent.click(button());
    expect(exportReads()).toBe(2);
    expect(region()).toHaveTextContent('Preparing the export…');
  });
});
