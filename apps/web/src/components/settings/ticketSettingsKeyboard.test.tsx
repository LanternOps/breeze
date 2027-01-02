import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The ticket settings with the keyboard: where the focus is after a change, and
 * what a control, a refusal or a result is called. jsdom leaves the focus on a
 * control that gets disabled and a browser does not, so "has focus" here also
 * means "is enabled".
 */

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
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('./BusinessHoursCard', () => ({ default: () => null }));

import CannedResponsesCard from './CannedResponsesCard';
import TicketCategoriesPage from './TicketCategoriesPage';
import TicketFormsCard from './TicketFormsCard';
import TicketPrioritiesTab from './TicketPrioritiesTab';
import TicketRoutingTestPanel from './TicketRoutingTestPanel';
import TicketStatusesTab from './TicketStatusesTab';
import TimeTrackingSettingsCard from './TimeTrackingSettingsCard';
import WorkTypesCard from './WorkTypesCard';

const status = (id: string, name: string, sortOrder: number) => ({
  id, partnerId: 'p-1', name, coreStatus: 'open', color: '#1c8a9e', sortOrder, isSystem: false, isActive: true,
});
const category = (id: string, name: string, sortOrder: number) => ({
  id, name, color: '#ff0000', parentId: null, defaultPriority: null, responseSlaMinutes: null, resolutionSlaMinutes: null,
  defaultTimeEntryMinutes: null, defaultWorkTypeId: null, sortOrder, isActive: true,
});
const form = (id: string, name: string) => ({
  id, orgId: null, partnerId: 'p-1', name, description: null, categoryId: null,
  fields: [{ key: 'user', label: 'User', type: 'text', required: true }, { key: 'desk', label: 'Desk', type: 'text', required: false }],
  titleTemplate: null, descriptionIntro: null, defaultPriority: null, showInPortal: true, isActive: true, sortOrder: 0,
});
const canned = (id: string, name: string) => ({ id, name, body: 'Hi', category: null, sortOrder: 0, isActive: true });
const workType = (id: string, name: string) => ({ id, name, isActive: true, isAfterHours: false });
const noPriority = { label: null, responseSlaMinutes: null, resolutionSlaMinutes: null };

const answer = (body: unknown, code = 200) => ({ ok: code < 400, status: code, json: async () => body }) as Response;
type Row = { id: string; name: string } & Record<string, unknown>;
/** What the server has; a write that succeeds changes it. */
let rows: Row[];
let priorities: Record<string, unknown>;
/** Held answers, per kind of request; null answers at once. */
let heldReads: Array<() => void> | null;
let heldWrites: Array<(r?: Response) => void> | null;
const LISTS = /^\/(ticket-config(?:\/statuses)?|ticket-categories|ticket-forms|ticket-response-templates|billing-profiles\/work-types)(\?.*)?$/;

const listBody = (url: string) => {
  const list = rows.map((row) => ({ ...row }));
  if (url.startsWith('/ticket-config')) return { data: { statuses: list, priorities } };
  return url.startsWith('/billing') ? { workTypes: list } : { data: list };
};
const write = (url: string, init: RequestInit) => {
  const body = init.body ? JSON.parse(String(init.body)) : {};
  const id = url.split('/').at(-1)!;
  if (id === 'reorder') {
    rows = rows.map((r) => ({ ...r, sortOrder: body.ids.indexOf(r.id) }));
    return answer({ data: {} });
  }
  if (init.method === 'DELETE') {
    rows = url.startsWith('/billing') ? rows.map((r) => (r.id === id ? { ...r, isActive: false } : r)) : rows.filter((r) => r.id !== id);
  } else if (init.method === 'POST' && LISTS.test(url)) rows = [...rows, { ...rows[0]!, ...body, id: 'new' }];
  else rows = rows.map((r) => (r.id === id ? { ...r, ...body } : r));
  return answer({ data: {}, success: true });
};

