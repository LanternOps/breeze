import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TicketCategoriesPage, { moveWithinSiblings } from './TicketCategoriesPage';
import { fetchWithAuth } from '../../stores/auth';
import { i18n, loadLocale } from '@/lib/i18n';
import { __resetTicketConfigCacheForTests } from '../../lib/ticketConfigApi';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';

vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn()
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

type Claims = { scope: 'system' | 'partner' | 'organization' | null; orgId: string | null; partnerId: string | null };
const jwtClaims = vi.fn<() => Claims>(() => ({ scope: 'partner', orgId: null, partnerId: 'partner-1' }));
vi.mock('../../lib/authScope', () => ({
  loginPathWithNext: () => '/login?next=%2Fsettings%2Ftickets',
  getJwtClaims: () => jwtClaims(),
  useJwtClaims: () => ({ status: 'resolved', claims: jwtClaims() })
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const CAT_PARENT = {
  id: 'p1', name: 'Hardware', color: '#ff0000', parentId: null,
  defaultPriority: null, responseSlaMinutes: null, resolutionSlaMinutes: null,
  defaultTimeEntryMinutes: null, sortOrder: 0, isActive: true
};
const CAT_CHILD = {
  id: 'c1', name: 'Printers', color: '#00ff00', parentId: 'p1',
  defaultPriority: 'high', responseSlaMinutes: 60, resolutionSlaMinutes: 480,
  defaultTimeEntryMinutes: null, sortOrder: 0, isActive: true
};

const CAT_ROOT2 = {
  id: 'r2', name: 'Software', color: '#0000ff', parentId: null,
  defaultPriority: null, responseSlaMinutes: null, resolutionSlaMinutes: null,
  defaultTimeEntryMinutes: null, sortOrder: 1, isActive: true
};

function mockGetCategories(cats: unknown[], partnersMe: Response = makeJsonResponse({ currencyCode: 'USD' })) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/billing-profiles/work-types')) return makeJsonResponse({ workTypes: [{ id: 'wt-1', name: 'Remote', isActive: true }] });
    if (url === '/ticket-categories' && !init?.method) {
      return makeJsonResponse({ data: cats });
    }
    if (url === '/orgs/partners/me' && !init?.method) {
      return partnersMe;
    }
    if (url === '/ticket-categories' && init?.method === 'POST') {
      return makeJsonResponse({ data: { id: 'new-1', ...(cats[0] as object) } });
    }
    if (url.match(/\/ticket-categories\/.+/) && init?.method === 'PATCH') {
      return makeJsonResponse({ data: {} });
    }
    if (url === '/ticket-categories/reorder' && init?.method === 'PUT') {
      return makeJsonResponse({ success: true });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

describe('TicketCategoriesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkTypeCache();
  });

  // --- Existing tests preserved ---

  it('renders heading and create form', async () => {
    mockGetCategories([]);
    render(<TicketCategoriesPage />);
    expect(screen.getByTestId('ticket-categories-heading')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-categories-name-input')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-categories-color-input')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-categories-create-button')).toBeInTheDocument();
  });

  // Measured in a browser at 360 to 1280 px: without this one long name moves the buttons of every row out of the table's view.
  it('a long word in a name breaks, and the name keeps a width that can be read', async () => {
    mockGetCategories([CAT_PARENT]);
    render(<TicketCategoriesPage />);
    expect(await screen.findByTestId('ticket-category-name-p1')).toHaveClass('min-w-32', '[overflow-wrap:anywhere]');
  });

  it('shows empty state when no categories', async () => {
    mockGetCategories([]);
    render(<TicketCategoriesPage />);
    await screen.findByTestId('ticket-categories-empty');
  });

  it('shows error + retry on fetch failure', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));
    render(<TicketCategoriesPage />);
    await screen.findByTestId('ticket-categories-error');
    expect(screen.getByTestId('ticket-categories-retry')).toBeInTheDocument();

    // Retry recovers
    mockGetCategories([CAT_PARENT]);
    fireEvent.click(screen.getByTestId('ticket-categories-retry'));
    await screen.findByTestId(`ticket-category-row-${CAT_PARENT.id}`);
    expect(screen.queryByTestId('ticket-categories-error')).toBeNull();
  });

  it('creates a category and reloads list', async () => {
    mockGetCategories([]);
    render(<TicketCategoriesPage />);
    await screen.findByTestId('ticket-categories-empty');

    // Load returns the new category after creation
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/ticket-categories' && !init?.method) return makeJsonResponse({ data: [CAT_PARENT] });
      if (url === '/ticket-categories' && init?.method === 'POST') return makeJsonResponse({ data: CAT_PARENT });
      return makeJsonResponse({ error: 'unexpected' }, false, 404);
    });

    fireEvent.change(screen.getByTestId('ticket-categories-name-input'), { target: { value: 'Hardware' } });
    fireEvent.click(screen.getByTestId('ticket-categories-create-button'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/ticket-categories', expect.objectContaining({ method: 'POST' }));
    });
    await screen.findByTestId(`ticket-category-row-${CAT_PARENT.id}`);
  });

  it('toggles active/inactive', async () => {
    mockGetCategories([CAT_PARENT]);
    render(<TicketCategoriesPage />);
    await screen.findByTestId(`ticket-category-toggle-${CAT_PARENT.id}`);

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/ticket-categories' && !init?.method) return makeJsonResponse({ data: [{ ...CAT_PARENT, isActive: false }] });
      if (url.match(/\/ticket-categories\/.+/) && init?.method === 'PATCH') return makeJsonResponse({ data: {} });
      return makeJsonResponse({ error: 'unexpected' }, false, 404);
    });

    fireEvent.click(screen.getByTestId(`ticket-category-toggle-${CAT_PARENT.id}`));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/ticket-categories/${CAT_PARENT.id}`,
        expect.objectContaining({ method: 'PATCH' })
      );
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Category "Hardware" is now inactive' }));
  });

  it('says that the SLA targets of a category count, not that they will some day', async () => {
    mockGetCategories([]);
    render(<TicketCategoriesPage />);
    await screen.findByTestId('ticket-categories-empty');
    const page = screen.getByTestId('ticket-categories-page');
    expect(page).toHaveTextContent('The SLA targets of a category count for its tickets');
    expect(page).not.toHaveTextContent('SLA engine');
  });

  // --- New tests ---

  describe('hierarchy display', () => {
    it('renders parent p1, child c1, root r2 in order; c1 has data-depth="1"', async () => {
      // The API may return them in any order; we pass [c1, r2, p1] to stress the ordering
      mockGetCategories([CAT_CHILD, CAT_ROOT2, CAT_PARENT]);
      render(<TicketCategoriesPage />);

      await screen.findByTestId(`ticket-category-row-${CAT_PARENT.id}`);
      await screen.findByTestId(`ticket-category-row-${CAT_CHILD.id}`);
      await screen.findByTestId(`ticket-category-row-${CAT_ROOT2.id}`);

      const rows = screen.getAllByRole('row');
      // Find data rows by testid
      const p1Index = rows.findIndex((r) => r.getAttribute('data-testid') === `ticket-category-row-${CAT_PARENT.id}`);
      const c1Index = rows.findIndex((r) => r.getAttribute('data-testid') === `ticket-category-row-${CAT_CHILD.id}`);
      const r2Index = rows.findIndex((r) => r.getAttribute('data-testid') === `ticket-category-row-${CAT_ROOT2.id}`);

      expect(p1Index).toBeGreaterThan(0); // exists
      expect(c1Index).toBeGreaterThan(p1Index); // child after parent
      expect(r2Index).toBeGreaterThan(c1Index); // root2 after child

      // c1 must have data-depth="1"
      const c1Row = screen.getByTestId(`ticket-category-row-${CAT_CHILD.id}`);
      expect(c1Row.getAttribute('data-depth')).toBe('1');

      // p1 and r2 must have data-depth="0"
      const p1Row = screen.getByTestId(`ticket-category-row-${CAT_PARENT.id}`);
      expect(p1Row.getAttribute('data-depth')).toBe('0');
    });

    // Compact and Dense density override left padding on the cell's px-4 with
    // !important, so the indent must live on an element of its own (#16108).
    it('indents and marks a child on the name wrapper, not on the cell', async () => {
      mockGetCategories([CAT_CHILD, CAT_PARENT]);
      render(<TicketCategoriesPage />);

      const childName = await screen.findByTestId(`ticket-category-name-${CAT_CHILD.id}`);
      expect(childName).toHaveClass('pl-6');
      expect(childName).toHaveTextContent('└');
      expect(childName.closest('td')).not.toHaveClass('pl-10');

      const parentName = screen.getByTestId(`ticket-category-name-${CAT_PARENT.id}`);
      expect(parentName).not.toHaveClass('pl-6');
      expect(parentName).not.toHaveTextContent('└');
    });
  });

  describe('create with parent', () => {
    it('includes parentId in POST when parent is selected', async () => {
      mockGetCategories([CAT_PARENT]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-row-${CAT_PARENT.id}`);

      let postBody: Record<string, unknown> = {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-categories' && !init?.method) return makeJsonResponse({ data: [CAT_PARENT] });
        if (url === '/ticket-categories' && init?.method === 'POST') {
          postBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse({ data: CAT_CHILD });
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.change(screen.getByTestId('ticket-categories-name-input'), { target: { value: 'Printers' } });
      fireEvent.change(screen.getByTestId('ticket-categories-parent-input'), { target: { value: 'p1' } });
      fireEvent.click(screen.getByTestId('ticket-categories-create-button'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/ticket-categories', expect.objectContaining({ method: 'POST' }));
      });
      expect(postBody.parentId).toBe('p1');
      expect(postBody.name).toBe('Printers');
    });

    it('omits parentId when None is selected', async () => {
      mockGetCategories([CAT_PARENT]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-row-${CAT_PARENT.id}`);

      let postBody: Record<string, unknown> = {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-categories' && !init?.method) return makeJsonResponse({ data: [CAT_PARENT] });
        if (url === '/ticket-categories' && init?.method === 'POST') {
          postBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse({ data: CAT_PARENT });
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.change(screen.getByTestId('ticket-categories-name-input'), { target: { value: 'Networking' } });
      // parent stays None (default)
      fireEvent.click(screen.getByTestId('ticket-categories-create-button'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith('/ticket-categories', expect.objectContaining({ method: 'POST' }));
      });
      expect(postBody).not.toHaveProperty('parentId');
    });
  });

  describe('the default priority has the words of the ticket pages', () => {
    const options = () => within(screen.getByTestId('ticket-category-edit-priority')).getAllByRole('option').map((option) => option.textContent);
    const withConfig = (config: Response) => {
      mockGetCategories([CAT_PARENT, CAT_CHILD]);
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (String(input) === '/ticket-config' ? config : answer(input, init)));
    };

    beforeEach(async () => {
      __resetTicketConfigCacheForTests();
      await loadLocale('de-DE');
      await i18n.changeLanguage('de-DE');
    });
    afterEach(async () => {
      __resetTicketConfigCacheForTests();
      await i18n.changeLanguage('en');
    });

    it('in the language of the reader, also when the names of the partner cannot be read', async () => {
      withConfig(makeJsonResponse({ error: 'boom' }, false, 500));
      render(<TicketCategoriesPage />);
      expect(await screen.findByTestId(`ticket-category-row-${CAT_CHILD.id}`)).toHaveTextContent('Hoch');
      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
      expect(options().slice(1)).toEqual(['Dringend', 'Hoch', 'Normal', 'Niedrig']);
      expect(screen.getByTestId('ticket-category-edit-priority')).toHaveValue('high');
    });

    it('with the own name that the partner gave it', async () => {
      const unnamed = { label: null, responseSlaMinutes: null, resolutionSlaMinutes: null };
      withConfig(makeJsonResponse({ data: { statuses: [], priorities: { urgent: unnamed, high: { ...unnamed, label: 'P2' }, normal: unnamed, low: unnamed } } }));
      render(<TicketCategoriesPage />);
      const row = await screen.findByTestId(`ticket-category-row-${CAT_CHILD.id}`);
      await waitFor(() => expect(row).toHaveTextContent('P2'));
      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
      expect(options().slice(1)).toEqual(['Dringend', 'P2', 'Normal', 'Niedrig']);
    });
  });

  describe('default time entry minutes', () => {
    it.each([
      { initial: 30, input: '45', expected: 45 },
      { initial: 30, input: '', expected: null },
      { initial: null, input: '1', expected: 1 },
      { initial: null, input: '1440', expected: 1440 },
    ])('edits $initial to $expected minutes', async ({ initial, input, expected }) => {
      mockGetCategories([{ ...CAT_PARENT, defaultTimeEntryMinutes: initial }]);
      render(<TicketCategoriesPage />);
      fireEvent.click(await screen.findByTestId(`ticket-category-edit-${CAT_PARENT.id}`));
      const field = screen.getByTestId('category-default-time-entry-minutes');
      expect(field).toHaveValue(initial);
      expect(field).toHaveAccessibleName('Default time entry (minutes)');
      expect(field).toHaveAttribute('min', '1');
      expect(field).toHaveAttribute('max', '1440');
      expect(field).toHaveAttribute('step', '1');
      fireEvent.change(field, { target: { value: input } });
      fireEvent.click(screen.getByTestId(`ticket-category-save-${CAT_PARENT.id}`));
      await waitFor(() => {
        const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
        expect(patch).toBeDefined();
        expect(JSON.parse(String(patch![1]!.body)).defaultTimeEntryMinutes).toBe(expected);
      });
      await waitFor(() => expect(screen.queryByTestId('category-default-time-entry-minutes')).not.toBeInTheDocument());
    });

    it.each(['0', '-1', '1.5', '1441'])('prevents saving invalid minutes %s', async (value) => {
      mockGetCategories([{ ...CAT_PARENT, defaultTimeEntryMinutes: null }]);
      render(<TicketCategoriesPage />);
      fireEvent.click(await screen.findByTestId(`ticket-category-edit-${CAT_PARENT.id}`));
      fireEvent.change(screen.getByTestId('category-default-time-entry-minutes'), { target: { value } });
      const save = screen.getByTestId(`ticket-category-save-${CAT_PARENT.id}`);
      fireEvent.click(save);
      expect(screen.getByTestId('category-default-time-entry-minutes-error')).toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    });
  });

  describe('edit flow', () => {
    it('prefills edit fields from category data and PATCHes with correctly typed payload', async () => {
      mockGetCategories([CAT_CHILD]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`);

      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_CHILD.id}`));

      // Verify prefilled values
      expect(screen.getByTestId('ticket-category-edit-response-sla')).toHaveValue('60');
      expect(screen.queryByTestId('ticket-category-edit-rate')).not.toBeInTheDocument();

      // Change name, clear response SLA, set rate to 99.5
      fireEvent.change(screen.getByTestId('ticket-category-edit-name'), { target: { value: 'New name' } });
      fireEvent.change(screen.getByTestId('ticket-category-edit-response-sla'), { target: { value: '' } });

      let patchBody: Record<string, unknown> = {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-categories' && !init?.method) return makeJsonResponse({ data: [CAT_CHILD] });
        if (url === `/ticket-categories/${CAT_CHILD.id}` && init?.method === 'PATCH') {
          patchBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse({ data: {} });
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.click(screen.getByTestId(`ticket-category-save-${CAT_CHILD.id}`));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          `/ticket-categories/${CAT_CHILD.id}`,
          expect.objectContaining({ method: 'PATCH' })
        );
      });

      expect(patchBody.name).toBe('New name');
      expect(patchBody.responseSlaMinutes).toBeNull();
      expect(patchBody).not.toHaveProperty('defaultHourlyRate');
      expect(patchBody).not.toHaveProperty('defaultBillable');

    });

    it('states that this category SLA overrides an org-level SLA override', async () => {
      mockGetCategories([CAT_CHILD]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`);

      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_CHILD.id}`));

      expect(screen.getByTestId('ticket-category-sla-direction-note')).toBeInTheDocument();
      expect(screen.getByTestId('ticket-category-edit-response-sla')).toBeInTheDocument();
    });

    it('closes edit panel on cancel without saving', async () => {
      mockGetCategories([CAT_PARENT]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_PARENT.id}`);

      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_PARENT.id}`));

      // Edit fields visible
      expect(screen.getByTestId('ticket-category-edit-name')).toBeInTheDocument();

      // Click cancel
      fireEvent.click(screen.getByTestId(`ticket-category-cancel-${CAT_PARENT.id}`));

      // Edit fields gone
      expect(screen.queryByTestId('ticket-category-edit-name')).toBeNull();

      // No PATCH was called
      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining('/ticket-categories/'),
        expect.objectContaining({ method: 'PATCH' })
      );
    });

    it('save button sends nothing when name is empty', async () => {
      mockGetCategories([CAT_PARENT]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_PARENT.id}`);

      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_PARENT.id}`));

      const nameInput = screen.getByTestId('ticket-category-edit-name');
      fireEvent.change(nameInput, { target: { value: '' } });

      const save = screen.getByTestId(`ticket-category-save-${CAT_PARENT.id}`);
      expect(save).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(save);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    });
  });

  describe('hierarchy defensive rendering', () => {
    it('renders a grandchild (parent exists but is itself a child) instead of hiding it', async () => {
      // A → B → C chain: C's parent B is itself a child. The API tolerates this
      // via PATCH even though the UI only offers roots — management must never
      // hide a row.
      const A = { ...CAT_PARENT, id: 'a1', name: 'A Root' };
      const B = { ...CAT_CHILD, id: 'b1', name: 'B Child', parentId: 'a1' };
      const C = { ...CAT_CHILD, id: 'c9', name: 'C Grandchild', parentId: 'b1' };
      mockGetCategories([A, B, C]);
      render(<TicketCategoriesPage />);

      await screen.findByTestId('ticket-category-row-a1');
      expect(screen.getByTestId('ticket-category-row-b1')).toBeInTheDocument();
      // Without the defensive append, C would silently vanish from management.
      const cRow = screen.getByTestId('ticket-category-row-c9');
      expect(cRow).toBeInTheDocument();
      expect(cRow.getAttribute('data-depth')).toBe('0');
    });
  });

  describe('SLA targets are typed as on Priorities', () => {
    const openChild = async () => {
      mockGetCategories([CAT_CHILD]);
      render(<TicketCategoriesPage />);
      fireEvent.click(await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
    };
    const response = () => screen.getByTestId('ticket-category-edit-response-sla');
    const patches = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(String(init!.body)));
    const save = () => fireEvent.click(screen.getByTestId(`ticket-category-save-${CAT_CHILD.id}`));

    it('"4h" is four hours, "1h 30m" ninety minutes, and a number without a unit minutes', async () => {
      await openChild();
      expect(response()).toHaveAttribute('type', 'text');
      expect(response()).toHaveAccessibleDescription(/4h or 1h 30m/);
      fireEvent.change(response(), { target: { value: '4h' } });
      fireEvent.change(screen.getByTestId('ticket-category-edit-resolution-sla'), { target: { value: '1h 30m' } });
      const answers = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url, init) => (String(url) === '/ticket-categories' && !init?.method ? new Promise<Response>(() => {}) : answers(url, init)));
      save();
      await waitFor(() => expect(patches()).toHaveLength(1));
      expect(patches()[0]).toMatchObject({ responseSlaMinutes: 240, resolutionSlaMinutes: 90 });
      // The list is still being read: the edit opens with what was saved.
      fireEvent.click(await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
      fireEvent.change(response(), { target: { value: '45' } });
      save();
      await waitFor(() => expect(patches()).toHaveLength(2));
      expect(patches()[1]).toMatchObject({ responseSlaMinutes: 45, resolutionSlaMinutes: 90 });
    });

    it('a stored target of more than one year stays as it is, and only a new one is refused', async () => {
      const LONG = 600_000;
      mockGetCategories([{ ...CAT_CHILD, resolutionSlaMinutes: LONG }]);
      render(<TicketCategoriesPage />);
      fireEvent.click(await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
      fireEvent.change(response(), { target: { value: String(LONG) } });
      save();
      expect(response()).toHaveFocus();
      expect(patches()).toEqual([]);
      expect(screen.queryByTestId('ticket-category-edit-resolution-sla-error')).toBeNull();
      fireEvent.change(response(), { target: { value: '45' } });
      save();
      await waitFor(() => expect(patches()).toHaveLength(1));
      expect(patches()[0]).toMatchObject({ responseSlaMinutes: 45, resolutionSlaMinutes: LONG });
    });

    // The API takes a target from one minute up.
    it.each(['60a', '1e999', 'four hours', '0'])('"%s" is not sent: the reason stands at the field, which gets the focus', async (bad) => {
      await openChild();
      fireEvent.change(response(), { target: { value: bad } });
      expect(screen.queryByTestId('ticket-category-edit-response-sla-error')).toBeNull();
      save();
      expect(screen.getByTestId('ticket-category-edit-response-sla-error')).toHaveTextContent('Not a time.');
      expect(response()).toHaveFocus();
      expect(response()).toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByTestId('ticket-category-edit-resolution-sla-error')).toBeNull();
      expect(patches()).toEqual([]);
      fireEvent.change(response(), { target: { value: '4h' } });
      expect(screen.queryByTestId('ticket-category-edit-response-sla-error')).toBeNull();
    });
  });

  describe('priority options from priorityConfig', () => {
    it('edit panel lists None + the priorityConfig entries in declared order', async () => {
      mockGetCategories([CAT_CHILD]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`);

      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
      const prioritySelect = screen.getByTestId('ticket-category-edit-priority');
      const options = Array.from(prioritySelect.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value);
      expect(options).toEqual(['', 'urgent', 'high', 'normal', 'low']);
      expect(screen.getByRole('option', { name: 'Urgent' })).toBeInTheDocument();
    });

    it('defaults summary uses the priorityConfig label', async () => {
      mockGetCategories([{ ...CAT_CHILD, defaultPriority: 'high' }]);
      render(<TicketCategoriesPage />);
      const row = await screen.findByTestId(`ticket-category-row-${CAT_CHILD.id}`);
      expect(row.textContent).toContain('High');
    });
  });

  describe('parent select in edit panel', () => {
    it('excludes the category itself and its children from the parent dropdown', async () => {
      // p1 is parent, c1 is child, r2 is another root
      mockGetCategories([CAT_PARENT, CAT_CHILD, CAT_ROOT2]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_PARENT.id}`);

      // Edit p1 — cannot choose p1 itself or c1 (its child) as parent
      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_PARENT.id}`));
      const parentSelect = screen.getByTestId('ticket-category-edit-parent');
      const options = Array.from(parentSelect.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value);

      expect(options).not.toContain(CAT_PARENT.id); // self excluded
      expect(options).not.toContain(CAT_CHILD.id);  // child excluded
      expect(options).toContain(CAT_ROOT2.id);       // sibling root included
    });

    it('allows a child to pick a different root as parent', async () => {
      mockGetCategories([CAT_PARENT, CAT_CHILD, CAT_ROOT2]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId(`ticket-category-edit-${CAT_CHILD.id}`);

      fireEvent.click(screen.getByTestId(`ticket-category-edit-${CAT_CHILD.id}`));
      const parentSelect = screen.getByTestId('ticket-category-edit-parent');
      const options = Array.from(parentSelect.querySelectorAll('option')).map((o) => (o as HTMLOptionElement).value);

      expect(options).toContain(CAT_PARENT.id); // current parent available (to keep it)
      expect(options).toContain(CAT_ROOT2.id);   // other root available
      expect(options).not.toContain(CAT_CHILD.id); // self excluded
    });
  });
});

