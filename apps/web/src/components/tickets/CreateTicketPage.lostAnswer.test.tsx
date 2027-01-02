// #14905: "Create ticket" whose answer was lost.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), fetchAndApplyPreferences: vi.fn(async () => {}), registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u-1', permissions: [] } }),
}));
vi.mock('../../hooks/useOrgScope', () => ({
  useOrgScope: () => ({ ready: true, status: 'resolved', scope: 'org', orgId: 'org-a', org: null, error: null }),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'p-1' }), loginPathWithNext: () => '/login',
}));
import CreateTicketPage from './CreateTicketPage';
import { fetchWithAuth } from '../../stores/auth';
import { secondLook } from '../../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const lost = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
const row = (over = {}) => ({ id: 'tk-9', internalNumber: 'T-9', subject: 'Printer', orgId: 'org-a', createdAt: new Date().toISOString(), ...over });
const list = (...rows: unknown[]) => async () => json({ data: rows });
let post: () => Promise<Response>;
let read: () => Promise<Response>;
const LIST = '/tickets?orgId=org-a&sort=newest&limit=100';
const posts = () => vi.mocked(fetchWithAuth).mock.calls.filter(([u, init]) => u === '/tickets' && init?.method === 'POST').length;
const reads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([u]) => u === LIST).length;
const button = () => screen.getByTestId('create-ticket-submit');
const subject = () => screen.getByTestId('create-ticket-subject-input');

beforeEach(() => {
  vi.clearAllMocks();
  post = lost;
  read = list();
  vi.mocked(fetchWithAuth).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/tickets' && init?.method === 'POST') return post();
    if (url === LIST) return read();
    if (url.startsWith('/orgs/organizations?')) return json({ data: [{ id: 'org-a', name: 'Org A' }] });
    if (url.startsWith('/ticket-forms/available')) return json({ data: [{ id: 'form-1', name: 'Onboarding', description: null, categoryId: null, fields: [], defaultPriority: null, titleTemplate: null }] });
    return json({ data: [] });
  });
});

async function press(text = 'Printer') {
  render(<CreateTicketPage />);
  await screen.findByRole('option', { name: 'Onboarding' });
  if (text) fireEvent.change(subject(), { target: { value: text } });
  else fireEvent.change(screen.getByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
  await waitFor(() => expect(button()).toBeEnabled());
  fireEvent.click(button());
}

describe('a new ticket without an answer', () => {
  it('is in the list: the page opens it and says that it was created', async () => {
    read = list(row({ subject: 'Other' }), row());
    await press(' Printer ');
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
    expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Ticket T-9 created' }]]);
    expect(posts()).toBe(1);
  });

  it.each([
    ['nothing', []],
    ['one with this subject from before', [row({ createdAt: new Date(Date.now() - 60_000).toISOString() })]],
    ['one of another organization', [row({ orgId: 'org-b' })]],
    ['one with another subject', [row({ subject: 'Printer 2' })]],
  ])('the list has %s: it was not created, the form stays and can be sent', async (_name, rows) => {
    read = list(...rows);
    await press();
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('No answer came back, and the ticket is not in the list. It was not created.');
    expect(showToast).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(subject()).toHaveValue('Printer');
    post = async () => json({ data: { id: 'tk-9', internalNumber: 'T-9' } });
    fireEvent.click(button());
    expect(screen.queryByTestId('create-ticket-outcome')).toBeNull();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
  });

  it('a refusal is said as before, and no list is read', async () => {
    post = async () => json({ error: 'Device not found' }, 404);
    await press();
    await waitFor(() => expect(showToast.mock.calls).toEqual([[{ type: 'error', message: 'Device not found' }]]));
    expect(reads()).toBe(0);
    expect(button()).toBeEnabled();
  });

  it('while the list cannot be read the button waits with the reason; Retry reads it again', async () => {
    read = lost;
    await press();
    const notice = await screen.findByTestId('create-ticket-not-known');
    expect(notice).toHaveTextContent('No answer came back, so it is not known whether the ticket was created.');
    expect(button()).toBeEnabled();
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAccessibleDescription(/not known whether the ticket was created/);
    fireEvent.click(button());
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(reads()).toBe(2);
    expect(posts()).toBe(1);
    read = list(row());
    fireEvent.click(screen.getByTestId('create-ticket-check-again'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
  });

  it('a slow answer: the button works and can keep the focus, and takes no second press', async () => {
    let answer!: (r: Response) => void;
    post = () => new Promise((resolve) => { answer = resolve; });
    await press();
    button().focus();
    expect(button()).toHaveTextContent('Creating');
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveFocus();
    fireEvent.click(button());
    expect(posts()).toBe(1);
    await act(async () => answer(json({ data: { id: 'tk-9', internalNumber: 'T-9' } })));
    expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9');
  });

  // The server makes the subject from the form, so the page does not know it.
  it('from a form without a subject: names the ticket that came since, and the person decides', async () => {
    read = list(row({ subject: 'Onboarding' }));
    await press('');
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('Ticket T-9 “Onboarding” was created in this organization meanwhile. Check whether it is yours before you create it again.');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(button()).not.toHaveAttribute('aria-disabled', 'true');
  });
});