beforeEach(() => {
  rows = [];
  priorities = { urgent: noPriority, high: noPriority, normal: noPriority, low: noPriority };
  heldReads = null;
  heldWrites = null;
  showToast.mockReset();
  fetchWithAuth.mockReset().mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      if (!heldWrites) return Promise.resolve(write(url, init));
      return new Promise<Response>((resolve) => { heldWrites!.push((r) => resolve(r ?? write(url, init))); });
    }
    // The card under test reads its own list first; the work types of a category are not that.
    if (LISTS.test(url)) {
      const body = listBody(url);
      if (!heldReads) return Promise.resolve(answer(body));
      return new Promise<Response>((resolve) => { heldReads!.push(() => resolve(answer(body))); });
    }
    return Promise.resolve(answer({ data: [] }));
  });
});

const writes = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => `${init.method} ${url}`);
const at = (testId: string) => screen.getByTestId(testId);
const expectFocus = (testId: string) => {
  expect(at(testId)).toHaveFocus();
  expect(at(testId)).toBeEnabled();
};
/** Longer than `useListFocus` waits for a dialog to give the focus back. */
const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });
const pressOn = async (testId: string, key = '{Enter}') => {
  act(() => at(testId).focus());
  await userEvent.keyboard(key);
};

describe('S20: the focus stays in the list after a change', () => {
  const LIST = [
    {
      list: 'statuses', Card: TicketStatusesTab, make: () => [status('a', 'Alpha', 0), status('b', 'Beta', 1), status('c', 'Gamma', 2)],
      row: 'status-row-', toggle: 'status-toggle-', edit: 'status-edit-', name: 'status-edit-name-b', save: 'status-save-b', cancel: 'status-cancel-b', loading: 'ticket-statuses-loading',
    },
    {
      list: 'categories', Card: TicketCategoriesPage, make: () => [category('a', 'Alpha', 0), category('b', 'Beta', 1), category('c', 'Gamma', 2)],
      row: 'ticket-category-row-', toggle: 'ticket-category-toggle-', edit: 'ticket-category-edit-', name: 'ticket-category-edit-name', save: 'ticket-category-save-b', cancel: 'ticket-category-cancel-b', loading: 'none',
    },
  ] as const;

  describe.each(LIST)('$list', ({ Card, make, row, toggle, edit, name, save, cancel, loading }) => {
    beforeEach(() => { rows = make(); });

    it('Deactivate becomes Activate under the focus, the rows stay, and Tab goes on', async () => {
      render(<Card />);
      await screen.findByTestId(`${row}b`);
      heldReads = [];
      await pressOn(`${toggle}b`);
      await waitFor(() => expect(heldReads).toHaveLength(1));
      // Said at once, not when the list was read again.
      expect(at(`${toggle}b`)).toHaveAccessibleName('Activate: Beta');
      expect(screen.queryByTestId(loading)).toBeNull();
      expectFocus(`${toggle}b`);
      await act(async () => { heldReads![0]!(); });
      await settled();
      expectFocus(`${toggle}b`);
      await userEvent.tab();
      expect(at(`${row}c`)).toContainElement(document.activeElement as HTMLElement);
    });

    it('a second press while it is sent sends nothing', async () => {
      render(<Card />);
      await screen.findByTestId(`${row}b`);
      heldWrites = [];
      await pressOn(`${toggle}b`);
      await userEvent.keyboard('{Enter}');
      expect(writes()).toHaveLength(1);
      await act(async () => { heldWrites![0]!(answer({ error: 'no' }, 500)); });
      // Refused: as it was, and it can be pressed again.
      expect(at(`${toggle}b`)).toHaveAccessibleName('Deactivate: Beta');
      heldWrites = null;
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(writes()).toHaveLength(2));
    });

    it('Save keeps the focus while it is sent, is sent once, and the focus goes to Edit of that row', async () => {
      render(<Card />);
      await screen.findByTestId(`${row}b`);
      await pressOn(`${edit}b`);
      await userEvent.clear(at(name));
      await userEvent.type(at(name), 'Better');
      heldWrites = [];
      await pressOn(save);
      await userEvent.keyboard('{Enter}');
      expect(writes()).toHaveLength(1);
      expectFocus(save);
      expect(at(save)).toHaveAttribute('aria-disabled', 'true');
      await act(async () => { heldWrites![0]!(); });
      await settled();
      expect(screen.queryByTestId(name)).toBeNull();
      expectFocus(`${edit}b`);
      expect(at(`${edit}b`)).toHaveAccessibleName('Edit: Better');
    });

    it('Cancel gives the focus back to Edit', async () => {
      render(<Card />);
      await screen.findByTestId(`${row}b`);
      await pressOn(`${edit}b`);
      await pressOn(cancel);
      await settled();
      expectFocus(`${edit}b`);
    });

    it('an arrow that reaches the end keeps the focus and does nothing more', async () => {
      const down = row.startsWith('status') ? 'status-down-b' : 'ticket-category-move-down-b';
      render(<Card />);
      await screen.findByTestId(`${row}b`);
      await pressOn(down);
      await settled();
      expectFocus(down);
      expect(at(down)).toHaveAttribute('aria-disabled', 'true');
      const sent = writes().length;
      await userEvent.keyboard('{Enter}');
      expect(writes()).toHaveLength(sent);
    });
  });

  it('a list of statuses that cannot be read again stays, with a word and Retry', async () => {
    rows = [status('a', 'Alpha', 0), status('b', 'Beta', 1)];
    render(<TicketStatusesTab />);
    await screen.findByTestId('status-row-b');
    const reads = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => (init?.method ? reads(url, init) : Promise.resolve(answer({}, 500))));
    await pressOn('status-toggle-b');
    expect(await screen.findByTestId('ticket-statuses-error')).toHaveAttribute('role', 'alert');
    expectFocus('status-toggle-b');
    expect(at('status-row-b')).toHaveTextContent('Inactive');
  });

  it('an older list of statuses does not replace a newer one, nor a new order', async () => {
    rows = [status('a', 'Alpha', 0), status('b', 'Beta', 1)];
    render(<TicketStatusesTab />);
    await screen.findByTestId('status-row-b');
    const order = () => screen.getAllByTestId(/^status-row-/).map((r) => r.dataset.testid);
    heldReads = [];
    await pressOn('status-toggle-b');
    await waitFor(() => expect(heldReads).toHaveLength(1));
    heldWrites = [];
    await pressOn('status-down-a');
    expect(order()).toEqual(['status-row-b', 'status-row-a']);
    await act(async () => { heldReads![0]!(); });
    expect(order()).toEqual(['status-row-b', 'status-row-a']);
    expect(at('status-row-b')).toHaveTextContent('Inactive');
  });

  it('a new status: the focus goes to "Add status", and not to the top', async () => {
    rows = [status('a', 'Alpha', 0)];
    render(<TicketStatusesTab />);
    await screen.findByTestId('status-row-a');
    await pressOn('status-add-toggle');
    await userEvent.type(at('status-form-name'), 'Waiting');
    await pressOn('status-form-submit');
    await screen.findByTestId('status-row-new');
    await settled();
    expectFocus('status-add-toggle');
  });

  it.each([
    ['statuses', TicketStatusesTab, () => status, 'status-row-', 'status-down-a'],
    ['categories', TicketCategoriesPage, () => category, 'ticket-category-row-', 'ticket-category-move-down-a'],
  ] as const)('an order of %s that is refused is taken back, also when the list cannot be read', async (_what, Card, make, row, down) => {
    rows = [make()('a', 'Alpha', 0), make()('b', 'Beta', 1)];
    render(<Card />);
    await screen.findByTestId(`${row}b`);
    fetchWithAuth.mockImplementation(async () => answer({ error: 'no' }, 500));
    await pressOn(down);
    await settled();
    expect(screen.getAllByTestId(new RegExp(`^${row}`)).map((r) => r.dataset.testid)).toEqual([`${row}a`, `${row}b`]);
  });

  it.each([
    ['statuses', TicketStatusesTab, () => status('a', 'Alpha', 0), 'status-row-a'],
    ['categories', TicketCategoriesPage, () => category('a', 'Alpha', 0), 'ticket-category-row-a'],
    ['canned responses', CannedResponsesCard, () => canned('a', 'Alpha'), 'canned-response-row-a'],
    ['intake forms', TicketFormsCard, () => form('a', 'Alpha'), 'ticket-form-row-a'],
    ['work types', WorkTypesCard, () => workType('a', 'Alpha'), 'work-type-row-a'],
    ['priorities', TicketPrioritiesTab, () => status('a', 'Alpha', 0), 'priority-row-high'],
  ] as const)('%s that cannot be read: Retry keeps the focus, and a second failure is said again', async (_what, Card, make, row) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rows = [make()];
    const works = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation(async () => answer({}, 500));
    render(<Card />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const alert = retry.closest('[role="alert"]')!;
    const said = alert.firstElementChild;
    act(() => retry.focus());
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(alert.firstElementChild).not.toBe(said));
    expect(retry).toHaveFocus();
    fetchWithAuth.mockImplementation(works);
    await userEvent.keyboard('{Enter}');
    await screen.findByTestId(row);
    await settled();
    expect(document.body).not.toHaveFocus();
  });

  it('a new status given up after the question: the focus is on "Add status"', async () => {
    rows = [status('a', 'Alpha', 0)];
    render(<TicketStatusesTab />);
    await screen.findByTestId('status-row-a');
    await pressOn('status-add-toggle');
    await userEvent.type(at('status-form-name'), 'Waiting');
    await pressOn('status-form-cancel');
    await pressOn('settings-discard-confirm');
    await settled();
    expect(screen.queryByTestId('status-add-form')).toBeNull();
    expectFocus('status-add-toggle');
  });

  it('a category with a wrong default time says so at the field', async () => {
    rows = [category('a', 'Alpha', 0)];
    render(<TicketCategoriesPage />);
    await screen.findByTestId('ticket-category-row-a');
    await pressOn('ticket-category-edit-a');
    await userEvent.type(at('category-default-time-entry-minutes'), '5000');
    await pressOn('ticket-category-save-a');
    expect(writes()).toEqual([]);
    expectFocus('category-default-time-entry-minutes');
    expect(at('category-default-time-entry-minutes')).toHaveAccessibleDescription(/from 1 to 1440/);
  });

  it('a new category: the focus stays on Add, which is not disabled', async () => {
    rows = [category('a', 'Alpha', 0)];
    render(<TicketCategoriesPage />);
    await screen.findByTestId('ticket-category-row-a');
    await userEvent.type(at('ticket-categories-name-input'), 'Network');
    await pressOn('ticket-categories-create-button');
    await screen.findByTestId('ticket-category-row-new');
    await settled();
    expectFocus('ticket-categories-create-button');
    await userEvent.keyboard('{Enter}');
    expect(writes()).toHaveLength(1);
  });

  it('priorities: Save stays with the focus, and what is typed meanwhile is not overwritten', async () => {
    render(<TicketPrioritiesTab />);
    await userEvent.type(await screen.findByTestId('priority-response-urgent'), '4h');
    heldWrites = [];
    heldReads = [];
    await pressOn('priorities-save');
    await userEvent.keyboard('{Enter}');
    expect(writes()).toHaveLength(1);
    expectFocus('priorities-save');
    await userEvent.type(at('priority-label-low'), 'Later');
    act(() => at('priorities-save').focus());
    await act(async () => { heldWrites![0]!(); });
    expect(screen.queryByTestId('ticket-priorities-loading')).toBeNull();
    expectFocus('priorities-save');
    expect(at('priority-response-urgent')).toHaveValue('240');
    expect(at('priority-label-low')).toHaveValue('Later');
  });

  describe('work types', () => {
    beforeEach(() => { rows = [workType('a', 'Remote'), workType('b', 'On-site')]; });

    it('adding one with Enter keeps the rows and the focus in the field', async () => {
      render(<WorkTypesCard />);
      await screen.findByTestId('work-type-row-b');
      heldWrites = [];
      await userEvent.type(at('work-type-new-name'), 'Night{Enter}');
      expectFocus('work-type-new-name');
      await userEvent.keyboard('{Enter}');
      expect(writes()).toHaveLength(1);
      heldReads = [];
      await act(async () => { heldWrites![0]!(); });
      expect(at('work-type-row-b')).toBeInTheDocument();
      expectFocus('work-type-new-name');
      await act(async () => { heldReads![0]!(); });
      expect(await screen.findByTestId('work-type-row-new')).toHaveTextContent('Night');
    });

    it('renaming one: the focus goes to Rename of that row', async () => {
      render(<WorkTypesCard />);
      await screen.findByTestId('work-type-row-b');
      await pressOn('work-type-rename-b');
      expect(at('work-type-edit-name')).toHaveAccessibleName('Rename: On-site');
      await userEvent.clear(at('work-type-edit-name'));
      await userEvent.type(at('work-type-edit-name'), 'Field{Enter}');
      await settled();
      expectFocus('work-type-rename-b');
      expect(at('work-type-rename-b')).toHaveAccessibleName('Rename: Field');
    });

    it('archived, then restored: the focus stays on the one button of the row', async () => {
      render(<WorkTypesCard />);
      await screen.findByTestId('work-type-row-b');
      await pressOn('work-type-archive-b');
      await screen.findByTestId('work-type-archive-dialog');
      await pressOn('work-type-archive-confirm');
      await screen.findByTestId('work-type-restore-b');
      await settled();
      expectFocus('work-type-restore-b');
      await userEvent.keyboard('{Enter}');
      await screen.findByTestId('work-type-archive-b');
      await settled();
      expectFocus('work-type-archive-b');
      expect(writes()).toEqual(['DELETE /billing-profiles/work-types/b', 'PATCH /billing-profiles/work-types/b']);
    });

    it('a restored one is not reported as missing when the list cannot be read after it', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      rows = [{ ...workType('a', 'Remote'), isActive: false }];
      const onLoadFailed = vi.fn();
      render(<WorkTypesCard onLoadFailed={onLoadFailed} />);
      await screen.findByTestId('work-type-restore-a');
      const works = fetchWithAuth.getMockImplementation()!;
      fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => (init?.method ? works(url, init) : answer({}, 503)));
      await pressOn('work-type-restore-a');
      await waitFor(() => expect(onLoadFailed).toHaveBeenCalledWith(false));
      expectFocus('work-type-archive-a');
    });

    it('Create without a name says what is missing and goes to the field', async () => {
      render(<WorkTypesCard />);
      await screen.findByTestId('work-type-row-b');
      expect(at('work-type-create')).toHaveAccessibleDescription(/New/);
      await pressOn('work-type-create');
      expectFocus('work-type-new-name');
      expect(writes()).toEqual([]);
    });

    it('the after-hours box says whose it is and keeps the focus', async () => {
      render(<WorkTypesCard />);
      await screen.findByTestId('work-type-row-b');
      expect(at('work-type-after-hours-b')).toHaveAccessibleName(/^After-hours.*: On-site$/);
      heldWrites = [];
      await pressOn('work-type-after-hours-b', ' ');
      expectFocus('work-type-after-hours-b');
      heldReads = [];
      await act(async () => { heldWrites![0]!(); });
      expect(at('work-type-after-hours-b')).toBeChecked();
      expectFocus('work-type-after-hours-b');
    });
  });
});

