import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth,
}));
vi.mock('../../lib/authScope', () => ({
  loginPathWithNext: () => '/login',
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'p-1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import CannedResponsesCard from './CannedResponsesCard';
import TicketCategoriesPage from './TicketCategoriesPage';
import TicketFormsCard from './TicketFormsCard';
import TicketingSettingsTabs from './TicketingSettingsTabs';
import { asksBeforeLeaving, PageWithGuard } from './unsavedFormsFixture';

const form = (id: string, name: string) => ({
  id, orgId: null, partnerId: 'p-1', name, description: null, categoryId: null,
  fields: [{ key: 'user', label: 'User', type: 'text', required: true }],
  titleTemplate: null, descriptionIntro: null, defaultPriority: null, showInPortal: true, isActive: true, sortOrder: 0,
});
const canned = (id: string, name: string) => ({ id, name, body: 'Hi', category: null, sortOrder: 0, isActive: true });
const category = (id: string, name: string) => ({
  id, name, color: '#ff0000', parentId: null, defaultPriority: null, responseSlaMinutes: 60, resolutionSlaMinutes: null,
  defaultTimeEntryMinutes: null, defaultWorkTypeId: null, sortOrder: 0, isActive: true,
});
const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
/** What a request that changes something gets; a test can hold it back. */
let onWrite: () => Promise<Response>;

beforeEach(() => {
  window.location.hash = '';
  onWrite = async () => answer({ data: {}, success: true });
  fetchWithAuth.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return onWrite();
    if (url.startsWith('/ticket-forms')) return answer({ data: [form('a', 'Onboarding'), form('b', 'Offboarding')] });
    if (url.startsWith('/ticket-response-templates')) return answer({ data: [canned('a', 'Greeting'), canned('b', 'Closing')] });
    if (url.startsWith('/ticket-categories')) return answer({ data: [category('a', 'Hardware'), category('b', 'Software')] });
    if (url.startsWith('/billing-profiles/work-types')) return answer({ workTypes: [] });
    return answer({ data: [] });
  });
});

const CARDS = [
  { card: 'an intake form', Card: TicketFormsCard, edit: 'ticket-form-edit-', field: 'ticket-form-name', cancel: 'ticket-form-cancel', save: 'ticket-form-save', first: 'Onboarding', second: 'Offboarding' },
  { card: 'a canned response', Card: CannedResponsesCard, edit: 'canned-response-edit-', field: 'canned-response-name', cancel: 'canned-response-cancel', save: 'canned-response-save', first: 'Greeting', second: 'Closing' },
  { card: 'a category', Card: TicketCategoriesPage, edit: 'ticket-category-edit-', field: 'ticket-category-edit-name', cancel: 'ticket-category-cancel-a', save: 'ticket-category-save-a', first: 'Hardware', second: 'Software' },
] as const;
const question = () => screen.queryByTestId('settings-discard-dialog');
const press = (id: string) => fireEvent.click(screen.getByTestId(id));
const type = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });

