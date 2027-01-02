import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import CreateTicketFromAlertDialog, { SEVERITY_TO_PRIORITY } from './CreateTicketFromAlertDialog';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(() => undefined, { getState: () => ({}), subscribe: () => () => {} })
}));
let mayReadTickets = true;
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => mayReadTickets }) }));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ALERT_ID = '5d4c3b2a-1111-4222-8333-444455556666';
const CAT_ID = 'aaaaaaaa-1111-4222-8333-444455556666';

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

function mockApi() {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/ticket-categories' && !init?.method) {
      return makeJsonResponse({
        data: [
          { id: CAT_ID, name: 'Hardware', parentId: null, isActive: true, sortOrder: 0 },
          { id: 'inactive-1', name: 'Retired', parentId: null, isActive: false, sortOrder: 1 }
        ]
      });
    }
    if (url === `/alerts/${ALERT_ID}/create-ticket` && init?.method === 'POST') {
      return makeJsonResponse({ data: { id: 't-1', internalNumber: 'T-2026-0099' } }, true, 201);
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

const baseProps = {
  alertId: ALERT_ID,
  alertTitle: 'CPU pegged on SRV-01',
  alertSeverity: 'critical',
  openTicketNumber: null as string | null,
  onClose: vi.fn(),
  onCreated: vi.fn()
};

describe('CreateTicketFromAlertDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps severity to priority', () => {
    expect(SEVERITY_TO_PRIORITY.critical).toBe('urgent');
    expect(SEVERITY_TO_PRIORITY.medium).toBe('normal');
    expect(SEVERITY_TO_PRIORITY.info).toBe('low');
  });

  it('prefills subject from the alert title and priority from severity', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    expect((screen.getByTestId('alert-ticket-subject') as HTMLInputElement).value).toBe('CPU pegged on SRV-01');
    expect((screen.getByTestId('alert-ticket-priority') as HTMLSelectElement).value).toBe('urgent');
    // Inactive categories are not offered
    await waitFor(() => expect(screen.getByTestId('alert-ticket-category')).toBeInTheDocument());
    expect(screen.queryByText('Retired')).not.toBeInTheDocument();
  });

  it('POSTs subject/priority/categoryId and calls onCreated', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    await waitFor(() => expect(screen.getByText('Hardware')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('alert-ticket-category'), { target: { value: CAT_ID } });
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));

    await waitFor(() => expect(baseProps.onCreated).toHaveBeenCalled());
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    const body = JSON.parse(String(postCall![1]!.body));
    expect(body).toEqual({ subject: 'CPU pegged on SRV-01', priority: 'urgent', categoryId: CAT_ID });
  });

  it('prefills and POSTs an editable description', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} initialDescription="Initial RCA note" />);
    expect((screen.getByTestId('alert-ticket-description') as HTMLTextAreaElement).value).toBe('Initial RCA note');
    fireEvent.change(screen.getByTestId('alert-ticket-description'), { target: { value: 'Edited RCA note' } });
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));

    await waitFor(() => expect(baseProps.onCreated).toHaveBeenCalled());
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(postCall![1]!.body))).toEqual(expect.objectContaining({
      description: 'Edited RCA note'
    }));
  });

  it('the whole request: the alert is in the address; organization, device and source come from it on the server', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} initialDescription="CPU at 100 %" />);
    await screen.findByRole('option', { name: 'Hardware' });
    fireEvent.change(screen.getByTestId('alert-ticket-category'), { target: { value: CAT_ID } });
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(baseProps.onCreated).toHaveBeenCalled());
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => [url, JSON.parse(String(init!.body))]);
    expect(posts).toEqual([[`/alerts/${ALERT_ID}/create-ticket`, { subject: 'CPU pegged on SRV-01', description: 'CPU at 100 %', priority: 'urgent', categoryId: CAT_ID }]]);
  });

  it('is the shared dialog: named by its heading, Escape closes it', () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    const dialog = screen.getByRole('dialog', { name: 'Create ticket from alert' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(baseProps.onClose).toHaveBeenCalledTimes(1);
  });

  it('two quick presses create one ticket', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    const submit = screen.getByTestId('alert-ticket-submit');
    act(() => { submit.click(); submit.click(); });
    await waitFor(() => expect(baseProps.onCreated).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  });

  it('omits categoryId when none selected', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(baseProps.onCreated).toHaveBeenCalled());
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(postCall![1]!.body))).not.toHaveProperty('categoryId');
  });

  it('shows a duplicate warning when an open linked ticket exists (but still allows creating)', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} openTicketNumber="T-2026-0042" />);
    expect(screen.getByTestId('alert-ticket-duplicate-warning').textContent).toContain('T-2026-0042');
    expect(screen.getByTestId('alert-ticket-submit')).not.toBeDisabled();
  });

  it('disables submit when the subject is emptied', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    fireEvent.change(screen.getByTestId('alert-ticket-subject'), { target: { value: '   ' } });
    expect(screen.getByTestId('alert-ticket-submit')).toBeDisabled();
  });

  it('does not call onCreated when the POST fails (runAction toasts)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'POST') return makeJsonResponse({ error: 'nope' }, false, 500);
      return makeJsonResponse({ data: [] });
    });
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(baseProps.onCreated).not.toHaveBeenCalled();
  });

  it('shows a neutral notice when the duplicate check failed (no false "no duplicates")', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} duplicateCheckFailed />);
    expect(screen.getByTestId('alert-ticket-duplicate-check-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-ticket-duplicate-warning')).not.toBeInTheDocument();
    expect(screen.getByTestId('alert-ticket-submit')).not.toBeDisabled();
  });

  it('open-ticket warning takes precedence over the failed-check notice', async () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} openTicketNumber="T-2026-0042" duplicateCheckFailed />);
    expect(screen.getByTestId('alert-ticket-duplicate-warning')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-ticket-duplicate-check-failed')).not.toBeInTheDocument();
  });

  it('shows a retry hint when categories fail to load (creation stays unblocked)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/ticket-categories' && !init?.method) {
        return makeJsonResponse({ error: 'boom' }, false, 500);
      }
      return makeJsonResponse({ error: 'unexpected' }, false, 404);
    });
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    await waitFor(() => expect(screen.getByTestId('alert-ticket-categories-failed')).toBeInTheDocument());
    expect(screen.getByTestId('alert-ticket-submit')).not.toBeDisabled();
  });

  it('asks before it drops what somebody typed; an unchanged form closes at once', () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} initialDescription="RCA" />);
    fireEvent.change(screen.getByTestId('alert-ticket-description'), { target: { value: 'RCA, and what I found' } });
    for (const leave of [
      () => fireEvent.click(screen.getByTestId('alert-ticket-cancel')),
      () => fireEvent.keyDown(screen.getByRole('dialog', { name: 'Create ticket from alert' }), { key: 'Escape' }),
    ]) {
      leave();
      expect(baseProps.onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId('settings-discard-dialog')).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole('dialog', { name: /discard/i })).getByRole('button', { name: 'Cancel' }));
      expect(screen.getByTestId('alert-ticket-description')).toHaveValue('RCA, and what I found');
    }
    fireEvent.click(screen.getByTestId('alert-ticket-cancel'));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(baseProps.onClose).toHaveBeenCalledTimes(1);
  });

  it('says what is missing while Create is off', () => {
    mockApi();
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    fireEvent.change(screen.getByTestId('alert-ticket-subject'), { target: { value: ' ' } });
    expect(screen.getByTestId('alert-ticket-submit')).toHaveAccessibleDescription(/Subject/);
  });

  it('names a category as the Create ticket page does, and has no Retry after a refusal', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ data: [
      { id: 'c', name: 'Printers', parentId: 'p', isActive: true },
      { id: 'p', name: 'Hardware', parentId: null, isActive: true },
    ] }));
    const { unmount } = render(<CreateTicketFromAlertDialog {...baseProps} />);
    expect(await screen.findByRole('option', { name: 'Hardware / Printers' })).toBeInTheDocument();
    unmount();
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'no' }, false, 403));
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    const failed = await screen.findByTestId('alert-ticket-categories-failed');
    expect(within(failed).queryByRole('button')).toBeNull();
  });
});