describe('S19: the form opens in a drawer, with the focus in it', () => {
  const FORMS = [
    { what: 'canned response', Card: CannedResponsesCard, make: () => [canned('a', 'Alpha'), canned('b', 'Beta')], id: 'canned-response', title: 'Edit canned response', create: 'canned-response-new' },
    { what: 'intake form', Card: TicketFormsCard, make: () => [form('a', 'Alpha'), form('b', 'Beta')], id: 'ticket-form', title: 'Edit intake form', create: 'ticket-form-create' },
  ] as const;

  describe.each(FORMS)('$what', ({ Card, make, id, title, create }) => {
    beforeEach(() => { rows = make(); });
    const open = async () => {
      render(<Card />);
      await screen.findByTestId(`${id}-row-b`);
      await pressOn(`${id}-edit-b`);
      const drawer = await screen.findByRole('dialog', { name: title });
      await waitFor(() => expect(drawer).toContainElement(document.activeElement as HTMLElement));
      return drawer;
    };

    it('Escape closes it and the focus is on Edit again', async () => {
      const drawer = await open();
      expect(within(drawer).getByTestId(`${id}-name`)).toHaveValue('Beta');
      await userEvent.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expectFocus(`${id}-edit-b`);
    });

    it('typed text that is given up: the focus is on Edit again', async () => {
      await open();
      await userEvent.type(at(`${id}-name`), ' two');
      await userEvent.keyboard('{Escape}');
      await pressOn('settings-discard-confirm');
      await settled();
      expect(screen.queryByRole('dialog')).toBeNull();
      expectFocus(`${id}-edit-b`);
      expect(at(`${id}-row-b`)).not.toHaveTextContent('two');
    });

    it('Escape with typed text asks first, and Cancel in the question keeps the text', async () => {
      await open();
      await userEvent.type(at(`${id}-name`), ' two');
      await userEvent.keyboard('{Escape}');
      const question = await screen.findByTestId('settings-discard-dialog');
      await waitFor(() => expect(question.closest('[role="dialog"]')).toContainElement(document.activeElement as HTMLElement));
      await userEvent.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
      expect(at(`${id}-name`)).toHaveValue('Beta two');
      expectFocus(`${id}-name`);
    });

    it('Save: sent once, the rows stay, and the focus is on Edit of that row', async () => {
      await open();
      await userEvent.type(at(`${id}-name`), ' two');
      heldWrites = [];
      await pressOn(`${id}-save`);
      await userEvent.keyboard('{Enter}{Escape}');
      expect(writes()).toHaveLength(1);
      expectFocus(`${id}-save`);
      heldReads = [];
      await act(async () => { heldWrites![0]!(); });
      expect(screen.queryByRole('dialog')).toBeNull();
      expectFocus(`${id}-edit-b`);
      await act(async () => { heldReads![0]!(); });
      await settled();
      expect(at(`${id}-row-b`)).toHaveTextContent('Beta two');
      expectFocus(`${id}-edit-b`);
    });

    it('a new one: the focus goes back to the button that opened the form', async () => {
      render(<Card />);
      await screen.findByTestId(`${id}-row-b`);
      await pressOn(create);
      await screen.findByRole('dialog');
      await userEvent.type(at(`${id}-name`), 'Third');
      if (id === 'canned-response') await userEvent.type(at('canned-response-body'), 'Hello');
      await pressOn(`${id}-save`);
      await screen.findByTestId(`${id}-row-new`);
      await settled();
      expectFocus(create);
    });

    it('deleting one puts the focus on the next row', async () => {
      render(<Card />);
      await screen.findByTestId(`${id}-row-a`);
      expect(at(`${id}-delete-a`)).toHaveAccessibleName('Delete: Alpha');
      await pressOn(`${id}-delete-a`);
      await pressOn(`${id}-delete-confirm`);
      await waitFor(() => expect(screen.queryByTestId(`${id}-row-a`)).toBeNull());
      await settled();
      expectFocus(`${id}-edit-b`);
    });
  });

  it('a canned response without a text: Save can be reached, says what is missing, and sends nothing', async () => {
    rows = [canned('a', 'Alpha')];
    render(<CannedResponsesCard />);
    await screen.findByTestId('canned-response-row-a');
    await pressOn('canned-response-new');
    await userEvent.type(at('canned-response-name'), 'Third');
    await pressOn('canned-response-save');
    expectFocus('canned-response-save');
    expect(at('canned-response-save')).toHaveAccessibleDescription(/Body/);
    expect(writes()).toEqual([]);
  });

  it('fields of a form: a moved one keeps the focus, a removed one gives it to the next', async () => {
    rows = [form('a', 'Alpha')];
    render(<TicketFormsCard />);
    await screen.findByTestId('ticket-form-row-a');
    await pressOn('ticket-form-edit-a');
    expect(at('ticket-form-field-down-0')).toHaveAccessibleName('Move field down: User');
    await pressOn('ticket-form-field-down-0');
    expect(at('ticket-form-field-label-1')).toHaveValue('User');
    expectFocus('ticket-form-field-down-1');
    await userEvent.keyboard('{Enter}');
    expect(at('ticket-form-field-label-1')).toHaveValue('User');
    await pressOn('ticket-form-field-remove-0');
    expect(at('ticket-form-field-label-0')).toHaveValue('User');
    // Its name, and not its Remove: a second press would take this one too.
    expectFocus('ticket-form-field-label-0');
    await pressOn('ticket-form-field-remove-0');
    expectFocus('ticket-form-field-add');
  });

  it('a form that is refused says why, each time', async () => {
    rows = [form('a', 'Alpha')];
    render(<TicketFormsCard />);
    await screen.findByTestId('ticket-form-row-a');
    await pressOn('ticket-form-edit-a');
    const alert = within(await screen.findByRole('dialog')).getByRole('alert');
    expect(alert).toBeEmptyDOMElement();
    await userEvent.clear(at('ticket-form-name'));
    await pressOn('ticket-form-save');
    expect(alert).toHaveTextContent('Name is required.');
    expectFocus('ticket-form-name');
    expect(at('ticket-form-name')).toHaveAttribute('aria-invalid', 'true');
    expect(at('ticket-form-name')).toHaveAccessibleDescription(/Name is required/);
    const said = alert.firstElementChild;
    await pressOn('ticket-form-save');
    expect(alert).toHaveTextContent('Name is required.');
    expect(alert.firstElementChild).not.toBe(said);
    await userEvent.type(at('ticket-form-name'), 'x');
    expect(at('ticket-form-name')).not.toHaveAttribute('aria-invalid');
  });

  it('a list field without options: its options are unfolded and get the focus', async () => {
    rows = [form('a', 'Alpha')];
    render(<TicketFormsCard />);
    await screen.findByTestId('ticket-form-row-a');
    await pressOn('ticket-form-edit-a');
    await userEvent.selectOptions(at('ticket-form-field-type-1'), 'select');
    await pressOn('ticket-form-save');
    expect(writes()).toEqual([]);
    expectFocus('ticket-form-field-options-1');
    expect(at('ticket-form-field-label-1')).toHaveAccessibleName('Field label: 2');
  });
});