describe('moveWithinSiblings', () => {
  const cats = [
    { ...CAT_PARENT, id: 'p1', sortOrder: 0 },          // root
    { ...CAT_ROOT2, id: 'r2', sortOrder: 1 },           // root
    { ...CAT_PARENT, id: 'r3', name: 'Network', sortOrder: 2 }, // root
    { ...CAT_CHILD, id: 'c1', parentId: 'p1', sortOrder: 0 },
    { ...CAT_CHILD, id: 'c2', name: 'Scanners', parentId: 'p1', sortOrder: 1 }
  ];

  it('moves a root down: swaps with the next root only', () => {
    expect(moveWithinSiblings(cats, 'p1', 1)).toEqual(['r2', 'p1', 'r3']);
  });

  it('moves a root up', () => {
    expect(moveWithinSiblings(cats, 'r3', -1)).toEqual(['p1', 'r3', 'r2']);
  });

  it('returns null at the top edge', () => {
    expect(moveWithinSiblings(cats, 'p1', -1)).toBeNull();
  });

  it('returns null at the bottom edge', () => {
    expect(moveWithinSiblings(cats, 'r3', 1)).toBeNull();
  });

  it('children reorder within their own sibling group only', () => {
    expect(moveWithinSiblings(cats, 'c1', 1)).toEqual(['c2', 'c1']);
    expect(moveWithinSiblings(cats, 'c2', 1)).toBeNull();
  });

  it('handles all-tied sortOrder (pre-existing data) using the name tiebreak', () => {
    const tied = [
      { ...CAT_PARENT, id: 'a', name: 'Alpha', sortOrder: 0 },
      { ...CAT_PARENT, id: 'b', name: 'Beta', sortOrder: 0 }
    ];
    expect(moveWithinSiblings(tied, 'b', -1)).toEqual(['b', 'a']);
  });

  it('returns null for an unknown id', () => {
    expect(moveWithinSiblings(cats, 'nope', 1)).toBeNull();
  });
});

