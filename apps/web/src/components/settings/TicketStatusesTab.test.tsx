import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';

import TicketStatusesTab, { moveWithinGroup, type StatusRow } from './TicketStatusesTab';
import { fetchWithAuth } from '../../stores/auth';
import { asksBeforeLeaving, PageWithGuard } from './unsavedFormsFixture';

vi.mock('../../stores/auth', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: null }),
  fetchWithAuth: vi.fn()
}));

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

vi.mock('../../lib/authScope', () => ({
  loginPathWithNext: () => '/login?next=%2Fsettings%2Ftickets'
}));

const invalidateTicketConfig = vi.fn();
vi.mock('../../lib/ticketConfigApi', () => ({
  invalidateTicketConfig: () => invalidateTicketConfig()
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

const STATUS_NEW_SYSTEM = {
  id: 's-new', partnerId: 'p1', name: 'New', coreStatus: 'new' as const,
  color: '#1c8a9e', sortOrder: 0, isSystem: true, isActive: true
} satisfies StatusRow;
const STATUS_OPEN_SYSTEM = {
  id: 's-open', partnerId: 'p1', name: 'Open', coreStatus: 'open' as const,
  color: '#00aa00', sortOrder: 1, isSystem: true, isActive: true
} satisfies StatusRow;
const STATUS_CUSTOM_OPEN = {
  id: 's-custom', partnerId: 'p1', name: 'In Progress', coreStatus: 'open' as const,
  color: '#aabbcc', sortOrder: 2, isSystem: false, isActive: true
} satisfies StatusRow;
const STATUS_INACTIVE = {
  id: 's-inactive', partnerId: 'p1', name: 'Dormant', coreStatus: 'pending' as const,
  color: null, sortOrder: 3, isSystem: false, isActive: false
} satisfies StatusRow;

function mockGetStatuses(statuses: unknown[]) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/ticket-config' && (!init?.method || init.method === 'GET')) {
      return makeJsonResponse({ data: { statuses, priorities: {} } });
    }
    if (url === '/ticket-config/statuses' && init?.method === 'POST') {
      return makeJsonResponse({ data: { id: 'new-id', ...((statuses[0] as object) ?? {}) } }, true, 201);
    }
    if (url.match(/\/ticket-config\/statuses\/.+/) && init?.method === 'PATCH') {
      return makeJsonResponse({ data: {} });
    }
    if (url === '/ticket-config/statuses/reorder' && init?.method === 'POST') {
      return makeJsonResponse({ data: {} });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 404);
  });
}