describe('the way to the ticket', () => {
  beforeEach(() => { vi.clearAllMocks(); mayReadTickets = true; });
  const create = async (answer: unknown) => {
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'POST' ? makeJsonResponse(answer, true, 201) : makeJsonResponse({ data: [] })));
    render(<CreateTicketFromAlertDialog {...baseProps} />);
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(baseProps.onCreated).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledTimes(1);
    return showToast.mock.calls[0]![0] as { type: string; message: string; action?: { label: string; onClick: () => void } };
  };

  it('the message after Create ticket opens it', async () => {
    const toast = await create({ data: { id: 't-1', internalNumber: 'T-2026-0099' } });
    expect(toast).toMatchObject({ type: 'success', message: 'Ticket T-2026-0099 created', action: { label: 'Open ticket' } });
    toast.action!.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/tickets/t-1');
  });

  it.each([
    ['the answer names no ticket', { data: { internalNumber: 'T-2026-0099' } }, true],
    ['the person may not read tickets', { data: { id: 't-1', internalNumber: 'T-2026-0099' } }, false],
  ])('without a link when %s', async (_name, answer, may) => {
    mayReadTickets = may;
    expect(await create(answer)).toEqual({ type: 'success', message: 'Ticket T-2026-0099 created' });
  });

  const linked = [
    { id: 't-old', internalNumber: 'T-2026-0001', status: 'closed' },
    { id: 't-42', internalNumber: 'T-2026-0042', status: 'open' },
  ];
  const open = (answer: () => Promise<Response>, props: object) => {
    fetchMock.mockImplementation(async (url) => (String(url) === `/alerts/${ALERT_ID}/tickets` ? answer() : makeJsonResponse({ data: [] })));
    return render(<CreateTicketFromAlertDialog {...baseProps} {...props} />);
  };
  const reads = () => fetchMock.mock.calls.filter(([url]) => String(url) === `/alerts/${ALERT_ID}/tickets`);

  it.each([
    ['by its number', { openTicketNumber: 'T-2026-0042' }],
    ['as the open one when it has no number yet', { openTicketNumber: null, hasOpenTicket: true }],
  ])('an alert that has a ticket links to it, %s', async (_name, props) => {
    open(async () => makeJsonResponse({ data: linked }), props);
    const link = await within(screen.getByTestId('alert-ticket-duplicate-warning')).findByRole('link', { name: 'Open ticket' });
    expect(link).toHaveAttribute('href', '/tickets/t-42');
  });

  it('shows the warning alone when the ticket could not be read, and asks nobody when there is none', async () => {
    const { unmount } = open(async () => makeJsonResponse({ error: 'x' }, false, 500), { openTicketNumber: 'T-2026-0042' });
    await waitFor(() => expect(reads()).toHaveLength(1));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('alert-ticket-duplicate-warning')).toHaveTextContent('T-2026-0042');
    expect(screen.queryByRole('link')).toBeNull();
    unmount();
    fetchMock.mockClear();
    open(async () => makeJsonResponse({ data: [] }), {});
    await act(async () => { await Promise.resolve(); });
    expect(reads()).toHaveLength(0);
  });
});