describe('reorder buttons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('PUTs the sibling-group id order on move-down', async () => {
    mockGetCategories([CAT_PARENT, CAT_ROOT2, CAT_CHILD]);
    render(<TicketCategoriesPage />);
    await waitFor(() => expect(screen.getByTestId('ticket-category-move-down-p1')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ticket-category-move-down-p1'));

    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(putCall).toBeDefined();
      expect(String(putCall![0])).toBe('/ticket-categories/reorder');
      expect(JSON.parse(String(putCall![1]!.body))).toEqual({ ids: ['r2', 'p1'] });
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Order saved' }));
  });

  describe('a change and a read of the list at the same time', () => {
    const later = () => { let settle!: (r: Response) => void; return { promise: new Promise<Response>((r) => { settle = r; }), settle: (r: Response) => act(async () => { settle(r); }) }; };
    const list = (hardware: object, software: object) => makeJsonResponse({ data: [{ ...CAT_PARENT, ...hardware }, { ...CAT_ROOT2, ...software }] });
    const rows = () => screen.getAllByTestId(/^ticket-category-row-/).map((r) => r.getAttribute('data-testid')!.slice('ticket-category-row-'.length));

    it('a read from before a new order does not bring the former order back', async () => {
      mockGetCategories([CAT_PARENT, CAT_ROOT2]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId('ticket-category-row-r2');
      const answers = fetchMock.getMockImplementation()!;
      const reads = [later(), later()];
      const order = later();
      let read = 0;
      fetchMock.mockImplementation((url, init) => {
        if (String(url) === '/ticket-categories' && !init?.method) return reads[read++]!.promise;
        if (init?.method === 'PUT') return order.promise;
        return answers(url, init);
      });
      fireEvent.click(screen.getByTestId('ticket-category-toggle-r2'));
      await waitFor(() => expect(read).toBe(1));
      fireEvent.click(screen.getByTestId('ticket-category-move-down-p1'));
      expect(rows()).toEqual(['r2', 'p1']);
      await reads[0]!.settle(list({}, { isActive: false }));
      expect(rows()).toEqual(['r2', 'p1']);
      await order.settle(makeJsonResponse({ success: true }));
      expect(rows()).toEqual(['r2', 'p1']);
      // What the dropped read would have shown is read again.
      await waitFor(() => expect(read).toBe(2));
      await reads[1]!.settle(list({ sortOrder: 1, name: 'Hardware 2' }, { sortOrder: 0, isActive: false }));
      expect(rows()).toEqual(['r2', 'p1']);
      expect(screen.getByTestId('ticket-category-row-p1')).toHaveTextContent('Hardware 2');
    });

    it('a change that ends while an order is being saved reads the list only after that', async () => {
      mockGetCategories([CAT_PARENT, CAT_ROOT2]);
      render(<TicketCategoriesPage />);
      await screen.findByTestId('ticket-category-row-r2');
      const answers = fetchMock.getMockImplementation()!;
      const order = later();
      let reads = 0;
      fetchMock.mockImplementation((url, init) => {
        if (String(url) === '/ticket-categories' && !init?.method) { reads += 1; return Promise.resolve(list({ sortOrder: 1 }, { sortOrder: 0, isActive: false })); }
        if (init?.method === 'PUT') return order.promise;
        return answers(url, init);
      });
      fireEvent.click(screen.getByTestId('ticket-category-move-down-p1'));
      fireEvent.click(screen.getByTestId('ticket-category-toggle-r2'));
      await waitFor(() => expect(screen.getByTestId('ticket-category-row-r2')).toHaveTextContent('Inactive'));
      expect(reads).toBe(0);
      await order.settle(makeJsonResponse({ success: true }));
      await waitFor(() => expect(reads).toBe(1));
      expect(rows()).toEqual(['r2', 'p1']);
    });
  });

  it('disables the up arrow on the first sibling and down arrow on the last', async () => {
    mockGetCategories([CAT_PARENT, CAT_ROOT2]);
    render(<TicketCategoriesPage />);
    await waitFor(() => expect(screen.getByTestId('ticket-category-move-up-p1')).toBeInTheDocument());
    expect(screen.getByTestId('ticket-category-move-up-p1')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('ticket-category-move-down-p1')).toHaveAttribute('aria-disabled', 'false');
    expect(screen.getByTestId('ticket-category-move-down-r2')).toHaveAttribute('aria-disabled', 'true');
  });
});