describe('TicketStatusesTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('groups render', () => {
    it('renders groups from mocked GET, grouped by coreStatus', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_OPEN_SYSTEM, STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      // Wait for rows to appear
      await screen.findByTestId(`status-row-${STATUS_NEW_SYSTEM.id}`);
      expect(screen.getByTestId(`status-row-${STATUS_OPEN_SYSTEM.id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`status-row-${STATUS_CUSTOM_OPEN.id}`)).toBeInTheDocument();

      // Groups should be present for the statuses' coreStatuses
      expect(screen.getByTestId('status-group-new')).toBeInTheDocument();
      expect(screen.getByTestId('status-group-open')).toBeInTheDocument();
    });

    it('renders "new" group header before "open" group (canonical order)', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_OPEN_SYSTEM]);
      render(<TicketStatusesTab />);

      await screen.findByTestId('status-group-new');
      const newGroup = screen.getByTestId('status-group-new');
      const openGroup = screen.getByTestId('status-group-open');

      // new should appear before open in DOM
      expect(
        newGroup.compareDocumentPosition(openGroup) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    });

    it('renders system badge for isSystem rows', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-system-badge-${STATUS_NEW_SYSTEM.id}`);
    });

    it('does not render system badge for non-system rows', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-row-${STATUS_CUSTOM_OPEN.id}`);
      expect(screen.queryByTestId(`status-system-badge-${STATUS_CUSTOM_OPEN.id}`)).toBeNull();
    });

    it('shows Inactive badge for inactive statuses', async () => {
      mockGetStatuses([STATUS_INACTIVE]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-row-${STATUS_INACTIVE.id}`);
      const row = screen.getByTestId(`status-row-${STATUS_INACTIVE.id}`);
      expect(row.textContent).toContain('Inactive');
    });
  });

  describe('add form', () => {
    it('is hidden by default', () => {
      mockGetStatuses([]);
      render(<TicketStatusesTab />);
      expect(screen.queryByTestId('status-form-name')).toBeNull();
    });

    it('toggles open on add-toggle click', async () => {
      mockGetStatuses([]);
      render(<TicketStatusesTab />);
      fireEvent.click(screen.getByTestId('status-add-toggle'));
      expect(screen.getByTestId('status-form-name')).toBeInTheDocument();
      expect(screen.getByTestId('status-form-core')).toBeInTheDocument();
      expect(screen.getByTestId('status-form-color')).toBeInTheDocument();
      expect(screen.getByTestId('status-form-submit')).toBeInTheDocument();
    });

    it('submit sends nothing when name is empty', async () => {
      mockGetStatuses([]);
      render(<TicketStatusesTab />);
      fireEvent.click(screen.getByTestId('status-add-toggle'));
      expect(screen.getByTestId('status-form-submit')).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByTestId('status-form-submit'));
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
    });

    it('POSTs correct body on add', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);
      fireEvent.click(screen.getByTestId('status-add-toggle'));

      fireEvent.change(screen.getByTestId('status-form-name'), { target: { value: 'Waiting' } });
      fireEvent.change(screen.getByTestId('status-form-core'), { target: { value: 'pending' } });

      let postBody: Record<string, unknown> = {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-config' && (!init?.method || init.method === 'GET')) {
          return makeJsonResponse({ data: { statuses: [STATUS_CUSTOM_OPEN], priorities: {} } });
        }
        if (url === '/ticket-config/statuses' && init?.method === 'POST') {
          postBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse({ data: { id: 'new-id' } }, true, 201);
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.click(screen.getByTestId('status-form-submit'));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          '/ticket-config/statuses',
          expect.objectContaining({ method: 'POST' })
        );
      });

      expect(postBody.name).toBe('Waiting');
      expect(postBody.coreStatus).toBe('pending');
      expect(postBody).toHaveProperty('color');
    });

    it('calls invalidateTicketConfig after successful add', async () => {
      mockGetStatuses([]);
      render(<TicketStatusesTab />);
      fireEvent.click(screen.getByTestId('status-add-toggle'));
      fireEvent.change(screen.getByTestId('status-form-name'), { target: { value: 'Waiting' } });
      fireEvent.click(screen.getByTestId('status-form-submit'));

      await waitFor(() => {
        expect(invalidateTicketConfig).toHaveBeenCalled();
      });
    });
  });

  describe('reorder', () => {
    // Open and In Progress share a table; Pinned (another table) ranks between them.
    const PINNED = { ...STATUS_INACTIVE, id: 's-between', name: 'Pinned', sortOrder: 2 } satisfies StatusRow;
    const LATER = { ...STATUS_CUSTOM_OPEN, sortOrder: 3 } satisfies StatusRow;
    const rowsOf = (coreStatus: string) =>
      [...screen.getByTestId(`status-group-${coreStatus}`).querySelectorAll('tr')].map((row) => row.dataset.testid);

    it('moves a status past the next one of its own table, and says that the order is saved', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_OPEN_SYSTEM, PINNED, LATER]);
      render(<TicketStatusesTab />);

      fireEvent.click(await screen.findByTestId('status-down-s-open'));

      expect(rowsOf('open')).toEqual(['status-row-s-custom', 'status-row-s-open']);
      await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Order saved' }));
      const post = fetchMock.mock.calls.find(([url]) => url === '/ticket-config/statuses/reorder');
      expect(JSON.parse(String(post![1]!.body))).toEqual({ ids: ['s-new', 's-custom', 's-between', 's-open'] });
      expect(invalidateTicketConfig).toHaveBeenCalled();
    });

    it('offers no arrow where the table ends', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_OPEN_SYSTEM, LATER]);
      render(<TicketStatusesTab />);

      expect(await screen.findByTestId('status-up-s-new')).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('status-down-s-new')).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('status-up-s-open')).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByTestId('status-down-s-open')).toHaveAttribute('aria-disabled', 'false');
      expect(screen.getByTestId('status-down-s-custom')).toHaveAttribute('aria-disabled', 'true');
    });
  });

  it.each([
    [STATUS_CUSTOM_OPEN, 'Status "In Progress" is now inactive'],
    [STATUS_INACTIVE, 'Status "Dormant" is active again'],
  ])('says which status was switched on or off', async (status, message) => {
    mockGetStatuses([status]);
    render(<TicketStatusesTab />);
    fireEvent.click(await screen.findByTestId(`status-toggle-${status.id}`));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message }));
  });

  describe('isSystem rows', () => {
    it('hides Deactivate button for isSystem rows', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-row-${STATUS_NEW_SYSTEM.id}`);
      expect(screen.queryByTestId(`status-toggle-${STATUS_NEW_SYSTEM.id}`)).toBeNull();
    });

    it('shows Deactivate button for non-system rows', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-toggle-${STATUS_CUSTOM_OPEN.id}`);
    });

    it('disables core-state select in edit for isSystem rows', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_NEW_SYSTEM.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_NEW_SYSTEM.id}`));

      const coreSelect = screen.getByTestId(`status-edit-core-${STATUS_NEW_SYSTEM.id}`);
      expect(coreSelect).toBeDisabled();
    });

    it('enables core-state select in edit for non-system rows', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));

      const coreSelect = screen.getByTestId(`status-edit-core-${STATUS_CUSTOM_OPEN.id}`);
      expect(coreSelect).not.toBeDisabled();
    });
  });

  describe('edit flow', () => {
    it('edit form pre-fills from row data', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));

      const nameInput = screen.getByTestId(`status-edit-name-${STATUS_CUSTOM_OPEN.id}`) as HTMLInputElement;
      expect(nameInput.value).toBe(STATUS_CUSTOM_OPEN.name);

      const coreSelect = screen.getByTestId(`status-edit-core-${STATUS_CUSTOM_OPEN.id}`) as HTMLSelectElement;
      expect(coreSelect.value).toBe(STATUS_CUSTOM_OPEN.coreStatus);
    });

    it('PATCHes correct body on save', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));

      fireEvent.change(screen.getByTestId(`status-edit-name-${STATUS_CUSTOM_OPEN.id}`), {
        target: { value: 'Working On It' }
      });

      let patchBody: Record<string, unknown> = {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-config' && (!init?.method || init.method === 'GET')) {
          return makeJsonResponse({ data: { statuses: [STATUS_CUSTOM_OPEN], priorities: {} } });
        }
        if (url === `/ticket-config/statuses/${STATUS_CUSTOM_OPEN.id}` && init?.method === 'PATCH') {
          patchBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse({ data: {} });
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.click(screen.getByTestId(`status-save-${STATUS_CUSTOM_OPEN.id}`));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          `/ticket-config/statuses/${STATUS_CUSTOM_OPEN.id}`,
          expect.objectContaining({ method: 'PATCH' })
        );
      });

      expect(patchBody.name).toBe('Working On It');
      expect(patchBody.coreStatus).toBe(STATUS_CUSTOM_OPEN.coreStatus);
    });

    it('does not include coreStatus in PATCH body for isSystem rows', async () => {
      mockGetStatuses([STATUS_NEW_SYSTEM]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_NEW_SYSTEM.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_NEW_SYSTEM.id}`));

      fireEvent.change(screen.getByTestId(`status-edit-name-${STATUS_NEW_SYSTEM.id}`), {
        target: { value: 'Fresh' }
      });

      let patchBody: Record<string, unknown> = {};
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-config' && (!init?.method || init.method === 'GET')) {
          return makeJsonResponse({ data: { statuses: [STATUS_NEW_SYSTEM], priorities: {} } });
        }
        if (url === `/ticket-config/statuses/${STATUS_NEW_SYSTEM.id}` && init?.method === 'PATCH') {
          patchBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse({ data: {} });
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.click(screen.getByTestId(`status-save-${STATUS_NEW_SYSTEM.id}`));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          `/ticket-config/statuses/${STATUS_NEW_SYSTEM.id}`,
          expect.objectContaining({ method: 'PATCH' })
        );
      });

      expect(patchBody).not.toHaveProperty('coreStatus');
    });

    it('closes edit panel on cancel without saving', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));

      expect(screen.getByTestId(`status-edit-name-${STATUS_CUSTOM_OPEN.id}`)).toBeInTheDocument();

      fireEvent.click(screen.getByTestId(`status-cancel-${STATUS_CUSTOM_OPEN.id}`));

      expect(screen.queryByTestId(`status-edit-name-${STATUS_CUSTOM_OPEN.id}`)).toBeNull();

      expect(fetchMock).not.toHaveBeenCalledWith(
        expect.stringContaining('/ticket-config/statuses/'),
        expect.objectContaining({ method: 'PATCH' })
      );
    });

    it('calls invalidateTicketConfig after successful edit', async () => {
      mockGetStatuses([STATUS_CUSTOM_OPEN]);
      render(<TicketStatusesTab />);

      await screen.findByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`);
      fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));

      fireEvent.click(screen.getByTestId(`status-save-${STATUS_CUSTOM_OPEN.id}`));

      await waitFor(() => {
        expect(invalidateTicketConfig).toHaveBeenCalled();
      });
    });
  });

  describe('STATUS_NAME_TAKEN error path', () => {
    it('shows friendly message when STATUS_NAME_TAKEN code is returned', async () => {
      mockGetStatuses([]);
      render(<TicketStatusesTab />);
      fireEvent.click(screen.getByTestId('status-add-toggle'));
      fireEvent.change(screen.getByTestId('status-form-name'), { target: { value: 'Duplicate' } });

      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/ticket-config' && (!init?.method || init.method === 'GET')) {
          return makeJsonResponse({ data: { statuses: [], priorities: {} } });
        }
        if (url === '/ticket-config/statuses' && init?.method === 'POST') {
          return makeJsonResponse(
            { error: 'Status name already taken', code: 'STATUS_NAME_TAKEN' },
            false,
            422
          );
        }
        return makeJsonResponse({ error: 'unexpected' }, false, 404);
      });

      fireEvent.click(screen.getByTestId('status-form-submit'));

      await waitFor(() => {
        expect(showToast).toHaveBeenCalledWith({
          type: 'error',
          message: 'A status with that name already exists.'
        });
      });
    });
  });

  describe('loading and error states', () => {
    it('shows loading state initially', () => {
      fetchMock.mockImplementation(() => new Promise(() => {})); // never resolves
      render(<TicketStatusesTab />);
      expect(screen.getByTestId('ticket-statuses-loading')).toBeInTheDocument();
    });

    it('shows error state on fetch failure with retry button', async () => {
      fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));
      render(<TicketStatusesTab />);
      await screen.findByTestId('ticket-statuses-error');
      expect(screen.getByTestId('ticket-statuses-retry')).toBeInTheDocument();
    });

    it('retry button reloads statuses', async () => {
      fetchMock.mockResolvedValue(makeJsonResponse({ error: 'boom' }, false, 500));
      render(<TicketStatusesTab />);
      await screen.findByTestId('ticket-statuses-retry');

      mockGetStatuses([STATUS_NEW_SYSTEM]);
      fireEvent.click(screen.getByTestId('ticket-statuses-retry'));
      await screen.findByTestId(`status-row-${STATUS_NEW_SYSTEM.id}`);
      expect(screen.queryByTestId('ticket-statuses-error')).toBeNull();
    });
  });
});

describe('typed text is not dropped without a question (#15547)', () => {
  const setup = async () => {
    mockGetStatuses([STATUS_OPEN_SYSTEM, STATUS_CUSTOM_OPEN]);
    render(<PageWithGuard><TicketStatusesTab /></PageWithGuard>);
    await screen.findByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`);
  };
  const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
  const answer = async (button: 'keep' | 'discard') => {
    await screen.findByTestId('settings-discard-dialog');
    if (button === 'discard') fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    else fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('settings-discard-dialog')).toBeNull());
  };

  it('a new status: the page asks before it is left, only while something is typed', async () => {
    await setup();
    fireEvent.click(screen.getByTestId('status-add-toggle'));
    expect(asksBeforeLeaving()).toBe(false);
    type('status-form-name', 'Waiting');
    expect(asksBeforeLeaving()).toBe(true);
    type('status-form-name', '');
    expect(asksBeforeLeaving()).toBe(false);
  });

  it.each(['status-form-cancel', 'status-add-toggle'])('a new status: %s asks', async (button) => {
    await setup();
    fireEvent.click(screen.getByTestId('status-add-toggle'));
    type('status-form-name', 'Waiting');
    fireEvent.click(screen.getByTestId(button));
    await answer('keep');
    expect(screen.getByTestId('status-form-name')).toHaveValue('Waiting');
    fireEvent.click(screen.getByTestId(button));
    await answer('discard');
    expect(screen.queryByTestId('status-form-name')).toBeNull();
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.click(screen.getByTestId('status-add-toggle'));
    expect(screen.getByTestId('status-form-name')).toHaveValue('');
  });

  it('an empty form for a new status closes at once', async () => {
    await setup();
    fireEvent.click(screen.getByTestId('status-add-toggle'));
    fireEvent.click(screen.getByTestId('status-form-cancel'));
    expect(screen.queryByTestId('status-form-name')).toBeNull();
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
  });

  it('Enter sends the new status once, and nothing is left to ask about', async () => {
    await setup();
    fireEvent.click(screen.getByTestId('status-add-toggle'));
    type('status-form-name', 'Waiting');
    expect(screen.getByTestId('status-form-submit')).toHaveAttribute('type', 'submit');
    fireEvent.submit(screen.getByTestId('status-add-form'));
    fireEvent.submit(screen.getByTestId('status-add-form'));
    await waitFor(() => expect(screen.queryByTestId('status-add-form')).toBeNull());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    await waitFor(() => expect(asksBeforeLeaving()).toBe(false));
  });

  it('a changed status: the page, Cancel and Edit on another row ask', async () => {
    await setup();
    const name = `status-edit-name-${STATUS_CUSTOM_OPEN.id}`;
    fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));
    expect(asksBeforeLeaving()).toBe(false);
    type(name, 'Working');
    expect(asksBeforeLeaving()).toBe(true);
    // Edit on the same row again changes nothing.
    fireEvent.click(screen.getByTestId(`status-edit-${STATUS_CUSTOM_OPEN.id}`));
    expect(screen.queryByTestId('settings-discard-dialog')).toBeNull();
    fireEvent.click(screen.getByTestId(`status-cancel-${STATUS_CUSTOM_OPEN.id}`));
    await answer('keep');
    expect(screen.getByTestId(name)).toHaveValue('Working');
    fireEvent.click(screen.getByTestId(`status-edit-${STATUS_OPEN_SYSTEM.id}`));
    await answer('discard');
    expect(screen.queryByTestId(name)).toBeNull();
    expect(screen.getByTestId(`status-edit-name-${STATUS_OPEN_SYSTEM.id}`)).toHaveValue('Open');
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('moveWithinGroup', () => {
  const statuses = [STATUS_OPEN_SYSTEM, STATUS_NEW_SYSTEM, STATUS_CUSTOM_OPEN];

  it('swaps with the neighbour of the same core status and leaves the others in place', () => {
    expect(moveWithinGroup(statuses, 's-custom', -1)).toEqual(['s-new', 's-custom', 's-open']);
  });

  it('returns null at the end of the group and for an unknown id', () => {
    expect(moveWithinGroup(statuses, 's-new', 1)).toBeNull();
    expect(moveWithinGroup(statuses, 'nonexistent', 1)).toBeNull();
  });
});

