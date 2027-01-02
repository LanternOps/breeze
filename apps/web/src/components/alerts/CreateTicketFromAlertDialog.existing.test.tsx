import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CreateTicketFromAlertDialog from './CreateTicketFromAlertDialog';
import { fetchWithAuth } from '../../stores/auth';

// "Add to an existing ticket" in the window that makes a ticket from an alert.

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(() => undefined, { getState: () => ({}), subscribe: () => () => {} })
}));
const denied = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: (r: string, a: string) => !denied.has(`${r}:${a}`) }) }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const TICKET = { id: 't-7', internalNumber: 'T-2026-0007', subject: 'Disk full', status: 'open' };
let alertAnswer: () => Response;
let linkAnswer: () => Response | Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const searches = () => fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/tickets?'));

const props = { alertId: 'al-1', alertTitle: 'CPU pegged', alertSeverity: 'critical', openTicketNumber: null, onClose: vi.fn(), onCreated: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  denied.clear();
  alertAnswer = () => json({ id: 'al-1', orgId: 'org-9' });
  linkAnswer = () => json({ data: { id: 'l-1' } }, 201);
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/ticket-categories') return json({ data: [] });
    if (url === '/alerts/al-1') return alertAnswer();
    if (url.startsWith('/tickets?')) return json({ data: [TICKET], pagination: { total: 1 } });
    if (url === '/tickets/t-7/alerts' && init?.method === 'POST') return linkAnswer();
    return json({ error: 'unexpected' }, 404);
  });
});

const choose = async () => {
  fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
  fireEvent.change(await screen.findByTestId('alert-ticket-existing-search'), { target: { value: 'disk' } });
  fireEvent.click(await screen.findByTestId('alert-ticket-existing-result-t-7'));
};

describe('add the alert to an existing ticket', () => {
  it('links it, searching only the tickets of its organization', async () => {
    render(<CreateTicketFromAlertDialog {...props} />);
    expect(screen.getByTestId('alert-ticket-target-new')).toBeChecked();
    await choose();
    expect(new URLSearchParams(searches()[0]!.split('?')[1]).get('orgId')).toBe('org-9');
    expect(screen.queryByTestId('alert-ticket-subject')).toBeNull();
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(props.onCreated).toHaveBeenCalledTimes(1));
    expect(posts().map(([url, init]) => [url, JSON.parse(String(init!.body))])).toEqual([['/tickets/t-7/alerts', { alertId: 'al-1' }]]);
    const said = showToast.mock.calls[0]![0];
    expect(said).toMatchObject({ type: 'success', message: 'Alert added to ticket T-2026-0007' });
    said.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/tickets/t-7');
  });

  it('the window is named after the choice, to the eye and to a screen reader', () => {
    render(<CreateTicketFromAlertDialog {...props} />);
    const named = (name: string) => within(screen.getByRole('dialog', { name })).getByRole('heading', { name });
    expect(named('Create ticket from alert')).toBeVisible();
    fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
    expect(named('Add alert to an existing ticket')).toBeVisible();
    fireEvent.click(screen.getByTestId('alert-ticket-target-new'));
    expect(named('Create ticket from alert')).toBeVisible();
  });

  it('nothing is sent before a ticket is chosen, and the button says why', async () => {
    render(<CreateTicketFromAlertDialog {...props} />);
    fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
    await screen.findByTestId('alert-ticket-existing-search');
    const button = screen.getByTestId('alert-ticket-submit');
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Ticket/);
  });

  it('going back to a new ticket leaves the focus on the choice, as the arrow keys need it', () => {
    render(<CreateTicketFromAlertDialog {...props} />);
    fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
    const back = screen.getByTestId('alert-ticket-target-new');
    back.focus();
    fireEvent.click(back);
    expect(screen.getByTestId('alert-ticket-subject')).toBeInTheDocument();
    expect(back).toHaveFocus();
  });

  it('two quick presses link it once', async () => {
    let answer!: (r: Response) => void;
    linkAnswer = () => new Promise<Response>((r) => { answer = r; });
    render(<CreateTicketFromAlertDialog {...props} />);
    await choose();
    act(() => { const b = screen.getByTestId('alert-ticket-submit'); b.click(); b.click(); });
    await waitFor(() => expect(posts()).toHaveLength(1));
    await act(async () => answer(json({ data: {} }, 201)));
    expect(posts()).toHaveLength(1);
  });

  it.each([
    ['already on it', () => json({ error: 'Alert is already linked to this ticket' }, 409), 'The alert is already on this ticket.'],
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch')), 'The alert could not be added to the ticket.'],
  ])('%s: said once, and the choice stays', async (_name, answer, message) => {
    linkAnswer = answer as typeof linkAnswer;
    render(<CreateTicketFromAlertDialog {...props} />);
    await choose();
    fireEvent.click(screen.getByTestId('alert-ticket-submit'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(props.onCreated).not.toHaveBeenCalled();
    expect(screen.getByTestId('alert-ticket-existing-picked')).toHaveTextContent('T-2026-0007');
  });

  it('what was typed for a new ticket is still there after a look at the other choice, and a choice is asked about before it is lost', async () => {
    render(<CreateTicketFromAlertDialog {...props} />);
    await choose();
    fireEvent.click(screen.getByTestId('alert-ticket-cancel'));
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getAllByRole('dialog').at(-1)!).getByRole('button', { name: /keep|cancel/i }));
    fireEvent.click(screen.getByTestId('alert-ticket-target-new'));
    fireEvent.change(screen.getByTestId('alert-ticket-subject'), { target: { value: 'Mine' } });
    fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
    fireEvent.click(screen.getByTestId('alert-ticket-target-new'));
    expect(screen.getByTestId('alert-ticket-subject')).toHaveValue('Mine');
  });

  it('whose alert it is cannot be read: no search across customers, but another try', async () => {
    alertAnswer = () => json({}, 500);
    render(<CreateTicketFromAlertDialog {...props} />);
    fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
    expect(await screen.findByTestId('alert-ticket-existing-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-ticket-existing-search')).toBeNull();
    alertAnswer = () => json({ id: 'al-1', orgId: 'org-9' });
    fireEvent.click(within(screen.getByTestId('alert-ticket-existing-failed')).getByRole('button'));
    expect(await screen.findByTestId('alert-ticket-existing-search')).toBeInTheDocument();
  });

  it('is not offered to a person who may not read tickets', () => {
    denied.add('tickets:read');
    render(<CreateTicketFromAlertDialog {...props} />);
    expect(screen.queryByTestId('alert-ticket-target-existing')).toBeNull();
    expect(screen.getByTestId('alert-ticket-subject')).toBeInTheDocument();
  });

  it('is not offered where the window carries a prepared description, which would be lost', () => {
    render(<CreateTicketFromAlertDialog {...props} initialDescription="Root cause: disk" />);
    expect(screen.queryByTestId('alert-ticket-target-existing')).toBeNull();
  });
});

it('Cancel and "Add to ticket" stay on one line, below what is missing', async () => {
  render(<CreateTicketFromAlertDialog {...props} />);
  fireEvent.click(screen.getByTestId('alert-ticket-target-existing'));
  const pair = screen.getByTestId('alert-ticket-cancel').parentElement!;
  expect(pair).not.toHaveClass('flex-wrap');
  expect([...pair.children]).toEqual([screen.getByTestId('alert-ticket-cancel'), screen.getByTestId('alert-ticket-submit')]);
});
