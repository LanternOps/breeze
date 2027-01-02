import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import ContactsCard from './ContactsCard';

const fetchMock = vi.fn();
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...args: unknown[]) => fetchMock(...args),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/hooks/useScopeChange', () => ({ useScopeChange: () => undefined }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const contact = (id: string, name: string, more: Record<string, unknown> = {}) => ({
  id, orgId: ORG_ID, siteId: null, name, email: `${id}@example.com`, phone: null, mobile: null, title: null, roles: ['billing'],
  isPrimary: false, notes: null, requesterConfirmedBy: 'u-1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...more,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let contacts: ReturnType<typeof contact>[];
/** What a change answers with; it can change `contacts` first. */
let onChange: (init: RequestInit) => Response | Promise<Response>;
const changes = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/organizations/o1#contacts');
  contacts = [contact('c-ada', 'Ada Byron'), contact('c-alan', 'Alan Turing', { createdVia: 'email', requesterConfirmedBy: null })];
  onChange = () => json({ data: contacts[1] });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return onChange(init);
    if (url.includes('/portal-') || url.startsWith('/orgs/sites')) return json({ data: [], pagination: { page: 1, limit: 100, total: 0 } });
    return json({ data: contacts, pagination: { page: 1, limit: 100, total: contacts.length } });
  });
});

type User = ReturnType<typeof userEvent.setup>;
const at = (id: string) => screen.getByTestId(id);
async function press(user: User, id: string) {
  for (let i = 0; i < 60 && document.activeElement !== screen.queryByTestId(id); i += 1) await user.tab();
  expect(at(id)).toHaveFocus();
  await user.keyboard('{Enter}');
}
async function show() {
  render(<ContactsCard orgId={ORG_ID} />);
  await screen.findByTestId('org-contacts-portal-give-c-alan');
  return userEvent.setup();
}
async function openEdit(user: User) {
  await press(user, 'org-contacts-edit-c-alan');
  await waitFor(() => expect(at('contact-form-name-input')).toHaveFocus());
}

describe('ContactsCard with the keyboard', () => {
  it('names the contact in the buttons of its row', async () => {
    await show();
    expect(at('org-contacts-edit-c-alan')).toHaveAccessibleName('Edit: Alan Turing');
    expect(at('org-contacts-delete-c-alan')).toHaveAccessibleName('Delete: Alan Turing');
    expect(at('contact-requester-confirm')).toHaveAccessibleName('Confirm: Alan Turing');
    expect(at('org-contacts-portal-give-c-alan')).toHaveAccessibleName('Give portal access: Alan Turing');
  });

  it('Edit opens the form as a dialog with the focus in it, and Cancel puts it back on Edit', async () => {
    const user = await show();
    await openEdit(user);
    expect(screen.getByRole('dialog', { name: 'Edit contact' })).toContainElement(at('contact-form'));
    await press(user, 'contact-form-cancel');
    expect(screen.queryByTestId('contact-form')).toBeNull();
    await waitFor(() => expect(at('org-contacts-edit-c-alan')).toHaveFocus());
  });

  it('Escape closes a form without changes, and asks before it drops typed text', async () => {
    const user = await show();
    await openEdit(user);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('contact-form')).toBeNull();

    await openEdit(user);
    await user.keyboard('x');
    await user.keyboard('{Escape}');
    await screen.findByTestId('settings-discard-dialog');
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'Discard unsaved changes?' })).toContainElement(document.activeElement as HTMLElement));
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    expect(at('contact-form-name-input')).toHaveValue('Alan Turingx');

    await user.click(at('contact-form-drawer-backdrop'));
    await press(user, 'settings-discard-confirm');
    await waitFor(() => expect(screen.queryByTestId('contact-form')).toBeNull());
    await waitFor(() => expect(at('org-contacts-edit-c-alan')).toHaveFocus());
    expect(changes()).toHaveLength(0);
  });

  it('asks as well before it drops a new contact', async () => {
    const user = await show();
    await press(user, 'org-contacts-add-button');
    await waitFor(() => expect(at('contact-form-name-input')).toHaveFocus());
    await user.keyboard('Grace{Escape}');
    expect(await screen.findByTestId('settings-discard-dialog')).toBeTruthy();
    expect(at('contact-form-name-input')).toHaveValue('Grace');
  });

  it('while it saves, Save keeps the focus, sends nothing twice and the form stays', async () => {
    const user = await show();
    await openEdit(user);
    let answer!: (res: Response) => void;
    onChange = () => new Promise<Response>((resolve) => { answer = resolve; });
    await press(user, 'contact-form-submit');
    await user.keyboard('{Enter}');
    expect(at('contact-form-submit')).toHaveFocus();
    expect(at('contact-form-submit')).toHaveAttribute('aria-disabled', 'true');
    await user.click(at('contact-form-cancel'));
    await user.keyboard('{Escape}');
    expect(at('contact-form')).toBeTruthy();
    expect(changes()).toHaveLength(1);
    answer(json({ error: 'no' }, 400));
    await waitFor(() => expect(at('contact-form-submit')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(at('contact-form')).toBeTruthy();
  });

  it('after a save the focus is on Edit, or in the next row when the contact left the list', async () => {
    const user = await show();
    await openEdit(user);
    await press(user, 'contact-form-submit');
    await waitFor(() => expect(at('org-contacts-edit-c-alan')).toHaveFocus());

    onChange = () => { contacts = [contacts[0]!]; return json({ data: {} }); };
    await openEdit(user);
    await press(user, 'contact-form-submit');
    await waitFor(() => expect(screen.queryByTestId('org-contacts-row-c-alan')).toBeNull());
    await waitFor(() => expect(at('org-contacts-row-c-ada').contains(document.activeElement)).toBe(true));
  });

  it('the next form is open for work while the list is still read after a save', async () => {
    const user = await show();
    await openEdit(user);
    const serve = fetchMock.getMockImplementation()!;
    let read!: () => void;
    const held = new Promise<void>((resolve) => { read = resolve; });
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (!init?.method && url.includes('/contacts?')) await held;
      return serve(url, init);
    });
    await press(user, 'contact-form-submit');
    await waitFor(() => expect(screen.queryByTestId('contact-form')).toBeNull());
    await openEdit(user);
    expect(at('contact-form-submit')).not.toHaveAttribute('aria-disabled', 'true');
    // The first save ends now: it must not release or close the second form.
    let answer!: (res: Response) => void;
    onChange = () => new Promise<Response>((resolve) => { answer = resolve; });
    await press(user, 'contact-form-submit');
    await act(async () => { read(); });
    expect(at('contact-form-submit')).toHaveAttribute('aria-disabled', 'true');
    await act(async () => { answer(json({ data: {} })); });
    await waitFor(() => expect(screen.queryByTestId('contact-form')).toBeNull());
  });

  it('Confirm keeps the focus while it is sent, and hands it to its row when it goes', async () => {
    const user = await show();
    let answer!: (res: Response) => void;
    onChange = () => new Promise<Response>((resolve) => { answer = resolve; });
    await press(user, 'contact-requester-confirm');
    await user.keyboard('{Enter}');
    expect(at('contact-requester-confirm')).toHaveFocus();
    expect(at('contact-requester-confirm')).toHaveAttribute('aria-disabled', 'true');
    expect(changes()).toHaveLength(1);
    contacts = [contacts[0]!, contact('c-alan', 'Alan Turing')];
    answer(json({ data: {} }));
    await waitFor(() => expect(screen.queryByTestId('contact-requester-confirm')).toBeNull());
    await waitFor(() => expect(at('org-contacts-row-c-alan').contains(document.activeElement)).toBe(true));
  });
});