describe('S14: every field of Priorities has a name', () => {
  it('says the priority and the column', async () => {
    render(<TicketPrioritiesTab />);
    expect(await screen.findByTestId('priority-label-urgent')).toHaveAccessibleName('Urgent Label');
    expect(at('priority-response-high')).toHaveAccessibleName('High Response (min)');
    expect(at('priority-resolution-low')).toHaveAccessibleName('Low Resolution (min)');
  });
});

describe('S17: time tracking says why it was not saved', () => {
  it.each([
    ['time-suggestions-min-session', '5', /between 30 and 3600/],
    ['time-suggestions-merge-gap', '999', /between 0 and 120/],
    ['location-suggestions-radius', '20', /between 50 and 1000/],
    ['approval-ttl', '9999', /between 1 and 720/],
  ])('%s: marked, tied to its reason, and focused', async (field, bad, reason) => {
    render(<TimeTrackingSettingsCard />);
    await waitFor(() => expect(at('time-suggestions-enabled')).toBeEnabled());
    await waitFor(() => expect(at('approval-ttl')).toBeEnabled());
    if (field.startsWith('location')) await pressOn('location-suggestions-enabled', ' ');
    await userEvent.clear(at(field));
    await userEvent.type(at(field), bad);
    expect(at(field)).not.toHaveAttribute('aria-invalid');
    await pressOn('time-suggestions-save');
    expect(writes()).toEqual([]);
    expectFocus(field);
    expect(at(field)).toHaveAttribute('aria-invalid', 'true');
    expect(at(field)).toHaveAccessibleDescription(reason);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(reason);
    // Corrected: the reason goes at once.
    await userEvent.clear(at(field));
    await userEvent.type(at(field), '100');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(at(field)).not.toHaveAttribute('aria-invalid');
  });

  it('Save keeps the focus while it is sent, and is sent once', async () => {
    render(<TimeTrackingSettingsCard />);
    await waitFor(() => expect(at('time-suggestions-save')).toBeEnabled());
    heldWrites = [];
    await pressOn('time-suggestions-save');
    await userEvent.keyboard('{Enter}');
    expect(writes()).toHaveLength(1);
    expectFocus('time-suggestions-save');
  });
});