describe('TicketStatusesTab: a change that broke on this side, in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('says so in that language', async () => {
    mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_OPEN_SYSTEM, STATUS_CUSTOM_OPEN]);
    render(<TicketStatusesTab />);
    invalidateTicketConfig.mockImplementation(() => { throw new TypeError('broken'); });
    const said = (key: string) => {
      const message = i18n.t(/* i18n-dynamic */ `settings:ticketStatusesTab.${key}`);
      return waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message }));
    };
    try {
      const row = await screen.findByTestId('status-row-s-custom');
      fireEvent.click(within(row).getByTestId('status-toggle-s-custom'));
      await said('updateFailedRetry');
      fireEvent.click(within(row).getByTestId('status-up-s-custom'));
      await said('reorderFailedRetry');
      expect(showToast.mock.calls.map(([toast]) => (toast as { message: string }).message).filter((message) => /Retry/.test(message))).toEqual([]);
    } finally {
      invalidateTicketConfig.mockReset();
    }
  });

  it('says so in that language when it came after the page was drawn', async () => {
    await i18n.changeLanguage('en');
    mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_OPEN_SYSTEM, STATUS_CUSTOM_OPEN]);
    render(<TicketStatusesTab />);
    const toggle = await screen.findByTestId('status-toggle-s-custom');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    invalidateTicketConfig.mockImplementationOnce(() => { throw new TypeError('broken'); });
    fireEvent.click(toggle);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: i18n.t('settings:ticketStatusesTab.updateFailedRetry') }));
  });
});

describe('TicketStatusesTab: the core states in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const NAMES = ['Neu', 'Offen', 'Ausstehend', 'In der Warteschleife', 'Gelöst', 'Geschlossen'];
  const choices = (testId: string) => [...(screen.getByTestId(testId) as HTMLSelectElement).options].map((option) => option.text);

  it('names the groups and the choices in that language', async () => {
    mockGetStatuses([STATUS_NEW_SYSTEM, STATUS_CUSTOM_OPEN]);
    render(<TicketStatusesTab />);
    const group = await screen.findByTestId('status-group-new');
    expect(within(group).getByRole('heading')).toHaveTextContent('Neu');
    expect(within(screen.getByTestId('status-group-open')).getByRole('heading')).toHaveTextContent('Offen');

    fireEvent.click(screen.getByTestId('status-add-toggle'));
    expect(choices('status-form-core')).toEqual(NAMES);
    fireEvent.click(screen.getByTestId('status-edit-s-custom'));
    expect(choices('status-edit-core-s-custom')).toEqual(NAMES);
  });
});
