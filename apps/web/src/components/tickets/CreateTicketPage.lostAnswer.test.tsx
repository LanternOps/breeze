// #14905: "Create ticket" whose answer was lost.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(), fetchAndApplyPreferences: vi.fn(async () => {}), registerOrgIdProvider: vi.fn(),
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { id: 'u-1', name: 'Me', permissions: [] } }),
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
import { forgetMadeTickets } from './sentTicketMatch';
import { fetchWithAuth } from '../../stores/auth';
import { secondLook } from '../../lib/outcomeCheck';

// The second look comes at once here; its wait has its own test (lib/outcomeCheck.test.ts).
secondLook.afterMs = 0;

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const lost = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
const row = (over = {}) => ({ id: 'tk-9', internalNumber: 'T-9', subject: 'Printer', orgId: 'org-a', source: 'manual', createdAt: new Date().toISOString(), ...over });
const list = (...rows: unknown[]) => async () => json({ data: rows });
let post: () => Promise<Response>;
/** What a found ticket has as its description. */
let stored: string | null;
/** What else the found ticket has: made by this person, who chose nothing. */
let details: Record<string, unknown>;
let fields: unknown[];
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
  stored = null;
  forgetMadeTickets();
  details = { deviceId: null, submittedBy: null, requesterContactId: null, submitterName: 'Me', submitterEmail: null };
  fields = [];
  vi.mocked(fetchWithAuth).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/tickets' && init?.method === 'POST') return post();
    if (url === LIST) return read();
    if (url === '/tickets/tk-9') return json({ data: { ...row(), ...details, description: stored } });
    if (url.startsWith('/orgs/organizations?')) return json({ data: [{ id: 'org-a', name: 'Org A' }] });
    if (url.startsWith('/tickets/requesters')) return json({ data: [{ id: 'login-1', name: 'Ann', email: 'ann@example.com' }] });
    if (url.startsWith('/ticket-forms/available')) return json({ data: [{ id: 'form-1', name: 'Onboarding', description: null, categoryId: null, fields, defaultPriority: null, titleTemplate: null }] });
    return json({ data: [] });
  });
});