describe('time tracking: a change made while it is saved', () => {
  it('stays in the form', async () => {
    render(<TimeTrackingSettingsCard />);
    await waitFor(() => expect(at('approval-ttl')).toBeEnabled());
    await userEvent.clear(at('approval-ttl'));
    await userEvent.type(at('approval-ttl'), '100');
    heldWrites = [];
    await pressOn('time-suggestions-save');
    await act(async () => { heldWrites![0]!(); });
    await waitFor(() => expect(heldWrites).toHaveLength(2));
    await userEvent.selectOptions(at('approval-enforcement'), 'hard');
    await act(async () => {
      heldWrites![1]!(answer({ data: { requestTtlHours: { value: 100, source: 'partner' }, enforcement: { value: 'soft', source: 'default' } } }));
    });
    expect(at('approval-enforcement')).toHaveValue('hard');
    expect(at('approval-ttl')).toHaveValue(100);
  });
});

describe('S18: the result of a routing test', () => {
  const lookups = { users: [], categories: [], statuses: [], categoryState: () => ({ kind: 'unavailable' }) } as never;

  it('comes into a status region that was there before, each time anew, and the button keeps the focus', async () => {
    const answers: Array<(r: Response) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise<Response>((r) => { answers.push(r); }));
    render(<TicketRoutingTestPanel orgs={[{ id: 'o-1', name: 'Acme' }]} defaultOrgId="o-1" lookups={lookups} />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    await userEvent.type(at('routing-test-subject'), 'Printer');
    for (const [n, priority] of ['high', 'high'].entries()) {
      await pressOn('routing-test-run');
      await userEvent.keyboard('{Enter}');
      expect(answers).toHaveLength(n + 1);
      expectFocus('routing-test-run');
      expect(region).toBeEmptyDOMElement();
      await act(async () => { answers[n]!(answer({ data: { ruleId: 'r1', ruleName: 'Mail', applied: { priority }, skipped: [] } })); });
      expect(screen.getByRole('status')).toBe(region);
      expect(region).toHaveTextContent('Matched rule: Mail');
      expect(region).toHaveTextContent('High');
    }
  });
});