describe.each(CARDS)('typed text in $card', ({ Card, edit, field, cancel, save, first, second }) => {
  const openFirst = async () => {
    render(<PageWithGuard><Card /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId(`${edit}a`));
    expect(screen.getByTestId(field)).toHaveValue(first);
  };

  it('leaving the page asks, not when nothing was typed or it was put back', async () => {
    await openFirst();
    expect(asksBeforeLeaving()).toBe(false);
    type(field, 'Something else');
    expect(asksBeforeLeaving()).toBe(true);
    type(field, first);
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('Edit on another one asks; Cancel in the question keeps the text, Discard opens the other', async () => {
    await openFirst();
    type(field, 'Something else');
    press(`${edit}b`);
    expect(question()).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cancel' }).at(-1)!);
    await waitFor(() => expect(question()).toBeNull());
    expect(screen.getByTestId(field)).toHaveValue('Something else');
    press(`${edit}b`);
    press('settings-discard-confirm');
    expect(screen.getByTestId(field)).toHaveValue(second);
  });

  it('Edit on the one that is open keeps what was typed', async () => {
    await openFirst();
    type(field, 'Something else');
    press(`${edit}a`);
    expect(question()).toBeNull();
    expect(screen.getByTestId(field)).toHaveValue('Something else');
  });

  it('Cancel asks when something was typed, and only then', async () => {
    await openFirst();
    type(field, 'Something else');
    press(cancel);
    expect(question()).toBeInTheDocument();
    press('settings-discard-confirm');
    expect(screen.queryByTestId(field)).toBeNull();
    expect(asksBeforeLeaving()).toBe(false);
    press(`${edit}a`);
    press(cancel);
    expect(question()).toBeNull();
    expect(screen.queryByTestId(field)).toBeNull();
  });

  it('saved: nothing is left to ask about; while it is sent nothing more can be typed, and it is sent once', async () => {
    await openFirst();
    type(field, 'Something else');
    let settle!: () => void;
    onWrite = () => new Promise((r) => { settle = () => r(answer({ data: {} })); });
    press(save);
    fireEvent.click(screen.getByTestId(save));
    await waitFor(() => expect(screen.getByTestId(field)).toBeDisabled());
    await act(async () => { settle(); });
    await waitFor(() => expect(screen.queryByTestId(field)).toBeNull());
    expect(fetchWithAuth.mock.calls.filter(([, i]) => i?.method)).toHaveLength(1);
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('typed text in something new', () => {
  it('New form over a form that is being written asks; over an untouched one it does not', async () => {
    render(<PageWithGuard><TicketFormsCard /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId('ticket-form-edit-a'));
    type('ticket-form-field-label-0', 'Person');
    press('ticket-form-create');
    expect(question()).toBeInTheDocument();
    press('settings-discard-confirm');
    expect(screen.getByTestId('ticket-form-name')).toHaveValue('');
    // An added field with nothing in it is no work yet; its first letter is.
    press('ticket-form-field-add');
    expect(asksBeforeLeaving()).toBe(false);
    type('ticket-form-field-label-0', 'P');
    expect(asksBeforeLeaving()).toBe(true);
    press('ticket-form-edit-a');
    expect(question()).toBeInTheDocument();
  });

  it('More on a field of a form is no change', async () => {
    render(<PageWithGuard><TicketFormsCard /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId('ticket-form-edit-a'));
    press('ticket-form-field-expand-0');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it('New over a canned response that is being written asks', async () => {
    render(<PageWithGuard><CannedResponsesCard /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId('canned-response-new'));
    type('canned-response-body', 'Thank you');
    expect(asksBeforeLeaving()).toBe(true);
    press('canned-response-edit-a');
    expect(question()).toBeInTheDocument();
  });

  it('the name of a new category asks until it was added', async () => {
    render(<PageWithGuard><TicketCategoriesPage /></PageWithGuard>);
    await screen.findByTestId('ticket-category-row-a');
    type('ticket-categories-name-input', 'Network');
    expect(asksBeforeLeaving()).toBe(true);
    press('ticket-categories-create-button');
    await waitFor(() => expect(screen.getByTestId('ticket-categories-name-input')).toHaveValue(''));
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('a list that is read again', () => {
  const held = () => {
    const answers: Array<(r: Response) => void> = [];
    const reads = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (
      !init?.method && /^\/ticket-(forms|response-templates|categories)/.test(url) ? new Promise<Response>((r) => { answers.push(r); }) : reads(url, init)
    ));
    return answers;
  };

  it.each([
    ['form', TicketFormsCard, 'ticket-form-edit-a', 'ticket-form-save', 'ticket-form-create', 'ticket-form-name'],
    ['canned response', CannedResponsesCard, 'canned-response-edit-a', 'canned-response-save', 'canned-response-new', 'canned-response-name'],
  ])('New %s opens while the list is read after a save', async (_name, Card, edit, save, create, field) => {
    render(<PageWithGuard><Card /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId(edit));
    const answers = held();
    press(save);
    await waitFor(() => expect(answers.length).toBeGreaterThan(0));
    press(create);
    expect(screen.getByTestId(field)).toHaveValue('');
  });

  it('keeps the open category with its text on the page, also when the read fails', async () => {
    render(<PageWithGuard><TicketCategoriesPage /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId('ticket-category-edit-a'));
    type('ticket-category-edit-name', 'Something else');
    const answers = held();
    press('ticket-category-toggle-b');
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(screen.getByTestId('ticket-category-edit-name')).toHaveValue('Something else');
    await act(async () => { answers[0]!({ ok: false, status: 500, json: async () => ({}) } as Response); });
    expect(screen.getByTestId('ticket-categories-error')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-category-edit-name')).toHaveValue('Something else');
  });

  it('an older list of categories does not replace a newer one', async () => {
    render(<PageWithGuard><TicketCategoriesPage /></PageWithGuard>);
    await screen.findByTestId('ticket-category-row-a');
    const answers = held();
    press('ticket-category-toggle-a');
    await waitFor(() => expect(answers).toHaveLength(1));
    press('ticket-category-toggle-b');
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]!(answer({ data: [category('a', 'Newer')] })); });
    await act(async () => { answers[0]!(answer({ data: [category('a', 'Older')] })); });
    expect(screen.getByTestId('ticket-category-name-a')).toHaveTextContent('Newer');
  });
});

describe('another tab of the ticket settings', () => {
  it.each([
    ['forms', 'ticket-form-edit-a', 'ticket-form-name'],
    ['categories', 'ticket-category-edit-a', 'ticket-category-edit-name'],
    ['templates', 'canned-response-edit-a', 'canned-response-name'],
  ])('asks before the text on %s goes', async (tab, edit, field) => {
    window.location.hash = `#${tab}`;
    render(<TicketingSettingsTabs />);
    fireEvent.click(await screen.findByTestId(edit));
    type(field, 'Something else');
    press('ticketing-tab-statuses');
    expect(question()).toBeInTheDocument();
    expect(screen.getByTestId(field)).toHaveValue('Something else');
    expect(window.location.hash).toBe(`#${tab}`);
  });
});