describe('category work types', () => {
  it('keeps an archived category default visible instead of showing a blank selection', async () => {
    resetWorkTypeCache();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/ticket-categories') return makeJsonResponse({ data: [{ ...CAT_PARENT, defaultWorkTypeId: 'wt-old' }] });
      if (url.endsWith('includeInactive=true')) return makeJsonResponse({ workTypes: [{ id: 'wt-old', name: 'Legacy remote', isActive: false }] });
      if (url === '/billing-profiles/work-types') return makeJsonResponse({ workTypes: [] });
      return makeJsonResponse({ currencyCode: 'USD' });
    });
    render(<TicketCategoriesPage />);
    fireEvent.click(await screen.findByTestId('ticket-category-edit-p1'));
    const select = screen.getByTestId('ticket-category-default-work-type');
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(select).toHaveValue('wt-old');
    expect(select).toHaveTextContent('Legacy remote');
  });

  beforeEach(() => { vi.clearAllMocks(); resetWorkTypeCache(); });
  it('keeps the default work type select but removes pricing and work type management', async () => {
    mockGetCategories([CAT_PARENT]);
    render(<TicketCategoriesPage />);
    expect(screen.queryByTestId('work-types-card')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByTestId('ticket-category-edit-p1'));
    expect(screen.getByTestId('ticket-category-default-work-type')).toBeInTheDocument();
    expect(screen.getByText('Default work type')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-category-edit-billable')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ticket-category-edit-rate')).not.toBeInTheDocument();
  });

  it.each([{ initial: null, value: 'wt-1', expected: 'wt-1' }, { initial: 'wt-1', value: '', expected: null }])(
    'saves defaultWorkTypeId $expected (including explicit clearing)', async ({ initial, value, expected }) => {
      resetWorkTypeCache();
      mockGetCategories([{ ...CAT_PARENT, defaultWorkTypeId: initial }]);
      render(<TicketCategoriesPage />);
      fireEvent.click(await screen.findByTestId('ticket-category-edit-p1'));
      const select = screen.getByTestId('ticket-category-default-work-type');
      await waitFor(() => expect(select).not.toBeDisabled());
      expect(select).toHaveValue(initial ?? '');
      fireEvent.change(select, { target: { value } });
      fireEvent.click(screen.getByTestId('ticket-category-save-p1'));
      await waitFor(() => {
        const patch = fetchMock.mock.calls.find(([url, init]) => url === '/ticket-categories/p1' && init?.method === 'PATCH');
        expect(patch).toBeDefined();
        expect(JSON.parse(String(patch![1]!.body)).defaultWorkTypeId).toBe(expected);
      });
    },
  );
});