async function press(text = 'Printer', description = '') {
  render(<CreateTicketPage />);
  await screen.findByRole('option', { name: 'Onboarding' });
  if (text) fireEvent.change(subject(), { target: { value: text } });
  else fireEvent.change(screen.getByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
  if (description) fireEvent.change(screen.getByTestId('create-ticket-description-input'), { target: { value: description } });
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
    ['one that came by email', [row({ source: 'email' })]],
    ['one with another subject', [row({ subject: 'Printer 2' })]],
  ])('the list has %s: it was not created, the form stays and can be sent', async (_name, rows) => {
    read = list(...rows);
    await press();
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('No answer came back, and the ticket is not in the list yet.');
    expect(showToast).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(subject()).toHaveValue('Printer');
    post = async () => json({ data: { id: 'tk-9', internalNumber: 'T-9' } });
    fireEvent.click(button());
    expect(screen.queryByTestId('create-ticket-outcome')).toBeNull();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
  });

  it.each([
    ['the same words', 'It jams\nat noon ', 'It jams\nat noon'],
    ['the same words with markup', 'It jams & stops\nat noon', '<p>It <b>jams</b> &amp; stops</p><p>at noon</p>'],
  ])('a ticket with %s as its description is the one', async (_name, typed, has) => {
    read = list(row());
    stored = has;
    await press('Printer', typed);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
  });

  it.each([
    ['other words', 'It jams', 'Out of ink'],
    ['none, and some were typed', 'It jams', null],
    ['some, and none were typed', '', 'Out of ink'],
    ['none, and only a tag was typed', '<printer>', null],
  ])('a colleague made one with this subject whose description is %s: not found, and what was typed stays', async (_name, typed, has) => {
    read = list(row());
    stored = has;
    await press('Printer', typed);
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('the ticket is not in the list');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.getByTestId('create-ticket-description-input')).toHaveValue(typed);
  });

  it.each([
    ['a colleague made it', { submitterName: 'Colleague' }],
    ['it has a device and none was sent', { deviceId: 'dev-1' }],
    ['it has a contact as its requester and none was sent', { requesterContactId: 'c-1' }],
    ['it has a login as its requester and none was sent', { submittedBy: 'login-1' }],
  ])('the same subject and no text, but %s: the person decides', async (_name, has) => {
    read = list(row());
    details = { ...details, ...has };
    await press();
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('Check whether it is yours');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(subject()).toHaveValue('Printer');
  });

  describe('with a requester', () => {
    const pressFor = async (fill: () => void) => {
      read = list(row());
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Onboarding' });
      fireEvent.change(subject(), { target: { value: 'Printer' } });
      await screen.findByRole('option', { name: /Ann/ });
      fill();
      await waitFor(() => expect(button()).toBeEnabled());
      fireEvent.click(button());
    };
    const choose = (value: string) => fireEvent.change(screen.getByTestId('create-ticket-requester-input'), { target: { value } });
    const type = (field: string, value: string) => fireEvent.change(screen.getByTestId(`create-ticket-requester-${field}-input`), { target: { value } });
    const manual = () => {
      choose([...(screen.getByTestId('create-ticket-requester-input') as HTMLSelectElement).options].find((o) => /manual/i.test(o.value + o.text))!.value);
      type('name', ' Bo ');
      type('email', 'bo@example.com');
    };

    it.each([
      ['the login that was chosen', () => choose('login-1'), { submittedBy: 'login-1', requesterContactId: 'c-1', submitterName: 'Ann', submitterEmail: 'ann@example.com' }],
      ['the person that was typed', manual, { submitterName: 'Bo', submitterEmail: 'bo@example.com' }],
    ])('%s: the one', async (_name, fill, has) => {
      details = { ...details, ...has };
      await pressFor(fill);
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
    });

    it.each([
      ['a login', () => choose('login-1')],
      ['a typed person', manual],
    ])('%s was sent and the ticket has nobody: the person decides', async (_name, fill) => {
      await pressFor(fill);
      expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('Check whether it is yours');
      expect(navigateTo).not.toHaveBeenCalled();
    });
  });

  it('a ticket that this tab made just before is not the lost one', async () => {
    post = async () => json({ data: { id: 'tk-9', internalNumber: 'T-9' } });
    await press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledTimes(1));
    cleanup();
    vi.mocked(showToast).mockClear();
    post = lost;
    read = list(row());
    await press();
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('not in the list yet');
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('the found ticket cannot be read: not decided, and Retry reads it again', async () => {
    read = list(row());
    const before = vi.mocked(fetchWithAuth).getMockImplementation()!;
    let broken = true;
    vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => (url === '/tickets/tk-9' && broken ? lost() : before(url, init)));
    await press();
    await screen.findByTestId('create-ticket-not-known');
    expect(navigateTo).not.toHaveBeenCalled();
    broken = false;
    fireEvent.click(await screen.findByTestId('create-ticket-check-again'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
  });

  describe('from a form', () => {
    const NOTE = 'It jams';
    const withForm = async (subjectText: string) => {
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Onboarding' });
      fireEvent.change(screen.getByTestId('create-ticket-form-picker'), { target: { value: 'form-1' } });
      if (subjectText) fireEvent.change(subject(), { target: { value: subjectText } });
      fireEvent.change(screen.getByTestId('create-ticket-description-input'), { target: { value: NOTE } });
      await waitFor(() => expect(button()).toBeEnabled());
      fireEvent.click(button());
    };
    beforeEach(() => { read = list(row()); });

    it('the words and the answers stand in the description: the one', async () => {
      stored = `${NOTE}\n\n**Onboarding** (form)`;
      await withForm('Printer');
      await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/tickets#T-9'));
    });

    it('something between them, which this page does not know: the person decides', async () => {
      stored = `${NOTE}\n\nFor new people.\n\n**Onboarding** (form)`;
      await withForm('Printer');
      expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('Check whether it is yours');
      expect(navigateTo).not.toHaveBeenCalled();
    });

    it('other words: not found', async () => {
      stored = 'Out of ink\n\n**Onboarding** (form)';
      await withForm('');
      expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('not in the list');
    });
  });

  describe('the fields', () => {
    const all = () => [subject(), ...['description', 'requester', 'category', 'priority', 'type', 'org'].map((f) => screen.getByTestId(`create-ticket-${f}-input`)), screen.getByTestId('create-ticket-form-picker')];

    it('wait while the ticket is sent and looked for, and can be used again when it was not found', async () => {
      let answer!: () => void;
      post = () => new Promise((_r, reject) => { answer = () => reject(new TypeError('Failed to fetch')); });
      read = lost;
      await press();
      for (const field of all()) expect(field).toBeDisabled();
      await act(async () => answer());
      await screen.findByTestId('create-ticket-not-known');
      for (const field of all()) expect(field).toBeDisabled();
      expect(screen.getByTestId('create-ticket-cancel')).toBeInTheDocument();
      expect(await screen.findByTestId('create-ticket-check-again')).toBeEnabled();
      read = list();
      fireEvent.click(screen.getByTestId('create-ticket-check-again'));
      await screen.findByTestId('create-ticket-outcome');
      for (const field of all()) expect(field).toBeEnabled();
    });

    it('Enter in a field: the focus waits on the button, and goes back to the field after a refusal', async () => {
      let answer!: (r: Response) => void;
      render(<CreateTicketPage />);
      await screen.findByRole('option', { name: 'Onboarding' });
      fireEvent.change(subject(), { target: { value: 'Printer' } });
      await waitFor(() => expect(button()).toBeEnabled());
      post = () => new Promise((resolve) => { answer = resolve; });
      subject().focus();
      fireEvent.submit(screen.getByTestId('create-ticket-form'));
      expect(subject()).toBeDisabled();
      expect(button()).toHaveFocus();
      await act(async () => answer(json({ error: 'No' }, 400)));
      expect(subject()).toHaveFocus();
    });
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
    stored = '**Onboarding** (form)';
    await press('');
    expect(await screen.findByTestId('create-ticket-outcome')).toHaveTextContent('Ticket T-9 “Onboarding” was created in this organization meanwhile. Check whether it is yours before you create it again.');
    expect(navigateTo).not.toHaveBeenCalled();
    expect(button()).not.toHaveAttribute('aria-disabled', 'true');
  });
});
